package store

import (
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
)

func (t tester) count() int64 {
	t.Helper()
	got, err := t.s.Counts(t.Context(), t.k.Tenant, t.k.Board, Reader{}, []string{t.k.Room})
	if err != nil {
		t.Fatal(err)
	}
	return got[0].Messages
}

// The counter does not drift, whoever redacts and sweeps at once.
func TestMessagesCounter(t *testing.T) {
	x := tester{t, open(t), key(t)}
	a, mod := who("a"), who("mod", session.RoleModerator)
	m := x.must(a, msg("1"))
	reply := msg("2")
	reply.Thread = &m.ID
	x.must(a, reply)
	like := x.must(a, react(m.ID, "+"))
	x.must(a, rel("a.b", m.ID))
	if n := x.count(); n != 2 {
		t.Errorf("%d", n)
	}
	x.must(a, rel(TypeRedaction, like.ID))
	x.must(a, rel(TypeRedaction, reply.ID))
	if n := x.count(); n != 1 {
		t.Errorf("%d", n)
	}

	var wg sync.WaitGroup
	for i := range 4 {
		wg.Go(func() {
			for range 25 {
				d := msg(fmt.Sprint(i))
				d.Mentions = []string{"p_x"}
				e, _, err := x.s.Append(t.Context(), x.k, a, d)
				if err != nil {
					t.Error(err)
					return
				}
				var both sync.WaitGroup
				for range 2 {
					// One of them, or the sweep, is late.
					both.Go(func() { x.s.Append(t.Context(), x.k, mod, rel(TypeRedaction, e.ID)) })
					both.Go(func() { x.s.Append(t.Context(), x.k, mod, rel(TypePin, e.ID)) })
				}
				both.Go(func() { x.s.SweepRoom(t.Context(), x.k, directory.Retention{MaxEvents: 20}, 10) })
				both.Wait()
			}
		})
	}
	wg.Wait()
	x.consistent()
}

func TestCounts(t *testing.T) {
	x := tester{t, open(t), key(t)}
	x.must(who("a"), msg("1"))
	got, err := x.s.Counts(t.Context(), x.k.Tenant, x.k.Board, Reader{}, []string{"none", "r", "none"})
	if err != nil || len(got) != 2 || got[0].Room != "none" || got[0].Messages != 0 || got[0].LastActivity != nil ||
		got[1].Messages != 1 || got[1].HeadSeq != 1 || got[1].LastActivity == nil {
		t.Errorf("%+v %v", got, err)
	}
	for _, other := range []RoomKey{{Tenant: "other", Board: "b"}, {Tenant: x.k.Tenant, Board: "other"}} {
		if got, err := x.s.Counts(t.Context(), other.Tenant, other.Board, Reader{}, []string{"r"}); err != nil || got[0].HeadSeq != 0 {
			t.Errorf("%+v %v", got, err)
		}
	}
}

func TestPins(t *testing.T) {
	x := tester{t, open(t), key(t)}
	a := who("a")
	pinned := func() string {
		t.Helper()
		r, err := x.s.Room(t.Context(), x.k)
		if err != nil {
			t.Fatal(err)
		}
		es, err := x.s.Pinned(t.Context(), &r, 0)
		if err != nil {
			t.Fatal(err)
		}
		return bodies(es)
	}
	ms := make([]*Event, MaxPins+1)
	for i := range ms {
		ms[i] = x.must(a, msg(fmt.Sprint(i)))
	}
	like := x.must(a, react(ms[0].ID, "+"))
	x.refused(a, rel(TypePin, like.ID), "invalid")
	x.refused(a, rel(TypePin, uuid.NewString()), "not_found")
	x.refused(a, rel(TypeUnpin, ms[0].ID), "already")

	pin := rel(TypePin, ms[0].ID)
	at := x.must(a, pin)
	if _, dup, err := x.s.Append(t.Context(), x.k, a, pin); err != nil || !dup {
		t.Errorf("sent again: %v %v", dup, err)
	}
	x.refused(a, rel(TypePin, ms[0].ID), "already")
	x.refused(a, rel(TypeRedaction, at.ID), "invalid")
	x.refused(a, react(at.ID, "+"), "invalid")
	x.must(a, rel(TypePin, ms[1].ID))
	if got := pinned(); got != "1 0" {
		t.Error(got)
	}
	x.must(a, rel(TypeUnpin, ms[1].ID))
	x.must(a, rel(TypePin, ms[1].ID))
	for _, m := range ms[2:MaxPins] {
		x.must(a, rel(TypePin, m.ID))
	}
	x.refused(a, rel(TypePin, ms[MaxPins].ID), "too_large")

	x.must(a, rel(TypeRedaction, ms[2].ID))
	x.refused(a, rel(TypePin, ms[2].ID), "invalid")
	r, _ := x.s.Room(t.Context(), x.k)
	x.sweep(directory.Retention{MaxEvents: r.HeadSeq - 1}, 100) // the first message
	if got := pinned(); got != "9 8 7 6 5 4 3 1" {
		t.Error(got)
	}
	x.sweep(directory.Retention{MaxEvents: 1}, 3)
	if got := pinned(); got != "" {
		t.Error(got)
	}
}

