package store

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/directory"
)

// sweep goes on until the room is within the limits, and checks what must hold
// after any sweep.
func (t tester) sweep(r directory.Retention, batch int) Swept {
	t.Helper()
	var sum Swept
	for {
		got, err := t.s.SweepRoom(t.Context(), t.k, r, batch)
		if err != nil {
			t.Fatal(err)
		}
		sum.Events += got.Events
		sum.Bytes += got.Bytes
		if !got.More {
			break
		}
	}
	t.consistent()
	return sum
}

func (t tester) consistent() {
	t.Helper()
	var head, floor, bytes, first, sum int64
	if err := t.s.pool.QueryRow(t.Context(), `
		SELECT head_seq, floor_seq, bytes,
			coalesce((SELECT min(seq) FROM events WHERE room_id = r.id), head_seq + 1),
			(SELECT coalesce(sum(size), 0) FROM events WHERE room_id = r.id)
		FROM rooms r WHERE tenant = $1 AND board = $2 AND key = $3`,
		t.k.Tenant, t.k.Board, t.k.Room).Scan(&head, &floor, &bytes, &first, &sum); err != nil {
		t.Fatal(err)
	}
	var messages, visible, stray int64
	if err := t.s.pool.QueryRow(t.Context(), `
		SELECT messages, (SELECT count(*) FROM events WHERE room_id = r.id AND type = 'm.message' AND NOT redacted),
			(SELECT count(*) FROM unnest(pins) p WHERE NOT EXISTS
				(SELECT 1 FROM events WHERE room_id = r.id AND id = p AND NOT redacted)) +
			(SELECT count(*) FROM mentions n WHERE n.room_id = r.id AND NOT EXISTS
				(SELECT 1 FROM events WHERE room_id = r.id AND seq = n.seq AND NOT redacted))
		FROM rooms r WHERE tenant = $1 AND board = $2 AND key = $3`,
		t.k.Tenant, t.k.Board, t.k.Room).Scan(&messages, &visible, &stray); err != nil {
		t.Fatal(err)
	}
	if messages != visible || stray != 0 {
		t.Errorf("messages is %d and there are %d; %d pins or mentions are of nothing", messages, visible, stray)
	}
	if floor != first || bytes != sum {
		t.Errorf("floor_seq is %d and the oldest %d; bytes is %d and the sum %d", floor, first, bytes, sum)
	}
}

func (t tester) seqs() string {
	t.Helper()
	_, es, err := t.s.Log(t.Context(), t.k, 0, nil, 1000)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range es {
		out = append(out, fmt.Sprint(e.Seq))
	}
	return strings.Join(out, " ")
}

func TestSweepCount(t *testing.T) {
	x := tester{t, open(t), key(t)}
	a, b := who("a"), who("b")
	m1 := x.must(a, msg("m1"))   // 1
	m2 := x.must(a, msg("m2"))   // 2
	r1 := msg("reply")           // 3
	r1.Thread = &m1.ID           //
	x.must(b, r1)                //
	x.must(a, react(m1.ID, "+")) // 4, goes with m1
	taken := x.must(b, react(m1.ID, "+"))
	x.must(b, rel(TypeRedaction, taken.ID)) // 5 and 6 stay for their own turn
	x.must(a, react(m2.ID, "+"))            // 7
	ed := rel(TypeEdit, m1.ID)
	ed.Body = ptr("edited")
	x.must(a, ed) // 8, goes with m1
	custom := rel("a.b", m1.ID)
	x.must(a, custom) // 9 stays

	if got := x.sweep(directory.Retention{}, 10); got.Events != 0 {
		t.Fatalf("swept without a limit: %+v", got)
	}
	if got := x.sweep(directory.Retention{MaxEvents: 8}, 10); got.Events != 3 || got.Bytes != 8 {
		t.Errorf("%+v", got)
	}
	if s := x.seqs(); s != "2 3 5 6 7 9" {
		t.Error(s)
	}

	// The summary of what is kept is whole.
	es, _ := x.page(MessagesQuery{Order: OrderNew, Reader: a.ID})
	if len(es) != 1 || es[0].Score != 1 || es[0].MyReactions["+"] == "" {
		t.Errorf("%+v", es)
	}
	// A reply outlives its root, which takes no more of them.
	if es, _ := x.page(MessagesQuery{Order: OrderOld, Thread: &m1.ID}); bodies(es) != "reply" {
		t.Error(bodies(es))
	}
	late := msg("late")
	late.Thread = &m1.ID
	x.refused(a, late, "not_found")
	x.refused(a, react(m1.ID, "-"), "not_found")

	// Everything goes, the seqs go on.
	x.sweep(directory.Retention{MaxAge: time.Nanosecond}, 2)
	r, err := x.s.Room(t.Context(), x.k)
	if err != nil || r.HeadSeq != 9 || r.FloorSeq != 10 {
		t.Errorf("%+v %v", r, err)
	}
	if e := x.must(a, msg("again")); e.Seq != 10 {
		t.Error(e.Seq)
	}
	x.consistent()
}

