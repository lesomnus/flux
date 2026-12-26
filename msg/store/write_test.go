package store

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// blocker is a transaction that has the row of a room locked, as a slow commit of
// another server would.
type blocker struct {
	tester
	tx pgx.Tx
}

func (t tester) block(sql string) *blocker {
	t.Helper()
	tx, err := t.s.pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { tx.Rollback(context.Background()) }) // or the pool does not close
	if _, err := tx.Exec(t.Context(), sql, t.room()); err != nil {
		t.Fatal(err)
	}
	return &blocker{t, tx}
}

func (t tester) hold() *blocker { return t.block(`SELECT FROM rooms WHERE id = $1 FOR UPDATE`) }

func (b *blocker) release() {
	if err := b.tx.Commit(b.Context()); err != nil {
		b.Error(err)
	}
}

// caught waits until a send waits for the lock.
func (b *blocker) caught() {
	b.Helper()
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(time.Millisecond) {
		var n int
		if err := b.s.pool.QueryRow(b.Context(), `SELECT count(*) FROM pg_stat_activity
			WHERE $1 = ANY(pg_blocking_pids(pid)) AND query LIKE '%INSERT INTO events%'`, // other packages use the database as well
			b.tx.Conn().PgConn().PID()).Scan(&n); err != nil {
			b.Fatal(err)
		}
		if n > 0 {
			return
		}
		if time.Now().After(end) {
			b.Fatal("nobody waits for the lock")
		}
	}
}

// line sends the drafts so that the first commits alone and the others queue up behind
// it, in order.
func (b *blocker) line(ds []Draft) []chan sent {
	b.Helper()
	out := make([]chan sent, len(ds))
	for i, d := range ds {
		out[i] = make(chan sent, 1)
		go func() {
			e, dup, err := b.s.Append(b.Context(), b.k, who("a"), d)
			out[i] <- sent{e, dup, err}
		}()
		if i == 0 {
			b.caught()
		} else {
			b.waiting(i)
		}
	}
	return out
}

func (t tester) room() int64 {
	t.Helper()
	r, err := t.s.Room(t.Context(), t.k)
	if err != nil {
		t.Fatal(err)
	}
	return r.ID
}

// waiting waits until so many sends to the room are behind the one that commits.
func (t tester) waiting(n int) {
	t.Helper()
	room := t.room()
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(time.Millisecond) {
		t.s.writers.mu.Lock()
		waiting, busy := t.s.writers.waiting[room]
		got := len(waiting)
		t.s.writers.mu.Unlock()
		if busy && got == n {
			return
		}
		if time.Now().After(end) {
			t.Fatalf("want %d waiting, got %d", n, got)
		}
	}
}

// idle checks that nothing is kept of rooms that nobody writes to.
func (t tester) idle() {
	t.Helper()
	t.s.writers.mu.Lock()
	defer t.s.writers.mu.Unlock()
	if n := len(t.s.writers.waiting); n != 0 {
		t.Errorf("%d rooms have a writer still", n)
	}
}

type sent struct {
	e   *Event
	dup bool
	err error
}