func TestReaderRooms(t *testing.T) {
	x := tester{t, open(t), key(t)}
	a, b := who("a"), who("b")
	in := func(room string) tester { y := x; y.k.Room = room; return y }
	list := func(p string, which Which, order RoomOrder) string {
		t.Helper()
		var out []string
		for cursor, n := "", 0; n < 10; n++ {
			rooms, next, err := x.s.ReaderRooms(t.Context(), x.k.Tenant, x.k.Board,
				ReaderRoomsQuery{Which: which, Order: order, Reader: Reader{ID: p}, Cursor: cursor, Limit: 1})
			if err != nil {
				t.Fatal(err)
			}
			for _, r := range rooms {
				s := r.Name
				if u := r.Unread(); u != nil {
					s += fmt.Sprintf(":%d", *u)
				}
				out = append(out, s)
			}
			if cursor = next; cursor == "" {
				break
			}
		}
		return strings.Join(out, " ")
	}

	in("wrote").must(a, msg("1"))
	in("wrote").must(b, msg("2"))
	in("wrote").must(b, msg("3"))
	in("marked").must(b, msg("1"))
	if at, moved, err := x.s.MarkRead(t.Context(), in("marked").k, a.ID, 5); at != 1 || !moved || err != nil {
		t.Error(at, moved, err)
	}
	if at, moved, err := x.s.MarkRead(t.Context(), in("marked").k, a.ID, 0); at != 1 || moved || err != nil {
		t.Error(at, moved, err)
	}
	liked := in("liked").must(b, msg("1"))
	in("liked").must(a, react(liked.ID, "+"))
	in("swept").must(a, msg("1"))
	in("swept").must(b, msg("2"))
	if _, err := x.s.SetRoom(t.Context(), in("empty").k, RoomPatch{Closed: ptr(true)}, "x"); err != nil {
		t.Fatal(err)
	}

	for _, tt := range []struct {
		p     string
		which Which
		order RoomOrder
		want  string
	}{
		{a.ID, RoomsMine, RoomsByName, "marked:0 swept:1 wrote:2"},
		{a.ID, RoomsMine, RoomsByActivity, "swept:1 marked:0 wrote:2"},
		{a.ID, RoomsUnread, RoomsByActivity, "swept:1 wrote:2"},
		{a.ID, RoomsAll, RoomsByName, "empty liked marked:0 swept:1 wrote:2"},
		{"", RoomsAll, RoomsByActivity, "empty swept liked marked wrote"},
		{"p_nobody", RoomsMine, RoomsByName, ""},
	} {
		if got := list(tt.p, tt.which, tt.order); got != tt.want {
			t.Errorf("%s %s %s: want %q, got %q", tt.p, tt.which, tt.order, tt.want, got)
		}
	}

	in("swept").sweep(directory.Retention{MaxAge: 1}, 10)
	if got := list(a.ID, RoomsUnread, RoomsByActivity); got != "wrote:2" {
		t.Error("what is gone is not unread:", got)
	}

	// The same participant id elsewhere finds nothing.
	for _, k := range []RoomKey{{Tenant: "other", Board: "b"}, {Tenant: x.k.Tenant, Board: "other"}} {
		rooms, _, err := x.s.ReaderRooms(t.Context(), k.Tenant, k.Board,
			ReaderRoomsQuery{Which: RoomsMine, Order: RoomsByName, Reader: Reader{ID: a.ID}, Limit: 10})
		if err != nil || len(rooms) != 0 {
			t.Errorf("%+v %v", rooms, err)
		}
	}
}

func TestMentions(t *testing.T) {
	x := tester{t, open(t), key(t)}
	a, b := who("a"), who("b")
	say := func(body string, to ...string) *Event {
		d := msg(body)
		d.Mentions = to
		return x.must(a, d)
	}
	list := func(tenant, board, p string) string {
		t.Helper()
		var out []string
		for cursor, n := "", 0; n < 10; n++ {
			ms, next, err := x.s.Mentions(t.Context(), tenant, board, Reader{ID: p}, cursor, 1)
			if err != nil {
				t.Fatal(err)
			}
			for _, m := range ms {
				if !slices.Contains(m.Event.Mentions, p) || m.Room != x.k.Room {
					t.Errorf("%+v", m)
				}
				out = append(out, fmt.Sprintf("%s:%v", *m.Event.Body, m.Read))
			}
			if cursor = next; cursor == "" {
				break
			}
		}
		return strings.Join(out, " ")
	}
	say("1", b.ID)
	gone := say("2", b.ID, "p_c")
	say("3", b.ID)
	if _, _, err := x.s.MarkRead(t.Context(), x.k, b.ID, 1); err != nil {
		t.Fatal(err)
	}
	if got := list(x.k.Tenant, x.k.Board, b.ID); got != "3:false 2:false 1:true" {
		t.Error(got)
	}
	x.must(a, rel(TypeRedaction, gone.ID))
	if got := list(x.k.Tenant, x.k.Board, b.ID); got != "3:false 1:true" {
		t.Error(got)
	}
	if got := list(x.k.Tenant, x.k.Board, "p_c"); got != "" {
		t.Error(got)
	}
	if got := list("other", x.k.Board, b.ID) + list(x.k.Tenant, "other", b.ID); got != "" {
		t.Error("found elsewhere:", got)
	}
	x.sweep(directory.Retention{MaxEvents: 3}, 10)
	if got := list(x.k.Tenant, x.k.Board, b.ID); got != "3:false" {
		t.Error(got)
	}
	if err := x.s.DeleteRoom(t.Context(), x.k, "x"); err != nil {
		t.Fatal(err)
	}
	if got := list(x.k.Tenant, x.k.Board, b.ID); got != "" {
		t.Error(got)
	}
}
