package store

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"math/bits"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

const (
	// maxCommitted is how many sends of a room go in one transaction, and
	// maxCommittedBytes about how much of what was sent.
	maxCommitted      = 64
	maxCommittedBytes = 256 << 10
	// maxWaitingSends is how many sends of one room wait for their turn.
	maxWaitingSends = 1024
	// commitTimeout bounds a transaction, which is on behalf of many and so not cut
	// short by any of them.
	commitTimeout = 10 * time.Second
)

var errBusyRoom = refuse("unavailable", "too many sends to the room are waiting")

// write is one event on its way into the log.
type write struct {
	key  RoomKey
	e    *Event
	size int
	// row is what [insertEvents] takes of it.
	row []any
	// approved is set on what comes from the queue of staff. Its id is there.
	approved bool
	// after adds what goes with the event once its row is there. By then the head of the
	// room is back seqs past that of the event, for the events that were inserted with it.
	// It may be called again when the transaction failed for another's sake.
	after func(b *pgx.Batch, back int)

	err error
	// turn is told true when it is on this one to commit, and false when it was done.
	turn chan bool
}

// writers is who waits to write to which room. A room is here only while somebody
// writes to it.
//
// The sends of a room would wait for the lock of its row, each with a connection in
// its hand, so they wait here instead. Whoever finds nobody writing commits at once.
// Those that come meanwhile are committed together by the first of them, who does the
// work for the others, so there is no goroutine to keep and no time to wait for.
type writers struct {
	mu      sync.Mutex
	waiting map[int64][]*write // by room
	// slots are for the commits under way in all rooms. They are three quarters of
	// the connections, or with many busy rooms whoever only reads would wait in line with all that
	// is sent. And the sends that wait for one are committed together.
	slots chan struct{}
}

// commit writes an event and returns when it is stored, or not. Events of a room are
// committed in the order in which they came here, and [Store.OnStored] hears of them in
// that order.
func (s *Store) commit(ctx context.Context, room int64, w *write) error {
	w.turn = make(chan bool, 1)
	q := &s.writers
	q.mu.Lock()
	waiting, busy := q.waiting[room]
	if len(waiting) >= maxWaitingSends {
		q.mu.Unlock()
		return errBusyRoom
	}
	if busy {
		waiting = append(waiting, w)
	}
	q.waiting[room] = waiting
	q.mu.Unlock()

	if busy {
		var mine bool
		select {
		case mine = <-w.turn:
		case <-ctx.Done():
			if q.leave(room, w) {
				return ctx.Err()
			}
			mine = <-w.turn // too late to take it back
		}
		if !mine {
			return w.err
		}
	}
	s.commitWaiting(ctx, room, w)
	return w.err
}

// leave takes back a write that nobody has begun with.
func (q *writers) leave(room int64, w *write) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	i := slices.Index(q.waiting[room], w)
	if i < 0 {
		return false
	}
	q.waiting[room] = slices.Delete(q.waiting[room], i, i+1)
	return true
}

// take adds those that wait to first, as many as go in one transaction.
func (q *writers) take(room int64, first *write) []*write {
	q.mu.Lock()
	defer q.mu.Unlock()
	waiting := q.waiting[room]
	n, size := 0, first.size
	for n < len(waiting) && n+1 < maxCommitted && size+waiting[n].size <= maxCommittedBytes {
		size += waiting[n].size
		n++
	}
	ws := append([]*write{first}, waiting[:n]...)
	q.waiting[room] = slices.Delete(waiting, 0, n)
	return ws
}

// pass hands the room to the next that waits.
func (q *writers) pass(room int64) {
	q.mu.Lock()
	defer q.mu.Unlock()
	waiting := q.waiting[room]
	if len(waiting) == 0 {
		delete(q.waiting, room)
		return
	}
	next := waiting[0]
	q.waiting[room] = slices.Delete(waiting, 0, 1)
	next.turn <- true
}

// commitWaiting commits w and those that wait behind it.
func (s *Store) commitWaiting(ctx context.Context, room int64, w *write) {
	defer s.writers.pass(room)
	select {
	case s.writers.slots <- struct{}{}:
	case <-ctx.Done():
		w.err = ctx.Err()
		return
	}
	conn, err := s.pool.Acquire(ctx)
	if err != nil {
		<-s.writers.slots
		w.err = err
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), commitTimeout)
	defer cancel()

	// Not before there is a connection, since more may have come until then.
	ws := s.writers.take(room, w)
	s.commitAll(ctx, conn.Conn(), room, ws)
	conn.Release()
	<-s.writers.slots
	if s.stored != nil {
		es := make([]*Event, 0, len(ws))
		for _, w := range ws {
			if w.err == nil {
				e := *w.e // the sender changes its own from here on
				e.Files = slices.Clone(e.Files)
				es = append(es, &e)
			}
		}
		if len(es) > 0 {
			s.stored(w.key, es)
		}
	}
	for _, other := range ws[1:] {
		other.turn <- false
	}
}