func TestSweepAge(t *testing.T) {
	x := tester{t, open(t), key(t)}
	a := who("a")
	for i := range 7 {
		x.must(a, msg(fmt.Sprint(i)))
	}
	if _, err := x.s.pool.Exec(t.Context(), `
		UPDATE events SET ts = now() - interval '2 hours'
		WHERE room_id = `+roomID+` AND seq <= 5`, x.k.Tenant, x.k.Board, x.k.Room); err != nil {
		t.Fatal(err)
	}
	if got := x.sweep(directory.Retention{MaxAge: time.Hour}, 2); got.Events != 5 {
		t.Errorf("%+v", got)
	}
	if s := x.seqs(); s != "6 7" {
		t.Error(s)
	}
}

func TestSweepBytes(t *testing.T) {
	x := tester{t, open(t), key(t)}
	a := who("a")
	for range 3 {
		m := x.must(a, msg(strings.Repeat("m", 10)))
		ed := rel(TypeEdit, m.ID)
		ed.Body = ptr(strings.Repeat("e", 20))
		x.must(a, ed)
	}
	// 90 bytes. The first message takes its edit along, and that is enough.
	if got := x.sweep(directory.Retention{MaxBytes: 60}, 100); got.Events != 2 || got.Bytes != 30 {
		t.Errorf("%+v", got)
	}
	if s := x.seqs(); s != "3 4 5 6" {
		t.Error(s)
	}
	// Across batches it does not go further than it has to either.
	if got := x.sweep(directory.Retention{MaxBytes: 30}, 1); got.Bytes != 30 {
		t.Errorf("%+v", got)
	}
	if s := x.seqs(); s != "5 6" {
		t.Error(s)
	}
}

func TestSweepBoundsBatchByReactions(t *testing.T) {
	x := tester{t, open(t), key(t)}
	for i := range 4 {
		m := x.must(who("a"), msg(fmt.Sprint(i)))
		for j := range 5 {
			x.must(who(fmt.Sprint(j)), react(m.ID, "+"))
		}
	}
	got, err := x.s.SweepRoom(t.Context(), x.k, directory.Retention{MaxEvents: 1}, 6)
	if err != nil || got.Events != 6 || !got.More {
		t.Errorf("%+v %v", got, err)
	}
	x.sweep(directory.Retention{MaxEvents: 1}, 6)
}

func TestSweepersAndSendersAtOnce(t *testing.T) {
	x := tester{t, open(t), key(t)}
	limits := directory.Retention{MaxEvents: 20}
	stop := make(chan struct{})
	var senders, sweepers sync.WaitGroup
	for i := range 4 {
		senders.Go(func() {
			p := who(fmt.Sprint(i))
			for range 60 {
				m, _, err := x.s.Append(t.Context(), x.k, p, msg("hello"))
				if err != nil {
					t.Error(err)
					return
				}
				// The message may be gone by now, and nothing worse.
				_, _, err = x.s.Append(t.Context(), x.k, p, react(m.ID, "+"))
				if r, ok := err.(*Refusal); err != nil && (!ok || r.Code != "not_found") {
					t.Error(err)
				}
			}
		})
	}
	for range 3 {
		sweepers.Go(func() {
			for {
				select {
				case <-stop:
					return
				default:
				}
				if _, err := x.s.SweepRoom(t.Context(), x.k, limits, 10); err != nil {
					t.Error(err)
					return
				}
			}
		})
	}
	senders.Wait()
	close(stop)
	sweepers.Wait()
	x.sweep(limits, 10)
	if r, err := x.s.Room(t.Context(), x.k); err != nil || r.HeadSeq-r.FloorSeq+1 > 20 {
		t.Errorf("%+v %v", r, err)
	}
}