func (t tester) transactions(from int64) (n int) {
	t.Helper()
	err := t.s.pool.QueryRow(t.Context(), `SELECT count(DISTINCT xmin::text) FROM events WHERE room_id = $1 AND seq >= $2`,
		t.room(), from).Scan(&n)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func TestCommitTogether(t *testing.T) {
	x := tester{t, open(t), key(t)}
	first := x.must(who("a"), msg("0"))
	x.must(who("b"), react(first.ID, "x"))

	lock := x.hold()
	var ds []Draft
	for i := range 10 {
		ds = append(ds, msg(fmt.Sprint(i+1)))
	}
	ds[3] = react(first.ID, "x")
	ds[4].Mentions = []string{"p_m"}
	ds[5] = rel(TypeEdit, first.ID)
	ds[5].Body = ptr("edited")
	ds[6].Thread = &first.ID
	ds[7] = rel(TypePin, first.ID)
	out := lock.line(ds)
	lock.release()
	for i, c := range out {
		r := <-c
		if r.err != nil || r.dup || r.e.Seq != int64(i+3) {
			t.Fatalf("%d: %+v", i, r)
		}
	}
	if n := x.transactions(3); n != 2 {
		t.Errorf("want the first alone and the rest together, got %d transactions", n)
	}
	x.idle()

	es, _ := x.page(MessagesQuery{Order: OrderOld})
	e := es[0]
	if string(e.Reactions) != `{"x": 2}` || e.Score != 2 || e.ReplyCount != 1 || *e.Body != "edited" || *e.EditedSeq != 8 {
		t.Errorf("%s", encode(t, e))
	}
	r, err := x.s.Room(t.Context(), x.k)
	if err != nil || r.HeadSeq != 12 || r.Messages != 8 || !slices.Equal(r.Pins, []string{first.ID}) {
		t.Errorf("%+v %v", r, err)
	}
	var seq, marker int64
	x.scan(`SELECT seq FROM mentions WHERE room_id = $1`, &seq)
	x.scan(`SELECT seq FROM read_markers WHERE room_id = $1 AND participant_id = 'p_a'`, &marker)
	if seq != 7 || marker != 1 {
		t.Errorf("mentioned at %d, joined at %d", seq, marker)
	}
}

func (t tester) scan(sql string, v any) {
	t.Helper()
	if err := t.s.pool.QueryRow(t.Context(), sql, t.room()).Scan(v); err != nil {
		t.Fatal(sql, err)
	}
}

// What the database refuses of one is not the matter of its neighbours.
func TestCommitTogetherWithBad(t *testing.T) {
	x := tester{t, open(t), key(t)}
	first := x.must(who("a"), msg("0"))
	taken := x.must(who("b"), msg("b"))
	standing := x.must(who("a"), react(first.ID, "x"))
	waits := msg("waits")
	if _, _, err := x.s.Hold(t.Context(), x.k, who("a"), waits, "policy"); err != nil {
		t.Fatal(err)
	}

	lock := x.hold()
	ds := make([]Draft, 12)
	for i := range ds {
		ds[i] = msg(fmt.Sprint(i))
	}
	ds[2].ID = taken.ID            // somebody else's
	ds[4] = ds[3]                  // the same twice at once
	ds[6] = react(first.ID, "x")   // there already
	ds[7].ID = waits.ID            // waits for staff
	ds[8].Body = ptr("no \x00")    // the database takes no NUL
	ds[9].ID = first.ID            // sent long ago
	ds[10] = react(first.ID, "xx") // good
	out := lock.line(ds)
	lock.release()

	var stored []*Event
	for i, c := range out {
		r := <-c
		var no *Refusal
		errors.As(r.err, &no)
		switch i {
		case 2:
			if no == nil || no.Code != "already" || no.EventID != "" {
				t.Errorf("another's id: %+v", r)
			}
		case 4:
			if !r.dup || r.e.ID != ds[3].ID || r.e.Seq != stored[len(stored)-1].Seq {
				t.Errorf("a resend: %+v", r)
			}
		case 6:
			if no == nil || no.Code != "already" || no.EventID != standing.ID {
				t.Errorf("a standing reaction: %+v", r)
			}
		case 7:
			if !r.dup || !r.e.Held || r.e.Seq != 0 || *r.e.Body != "waits" {
				t.Errorf("one that waits: %+v", r)
			}
		case 8:
			if no == nil || no.Code != "invalid" {
				t.Errorf("a NUL: %+v", r)
			}
		case 9:
			if !r.dup || r.e.Seq != 1 {
				t.Errorf("a late resend: %+v", r)
			}
		default:
			if r.err != nil || r.dup {
				t.Fatalf("%d: %+v", i, r)
			}
			stored = append(stored, r.e)
		}
	}
	for i, e := range stored {
		if e.Seq != int64(i+4) {
			t.Errorf("%d has seq %d", i, e.Seq)
		}
	}
	if got := len(x.log()); got != 3+len(stored) {
		t.Errorf("%d events", got)
	}
	r, err := x.s.Room(t.Context(), x.k)
	if err != nil || r.Messages != int64(2+len(stored)-1) {
		t.Errorf("%+v %v", r, err)
	}
	x.idle()
}

func TestCommitCancelled(t *testing.T) {
	x := tester{t, open(t), key(t)}
	x.must(who("a"), msg("0"))
	lock := x.hold()

	send := func(ctx context.Context, body string, behind int) chan sent {
		out := make(chan sent, 1)
		go func() {
			e, dup, err := x.s.Append(ctx, x.k, who("a"), msg(body))
			out <- sent{e, dup, err}
		}()
		if behind == 0 {
			lock.caught()
		} else {
			x.waiting(behind)
		}
		return out
	}
	committing, stopCommitting := context.WithCancel(t.Context())
	first := send(committing, "1", 0)
	leaving, leave := context.WithCancel(t.Context())
	second := send(leaving, "2", 1)
	third := send(t.Context(), "3", 2)

	// One that waits is gone at once, and not written later.
	leave()
	if r := <-second; !errors.Is(r.err, context.Canceled) {
		t.Errorf("%+v", r)
	}
	x.waiting(1)
	// One that commits does so to the end.
	stopCommitting()
	select {
	case r := <-first:
		t.Fatalf("answered before it is known: %+v", r)
	case <-time.After(50 * time.Millisecond):
	}
	lock.release()
	if r := <-first; r.err != nil || r.e.Seq != 2 {
		t.Errorf("%+v", r)
	}
	if r := <-third; r.err != nil || r.e.Seq != 3 {
		t.Errorf("%+v", r)
	}
	if got := bodies(x.log()); got != "0 1 3" {
		t.Error(got)
	}
	x.idle()
}

func TestTooManyWaiting(t *testing.T) {
	x := tester{t, open(t), key(t)}
	x.must(who("a"), msg("0"))
	lock := x.hold()

	first := lock.line([]Draft{msg("1")})[0]
	room := x.room()
	x.s.writers.mu.Lock()
	x.s.writers.waiting[room] = make([]*write, maxWaitingSends)
	for i := range maxWaitingSends {
		x.s.writers.waiting[room][i] = &write{turn: make(chan bool, 1)}
	}
	x.s.writers.mu.Unlock()
	x.refused(who("a"), msg("one more"), "unavailable")

	x.s.writers.mu.Lock()
	x.s.writers.waiting[room] = nil
	x.s.writers.mu.Unlock()
	lock.release()
	if r := <-first; r.err != nil {
		t.Error(r.err)
	}
}

// A deleted room starts over for those that were waiting to write to it.
func TestCommitToDeletedRoom(t *testing.T) {
	x := tester{t, open(t), key(t)}
	x.must(who("a"), msg("0"))
	room := x.room()
	lock := x.block(`DELETE FROM rooms WHERE id = $1`)
	out := lock.line([]Draft{msg("1"), msg("2"), msg("3"), msg("4")})
	lock.release()
	for _, c := range out {
		if r := <-c; r.err != nil || r.dup {
			t.Fatalf("%+v", r)
		}
	}
	if x.room() == room || len(x.log()) != 4 {
		t.Error("not a new room with what was sent")
	}
	x.idle()
}

// Many senders do everything at once in one room, and what the log says is what they
// were answered and what the summaries say.
func TestCommitStorm(t *testing.T) {
	x := tester{t, open(t), key(t)}
	ctx := t.Context()
	var roots []string
	for i := range 5 {
		roots = append(roots, x.must(who("root"), msg(fmt.Sprint("root ", i))).ID)
	}

	type answer struct {
		id  string
		seq int64
	}
	var (
		wg      sync.WaitGroup
		mu      sync.Mutex
		stored  = map[string]int64{}
		last    int64 // the highest seq that anybody was told of
		answers = make([][]answer, 32)
	)
	for w := range answers {
		wg.Go(func() {
			me := who(fmt.Sprint("w", w))
			var mine []string // messages of this one
			for i := range 40 {
				d := msg(fmt.Sprint(w, "-", i))
				root := roots[rand.IntN(len(roots))]
				switch rand.IntN(10) {
				case 0:
					d.Thread = &root
				case 1, 2:
					d = react(root, fmt.Sprint(rand.IntN(4)))
				case 3:
					d.Mentions = []string{"p_x", "p_y"}
				case 4:
					if len(mine) > 0 {
						d = rel(TypeEdit, mine[rand.IntN(len(mine))])
						d.Body = ptr("edited")
					}
				case 5:
					if len(mine) > 0 {
						d = rel(TypeRedaction, mine[len(mine)-1])
						mine = mine[:len(mine)-1]
					}
				}
				var twice sync.WaitGroup
				n := 1 + rand.IntN(2)
				got := make([]sent, n)
				mu.Lock()
				before := last
				mu.Unlock()
				for j := range n {
					twice.Go(func() {
						sctx := ctx
						if j == 1 && rand.IntN(3) == 0 { // the second one loses patience
							c, cancel := context.WithTimeout(ctx, time.Duration(rand.IntN(3000))*time.Microsecond)
							defer cancel()
							sctx = c
						}
						e, dup, err := x.s.Append(sctx, x.k, me, d)
						got[j] = sent{e, dup, err}
					})
				}
				twice.Wait()
				fresh := 0
				for j, r := range got {
					var no *Refusal
					switch {
					case errors.As(r.err, &no) && (no.Code == "already" || no.Code == "invalid") && d.Type != TypeMessage:
						continue
					case r.err != nil && j == 1 && sctxErr(r.err):
						continue
					case r.err != nil:
						t.Errorf("%s: %v", d.Type, r.err)
						continue
					}
					if !r.dup {
						fresh++
						// It is after all that was stored before it was sent.
						if r.e.Seq <= before {
							t.Errorf("seq %d after %d was answered", r.e.Seq, before)
						}
					}
					mu.Lock()
					if at, ok := stored[d.ID]; ok && at != r.e.Seq {
						t.Errorf("%s has seqs %d and %d", d.ID, at, r.e.Seq)
					}
					stored[d.ID] = r.e.Seq
					last = max(last, r.e.Seq)
					mu.Unlock()
					if d.Type == TypeMessage && d.Thread == nil && !slices.Contains(mine, d.ID) {
						mine = append(mine, d.ID)
					}
				}
				if fresh > 1 {
					t.Errorf("%s was stored twice", d.ID)
				}
			}
		})
	}
	wg.Wait()
	x.idle()

	_, es, err := x.s.Log(ctx, x.k, 0, nil, 100_000)
	if err != nil {
		t.Fatal(err)
	}
	var (
		at                          = map[string]*Event{}
		messages, mentions, replies int64
		scores                      = map[string]int{}
		counts                      = map[string]int{}
	)
	for i, e := range es {
		if e.Seq != int64(i+1) {
			t.Fatalf("event %d has seq %d", i, e.Seq)
		}
		if i > 0 && e.TS.Before(es[i-1].TS) {
			t.Errorf("seq %d is older than the one before", e.Seq)
		}
		at[e.ID] = e
		switch {
		case e.Type == TypeMessage && !e.Redacted:
			messages++
			mentions += int64(len(e.Mentions))
			fallthrough
		case e.Type == TypeMessage:
			if e.Thread != nil {
				counts[*e.Thread]++
				replies++
			}
		case e.Type == TypeReaction && !e.Redacted:
			scores[*e.Target]++
		}
	}
	for id, seq := range stored {
		if e := at[id]; e == nil || e.Seq != seq {
			t.Errorf("%s was answered with seq %d and is %v", id, seq, e)
		}
	}
	for _, e := range es {
		if e.Type == TypeMessage && (e.Score != scores[e.ID] || e.ReplyCount != counts[e.ID]) {
			t.Errorf("%s has score %d of %d and %d replies of %d", e.ID, e.Score, scores[e.ID], e.ReplyCount, counts[e.ID])
		}
	}
	var gotMessages, gotMentions, bytes, size int64
	x.scan(`SELECT messages FROM rooms WHERE id = $1`, &gotMessages)
	x.scan(`SELECT bytes FROM rooms WHERE id = $1`, &bytes)
	x.scan(`SELECT sum(size) FROM events WHERE room_id = $1`, &size)
	x.scan(`SELECT count(*) FROM mentions WHERE room_id = $1`, &gotMentions)
	if gotMessages != messages || gotMentions != mentions || bytes != size {
		t.Errorf("messages %d of %d, mentions %d of %d, bytes %d of %d", gotMessages, messages, gotMentions, mentions, bytes, size)
	}
	if n := x.transactions(1); n >= len(es) || replies == 0 {
		t.Errorf("%d events in %d transactions, %d replies", len(es), n, replies)
	}
}

func sctxErr(err error) bool {
	return errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)
}

// Two servers write to one room, each with a queue of its own.
func TestCommitFromTwoServers(t *testing.T) {
	a := tester{t, open(t), key(t)}
	b := tester{t, open(t), a.k}
	var wg sync.WaitGroup
	for i := range 20 {
		wg.Go(func() {
			x := a
			if i%2 == 0 {
				x = b
			}
			for range 20 {
				if _, _, err := x.s.Append(t.Context(), x.k, who(uuid.NewString()), msg("m")); err != nil {
					t.Error(err)
				}
			}
		})
	}
	wg.Wait()
	if n := len(a.log()); n != 400 {
		t.Errorf("%d events", n)
	}
	a.idle()
	b.idle()
}