// commitAll does it in one transaction. When the database refuses it for the sake of
// one, a duplicate say, each half is tried on its own, down to the one.
func (s *Store) commitAll(ctx context.Context, conn *pgx.Conn, room int64, ws []*write) {
	b := &pgx.Batch{}
	for left := ws; len(left) > 0; {
		k := bits.Len(uint(len(left))) - 1
		queueInsert(b, room, insertEvents[k], left[:1<<k])
		left = left[1<<k:]
	}
	err := conn.SendBatch(ctx, b).Close() // it is one implicit transaction, sent at once
	var pg *pgconn.PgError
	if len(ws) > 1 && (errors.As(err, &pg) || errors.Is(err, pgx.ErrNoRows)) {
		s.commitAll(ctx, conn, room, ws[:len(ws)/2])
		s.commitAll(ctx, conn, room, ws[len(ws)/2:])
		return
	}
	for _, w := range ws {
		w.err = err
	}
}

// eventRow are the columns of [write.row], in its order.
var eventRow = [...]struct{ name, typ string }{
	{"id", "uuid"}, {"type", "text"}, {"sender_id", "text"}, {"sender_kind", "text"}, {"sender_name", "text"},
	{"body", "text"}, {"content", "json"}, {"target", "uuid"}, {"thread", "uuid"}, {"reply_to", "uuid"},
	{"key", "text"}, {"relates_to", "uuid"}, {"size", "integer"}, {"mentions", "text[]"}, {"files", "json"},
	{"extra", "jsonb"}, {"expires_at", "timestamptz"},
}

// insertEvents are statements that write 1, 2, 4 and so on up to [maxCommitted] events: no
// more of them than that, since PostgreSQL keeps a plan of each for each connection. They
// take the next seqs of the room, $1, for as many events, $2, of so many bytes and messages.
//
// The room's row stays locked until the transaction ends, so the events of a room commit
// in the order of their seqs, and a failed insert gives the seqs back.
//
// It fails, dividing by zero, when one of the ids in $5 waits for staff or was rejected:
// that is looked up here, in the index of the ids, so that no send asks for it on its own.
// It has to be an error, as what goes with the events is in the same batch.
var insertEvents = func() (sqls []string) {
	names := make([]string, len(eventRow))
	for i, c := range eventRow {
		names[i] = c.name
	}
	columns := strings.Join(names, ", ")
	for n := 1; n <= maxCommitted; n *= 2 {
		rows, arg := make([]string, n), 5
		for i := range rows {
			row := []string{strconv.Itoa(i + 1)}
			for _, c := range eventRow {
				arg++
				row = append(row, fmt.Sprintf("$%d::%s", arg, c.typ))
			}
			rows[i] = "(" + strings.Join(row, ", ") + ")"
		}
		sqls = append(sqls, `
	WITH head AS (
		UPDATE rooms SET head_seq = head_seq + $2::integer, bytes = bytes + $3::bigint, messages = messages + $4::integer, updated_at = now()
		WHERE id = $1
			AND 1 / CASE WHEN EXISTS (SELECT 1 FROM held WHERE room_id = $1 AND event_id = ANY($5::uuid[])) THEN 0 ELSE 1 END = 1
		RETURNING head_seq
	)
	INSERT INTO events (room_id, seq, ts, `+columns+`)
	SELECT $1::bigint, head.head_seq - $2::integer + n, clock_timestamp(), `+columns+`
	FROM head, (VALUES `+strings.Join(rows, ", ")+`) AS v (n, `+columns+`)
	RETURNING seq, ts`)
	}
	return sqls
}()

// queueInsert adds the insert of the events, as many as sql is for, and what goes with each.
func queueInsert(b *pgx.Batch, room int64, sql string, ws []*write) {
	args := make([]any, 5, 5+len(ws)*len(eventRow))
	size, messages, ids := int64(0), 0, make([]string, 0, len(ws))
	for _, w := range ws {
		size += int64(w.size)
		if w.e.Type == TypeMessage {
			messages++
		}
		if !w.approved {
			ids = append(ids, w.e.ID)
		}
		args = append(args, w.row...)
	}
	args[0], args[1], args[2], args[3], args[4] = room, len(ws), size, messages, ids
	b.Queue(sql, args...).Query(func(rows pgx.Rows) error {
		type place struct {
			Seq int64
			TS  time.Time
		}
		at, err := pgx.CollectRows(rows, pgx.RowToStructByPos[place])
		if err != nil {
			return err
		}
		if len(at) != len(ws) {
			return pgx.ErrNoRows // there is no such room
		}
		slices.SortFunc(at, func(a, b place) int { return cmp.Compare(a.Seq, b.Seq) })
		for i, w := range ws {
			w.e.Seq, w.e.TS = at[i].Seq, at[i].TS.UTC()
		}
		return nil
	})
	for i, w := range ws {
		w.after(b, len(ws)-1-i)
	}
}

// OnStored sets what is called with the events that were just stored in a room, in the
// order of their seqs and one call at a time for each room. The next events of the room
// wait until it returns, and so do the senders of these. The events and their files are its
// own, the rest that they point to is not to be changed. It is set before anything is written.
func (s *Store) OnStored(h func(k RoomKey, es []*Event)) { s.stored = h }
