package store

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/search"
)

func (t tester) search(q string, narrow ...func(*SearchQuery)) (bodies []string, page *SearchPage) {
	t.Helper()
	parsed, err := search.Parse(q)
	if err != nil {
		t.Fatal(err)
	}
	sq := SearchQuery{Tenant: t.k.Tenant, Board: t.k.Board, Query: parsed, Limit: 50}
	for _, f := range narrow {
		f(&sq)
	}
	page, err = t.s.Search(t.Context(), sq)
	if err != nil {
		t.Fatalf("search %s: %v", q, err)
	}
	for _, f := range page.Results {
		body := ""
		if f.Event.Body != nil {
			body = *f.Event.Body
		}
		bodies = append(bodies, body)
	}
	return bodies, page
}

func (t tester) finds(q string, want ...string) {
	t.Helper()
	if got, _ := t.search(q); !slices.Equal(got, want) {
		t.Errorf("search %s: %q, want %q", q, got, want)
	}
}

func searched(t *testing.T) tester {
	s := open(t)
	k := key(t)
	if err := s.WantSearch(t.Context(), k.Tenant, k.Board); err != nil {
		t.Fatal(err)
	}
	return tester{t, s, k}
}

// indexed counts the rows of the index that a tenant has.
func (t tester) indexed() (n int) {
	t.Helper()
	err := t.s.pool.QueryRow(t.Context(), `SELECT count(*) FROM search_messages m JOIN rooms r ON r.id = m.room_id
		WHERE r.tenant = $1`, t.k.Tenant).Scan(&n)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func TestSearchFollowsTheLog(t *testing.T) {
	x := searched(t)
	ann, bob := who("ann"), who("bob")
	a := x.must(ann, msg("회의실의자를 옮겼어요"))
	b := x.must(bob, msg("Meeting 의자"))
	x.must(bob, react(a.ID, "의자"))
	x.finds("의자", "Meeting 의자", "회의실의자를 옮겼어요")
	x.finds("meet 의", "Meeting 의자")

	// An edit replaces what is found, and one of a message without a word brings it in.
	edit := rel(TypeEdit, a.ID)
	edit.Body = ptr("책상을 옮겼어요")
	x.must(ann, edit)
	x.finds("의자", "Meeting 의자")
	x.finds("책상", "책상을 옮겼어요")
	bare := msg("")
	bare.Body, bare.Content = nil, []byte(`{"의자":1}`)
	c := x.must(ann, bare)
	edit = rel(TypeEdit, c.ID)
	edit.Body = ptr("의자!")
	x.must(ann, edit)
	x.finds("의자", "의자!", "Meeting 의자")

	// Hidden by reports, and shown again.
	if _, err := x.s.setHeld(t.Context(), x.k, TypeHold, b.ID, nil); err != nil {
		t.Fatal(err)
	}
	x.finds("meeting")
	if _, err := x.s.setHeld(t.Context(), x.k, TypeRelease, b.ID, nil); err != nil {
		t.Fatal(err)
	}
	x.finds("meeting", "Meeting 의자")

	// A redaction leaves nothing of the text.
	x.must(bob, rel(TypeRedaction, b.ID))
	x.finds("meeting")
	if n := x.indexed(); n != 2 {
		t.Errorf("%d rows are left", n)
	}

	// Nor does retention, or the room.
	if _, err := x.s.SweepRoom(t.Context(), x.k, directory.Retention{MaxEvents: 1}, 1000); err != nil {
		t.Fatal(err)
	}
	if n := x.indexed(); n != 0 {
		t.Errorf("%d rows are left", n)
	}
	x.must(ann, msg("의자 하나"))
	if err := x.s.DeleteRoom(t.Context(), x.k, "staff/x"); err != nil {
		t.Fatal(err)
	}
	if n := x.indexed(); n != 0 {
		t.Errorf("%d rows are left", n)
	}
	x.finds("의자")
}

func TestSearchStaysInItsPlace(t *testing.T) {
	x := searched(t)
	ann, bob := who("ann"), who("bob")
	x.must(ann, msg("의자 r"))
	other := x
	other.k.Room = "r2"
	other.must(bob, msg("의자 r2"))
	board := x
	board.k.Board = "b2"
	if err := x.s.WantSearch(t.Context(), x.k.Tenant, "b2"); err != nil {
		t.Fatal(err)
	}
	board.must(ann, msg("의자 b2"))
	stranger := x
	stranger.k.Tenant += "-other"
	if err := x.s.WantSearch(t.Context(), stranger.k.Tenant, x.k.Board); err != nil {
		t.Fatal(err)
	}
	stranger.must(ann, msg("의자 other"))
	off := x
	off.k.Board = "off"
	off.must(ann, msg("의자 off"))

	check := func(want string, narrow func(*SearchQuery)) {
		t.Helper()
		if got, _ := x.search("의자", narrow); strings.Join(got, ",") != want {
			t.Errorf("got %q, want %s", got, want)
		}
	}
	for range 2 { // from the latest, and from the index
		check("의자 r2,의자 r", func(*SearchQuery) {})
		check("의자 r", func(q *SearchQuery) { q.Room = "r" })
		check("", func(q *SearchQuery) { q.Room = "nowhere" })
		check("의자 b2,의자 r2,의자 r", func(q *SearchQuery) { q.Board = "" })
		check("의자 b2,의자 r", func(q *SearchQuery) { q.Board, q.Participant = "", ann.ID })
		check("의자 r2", func(q *SearchQuery) { q.Participant = bob.ID })
		check("", func(q *SearchQuery) { q.Board = "off" })
		check("의자 other", func(q *SearchQuery) { q.Tenant = stranger.k.Tenant })
		x.window(t, 1)
	}
}

// window has the store look at so few of the latest messages one by one.
func (t tester) window(tt *testing.T, n int) {
	old := t.s.searchRecent
	t.s.searchRecent = n
	tt.Cleanup(func() { t.s.searchRecent = old })
}

func TestSearchPages(t *testing.T) {
	x := searched(t)
	ann := who("ann")
	var want []string
	rooms := []string{"r", "r2", "r3"}
	for i := range 90 {
		x.k.Room = rooms[i%3]
		body := fmt.Sprintf("의자 %d", i)
		if i%4 == 0 {
			body = "자의 의사" // has some of it, and is not it
		} else {
			want = append(want, body)
		}
		x.must(ann, msg(body))
	}
	slices.Reverse(want)
	for _, window := range []int{2000, 90, 7, 1} {
		x.window(t, window)
		for _, limit := range []int{1, 7, 50, 200} {
			var got []string
			for cursor, n := "", 0; ; n++ {
				bodies, page := x.search("의자", func(q *SearchQuery) { q.Cursor, q.Limit = cursor, limit })
				if len(bodies) > limit {
					t.Fatalf("%d on a page of %d", len(bodies), limit)
				}
				got = append(got, bodies...)
				if cursor = page.Next; cursor == "" {
					break
				}
				if n == 3 { // what is new does not move the pages
					x.must(ann, msg("새 의자"))
				}
			}
			if !slices.Equal(got, want) {
				t.Fatalf("window %d, limit %d: %q", window, limit, got)
			}
			// Take the new ones out of the way of the next round.
			_, page := x.search("새")
			for _, f := range page.Results {
				y := x
				y.k.Room = f.Room
				y.must(ann, rel(TypeRedaction, f.Event.ID))
			}
		}
	}
}

func TestSearchIsStopped(t *testing.T) {
	x := searched(t)
	x.must(who("ann"), msg("의자"))
	q, _ := search.Parse("의자")
	sq := SearchQuery{Tenant: x.k.Tenant, Board: x.k.Board, Query: q, Limit: 5}
	slow := func() {
		t.Helper()
		_, err := x.s.Search(t.Context(), sq)
		if r := (*Refusal)(nil); !errors.As(err, &r) || r.Code != "unavailable" {
			t.Fatalf("got %v", err)
		}
	}

	// A table that somebody has locked is as slow as they get.
	x.s.searchTimeout = 50 * time.Millisecond
	tx, err := x.s.pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(t.Context(), `LOCK TABLE search_messages`); err != nil {
		t.Fatal(err)
	}
	slow()
	if err := tx.Rollback(t.Context()); err != nil {
		t.Fatal(err)
	}
	x.finds("의자", "의자")

	// So is one that finds too many others searching.
	for range cap(x.s.searches) {
		x.s.searches <- struct{}{}
	}
	slow()
	for range cap(x.s.searches) {
		<-x.s.searches
	}
	x.finds("의자", "의자")
}

func TestSearchFindsFiles(t *testing.T) {
	x := searched(t)
	ann := who("ann")
	f, err := x.s.NewFile(t.Context(), x.k, ann, File{Name: "분기보고서.PDF", Type: "application/pdf", Size: 1})
	if err != nil {
		t.Fatal(err)
	}
	d := msg("")
	d.Body, d.Files = nil, []File{f}
	e := x.must(ann, d)
	x.finds("보고서.pdf", "")
	edit := rel(TypeEdit, e.ID)
	edit.Body = ptr("여기요")
	x.must(ann, edit)
	x.finds("보고서.pdf 여기", "여기요")
	if _, page := x.search("보고서"); len(page.Results[0].Matches) != 0 || page.Results[0].Matches == nil {
		t.Error(page.Results[0].Matches)
	}
}
