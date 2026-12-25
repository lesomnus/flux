package store

import (
	"context"
	"errors"
	"slices"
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
	// queue adds the statements of the event, the insert first. It may be called again
	// when the transaction failed for another's sake.
	queue func(b *pgx.Batch)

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
	conn, err := s.pool.Acquire(ctx)
	if err != nil {
		w.err = err
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), commitTimeout)
	defer cancel()

	// Not before there is a connection, since more may have come until then.
	ws := s.writers.take(room, w)
	s.commitAll(ctx, conn.Conn(), ws)
	conn.Release()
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
func (s *Store) commitAll(ctx context.Context, conn *pgx.Conn, ws []*write) {
	b := &pgx.Batch{}
	for _, w := range ws {
		w.queue(b)
	}
	err := conn.SendBatch(ctx, b).Close() // it is one implicit transaction, sent at once
	var pg *pgconn.PgError
	if len(ws) > 1 && (errors.As(err, &pg) || errors.Is(err, pgx.ErrNoRows)) {
		s.commitAll(ctx, conn, ws[:len(ws)/2])
		s.commitAll(ctx, conn, ws[len(ws)/2:])
		return
	}
	for _, w := range ws {
		w.err = err
	}
}

// OnStored sets what is called with the events that were just stored in a room, in the
// order of their seqs and one call at a time for each room. The next events of the room
// wait until it returns, and so do the senders of these. The events and their files are its
// own, the rest that they point to is not to be changed. It is set before anything is written.
func (s *Store) OnStored(h func(k RoomKey, es []*Event)) { s.stored = h }