func TestSweepNoRoom(t *testing.T) {
	x := tester{t, open(t), key(t)}
	x.k.Room = uuid.NewString()
	if got, err := x.s.SweepRoom(t.Context(), x.k, directory.Retention{MaxEvents: 1}, 1); err != nil || got.Events != 0 {
		t.Error(got, err)
	}
}

// A redacted message shows no reactions, but the events are there.
func TestSweepRedacted(t *testing.T) {
	x := tester{t, open(t), key(t)}
	a := who("a")
	m := x.must(a, msg("m"))
	x.must(a, react(m.ID, "+"))
	ed := rel(TypeEdit, m.ID)
	ed.Body = ptr("edited")
	x.must(a, ed)
	x.must(a, rel(TypeRedaction, m.ID))
	if got := x.sweep(directory.Retention{MaxEvents: 3}, 10); got.Events != 3 || got.Bytes != 7 {
		t.Errorf("%+v", got)
	}
	if s := x.seqs(); s != "4" {
		t.Error(s)
	}
}

// The previews of a message go with it, so the room is no larger for them once it is picked.
func TestSweepBytesOfPreviews(t *testing.T) {
	s := open(t)
	for _, batch := range []int{1, 2, 100} {
		t.Run(fmt.Sprint(batch), func(t *testing.T) {
			x := tester{t, s, key(t)}
			a := who("a")
			m := x.must(a, msg(strings.Repeat("a", 30)))
			x.must(a, msg(strings.Repeat("b", 40)))
			x.preview(m.ID, 100)
			if got := x.sweep(directory.Retention{MaxBytes: 100}, batch); got.Events != 2 || got.Bytes != 130 {
				t.Errorf("%+v", got)
			}
			if s := x.seqs(); s != "2" {
				t.Error(s)
			}

			// Those that were replaced or taken off count until they go.
			x = tester{t, s, key(t)}
			m = x.must(a, msg(strings.Repeat("a", 30)))
			x.preview(m.ID, 50)
			ed := rel(TypeEdit, m.ID)
			ed.Body = ptr(strings.Repeat("e", 20))
			x.must(a, ed)
			x.must(a, msg(strings.Repeat("b", 40)))
			x.preview(m.ID, 60)
			if _, err := s.RemovePreviews(t.Context(), x.k, m.ID, "staff"); err != nil {
				t.Fatal(err)
			}
			if got := x.sweep(directory.Retention{MaxBytes: 40}, batch); got.Events != 5 {
				t.Errorf("%+v", got)
			}
			if s := x.seqs(); s != "4" {
				t.Error(s)
			}

			// Nothing tells of these any more on the message, so they wait for their own turn.
			x = tester{t, s, key(t)}
			m = x.must(a, msg(strings.Repeat("a", 30)))
			x.preview(m.ID, 100)
			if _, err := s.RemovePreviews(t.Context(), x.k, m.ID, "staff"); err != nil {
				t.Fatal(err)
			}
			x.must(a, msg(strings.Repeat("b", 40)))
			if got := x.sweep(directory.Retention{MaxBytes: 60}, batch); got.Events != 2 || got.Bytes != 130 {
				t.Errorf("%+v", got)
			}
			if s := x.seqs(); s != "3 4" {
				t.Error(s)
			}
		})
	}
}

// preview has the server say something of so many bytes about the links of a message.
func (t tester) preview(target string, size int) {
	t.Helper()
	const around = `{"previews":[{"title":""}]}`
	d := rel(TypePreview, target)
	if err := t.s.pool.QueryRow(t.Context(), `SELECT edited_seq FROM events WHERE room_id = `+roomID+` AND id = $4`,
		t.k.Tenant, t.k.Board, t.k.Room, target).Scan(&d.EditedSeq); err != nil {
		t.Fatal(err)
	}
	d.Content = json.RawMessage(strings.Replace(around, `""`, `"`+strings.Repeat("p", size-len(around))+`"`, 1))
	t.must(&staff, d)
}
