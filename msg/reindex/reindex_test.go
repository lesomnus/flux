package reindex

import (
	"context"
	"fmt"
	"os"
	"testing"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/search"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

// one is a directory of one board.
type one struct {
	directory.Directory
	board directory.Board
}

func (o *one) Board(_ context.Context, id string) (*directory.Board, error) {
	if id != o.board.ID {
		return nil, directory.ErrNotFound
	}
	b := o.board
	return &b, nil
}

func TestTurningSearchOnAndOff(t *testing.T) {
	url := os.Getenv("FLUX_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("FLUX_TEST_DATABASE_URL is not set; run scripts/test.sh")
	}
	st, err := store.Open(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	dir := &one{board: directory.Board{ID: "b-" + uuid.NewString(), Tenant: "t-" + uuid.NewString()}}
	b := &dir.board
	ann := &session.Participant{ID: "p_ann", Kind: session.KindAnon, Name: "ann", Subject: "ann"}
	send := func(room, body, target string) string {
		t.Helper()
		d := store.Draft{ID: uuid.NewString(), Type: store.TypeMessage, Body: &body}
		if target != "" {
			d.Type, d.Target = store.TypeEdit, &target
		}
		if body == "" {
			d.Type, d.Body = store.TypeRedaction, nil
		}
		if _, _, err := st.Append(t.Context(), store.RoomKey{Tenant: b.Tenant, Board: b.ID, Room: room}, ann, d); err != nil {
			t.Fatal(err)
		}
		return d.ID
	}
	find := func(q string) (int, bool) {
		t.Helper()
		parsed, err := search.Parse(q)
		if err != nil {
			t.Fatal(err)
		}
		p, err := st.Search(t.Context(), store.SearchQuery{Tenant: b.Tenant, Board: b.ID, Query: parsed, Limit: 1000})
		if err != nil {
			t.Fatal(err)
		}
		return len(p.Results), p.Complete
	}
	tick := func(c Config) {
		t.Helper()
		c.Store, c.Directory, c.Eager = st, dir, true
		if err := New(c).Tick(t.Context(), true); err != nil {
			t.Fatal(err)
		}
	}

	// More than a batch in one room, and few in others.
	for i := range fillBatch + 50 {
		send("busy", fmt.Sprint("의자 ", i), "")
	}
	for i := range 5 {
		send(fmt.Sprint("room", i), "의자", "")
	}
	send("busy", "책상", send("busy", "의자", ""))
	send("busy", "", send("busy", "의자", ""))

	b.Features.Search = true
	if err := st.WantSearch(t.Context(), b.Tenant, b.ID); err != nil {
		t.Fatal(err)
	}
	send("busy", "의자 새것", "")
	if n, complete := find("의자"); n != 1 || complete {
		t.Error("before it is filled in:", n, complete)
	}
	tick(Config{}) // too early
	if _, complete := find("의자"); complete {
		t.Error("filled in before every server knows")
	}
	tick(Config{Grace: 1})
	if n, complete := find("의자"); n != fillBatch+56 || !complete {
		t.Error("filled in:", n, complete)
	}
	if n, _ := find("책상"); n != 1 {
		t.Error("the edited one:", n)
	}
	tick(Config{Again: b.ID})
	if n, complete := find("의자"); n != fillBatch+56 || !complete {
		t.Error("again:", n, complete)
	}

	b.Features.Search = false
	tick(Config{})
	if n, _ := find("의자"); n != 0 {
		t.Error("off:", n)
	}
	send("busy", "의자", "")
	b.Features.Search = true
	if err := st.WantSearch(t.Context(), b.Tenant, b.ID); err != nil {
		t.Fatal(err)
	}
	tick(Config{Grace: 1})
	if n, _ := find("의자"); n != fillBatch+57 {
		t.Error("on again:", n)
	}
}
