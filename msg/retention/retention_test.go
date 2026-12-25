package retention

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

// boards is a directory of boards that no other test has. The database has rooms
// of others, which must be left alone.
type boards map[string]*directory.Board

func (d boards) Board(_ context.Context, id string) (*directory.Board, error) {
	if b := d[id]; b != nil {
		return b, nil
	}
	return nil, directory.ErrNotFound
}
func (d boards) Tenant(context.Context, string) (*directory.Tenant, error) {
	return nil, directory.ErrNotFound
}
func (d boards) Key(context.Context, string) (*directory.Key, error) {
	return nil, directory.ErrNotFound
}

type env struct {
	*testing.T
	st     *store.Store
	dir    boards
	tenant string
}

func start(t *testing.T) *env {
	url := os.Getenv("FLUX_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("FLUX_TEST_DATABASE_URL is not set; run scripts/test.sh")
	}
	st, err := store.Open(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	return &env{t, st, boards{}, uuid.NewString()}
}

func (e *env) board(r directory.Retention) string {
	id := uuid.NewString()
	e.dir[id] = &directory.Board{ID: id, Tenant: e.tenant, Retention: r}
	return id
}

func (e *env) fill(tenant, board, room string, n int) store.RoomKey {
	e.Helper()
	k := store.RoomKey{Tenant: tenant, Board: board, Room: room}
	body := "hello"
	for range n {
		if _, _, err := e.st.Append(e.Context(), k, &session.Participant{ID: "p_a", Kind: session.KindAnon},
			store.Draft{ID: uuid.NewString(), Type: store.TypeMessage, Body: &body}); err != nil {
			e.Fatal(err)
		}
	}
	return k
}

func (e *env) kept(k store.RoomKey) int64 {
	e.Helper()
	r, err := e.st.Room(e.Context(), k)
	if err != nil {
		e.Fatal(err)
	}
	return r.HeadSeq - r.FloorSeq + 1
}

func (e *env) sweeper(rooms int) *Sweeper {
	return New(Config{Store: e.st, Directory: e.dir, Rooms: rooms, Batch: 3, Interval: 10 * time.Millisecond,
		Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
}

func TestAll(t *testing.T) {
	e := start(t)
	limited, free := e.board(directory.Retention{MaxEvents: 5}), e.board(directory.Retention{})
	var over []store.RoomKey
	for i := range 5 {
		over = append(over, e.fill(e.tenant, limited, fmt.Sprint(i), 12))
	}
	under, unbounded := e.fill(e.tenant, limited, "under", 4), e.fill(e.tenant, free, "r", 12)
	// A room that another tenant had under the same board id is not this board's.
	foreign := e.fill(uuid.NewString(), limited, "0", 12)

	reported := 0
	r, err := e.sweeper(2).All(t.Context(), func(store.RoomKey, store.Swept) { reported++ })
	if err != nil || r.Swept != 5 || r.Events != 35 || r.Bytes != 35*5 || reported != 5 {
		t.Errorf("%+v %v, %d reported", r, err, reported)
	}
	for _, k := range over {
		if n := e.kept(k); n != 5 {
			t.Errorf("%v keeps %d", k, n)
		}
	}
	for k, want := range map[store.RoomKey]int64{under: 4, unbounded: 12, foreign: 12} {
		if n := e.kept(k); n != want {
			t.Errorf("%v keeps %d, want %d", k, n, want)
		}
	}
	if r, err := e.sweeper(2).All(t.Context(), nil); err != nil || r.Events != 0 {
		t.Errorf("a second pass: %+v %v", r, err)
	}
}

func TestOneAtATime(t *testing.T) {
	e := start(t)
	unlock, err := e.st.LockSweep(t.Context(), true)
	if err != nil {
		t.Fatal(err)
	}
	if r, err := e.sweeper(1).Tick(t.Context()); err != nil || !r.Busy {
		t.Errorf("%+v %v", r, err)
	}
	unlock()
	if r, err := e.sweeper(1).Tick(t.Context()); err != nil || r.Busy {
		t.Errorf("%+v %v", r, err)
	}
}

// Two servers with cursors of their own get everything done between them.
func TestRunTwice(t *testing.T) {
	e := start(t)
	id := e.board(directory.Retention{MaxEvents: 5})
	var rooms []store.RoomKey
	for i := range 6 {
		rooms = append(rooms, e.fill(e.tenant, id, fmt.Sprint(i), 12))
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() { e.sweeper(4).Run(ctx) })
	}
	for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		left := 0
		for _, k := range rooms {
			if e.kept(k) != 5 {
				left++
			}
		}
		if left == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d rooms are over the limit", left)
		}
	}
	cancel()
	wg.Wait()
}

// moody is a directory that says one thing or another of every board.
type moody struct {
	boards
	err error
}

func (d *moody) Board(ctx context.Context, id string) (*directory.Board, error) {
	if d.err != nil {
		return nil, d.err
	}
	return d.boards.Board(ctx, id)
}

func TestHeldOfGoneBoards(t *testing.T) {
	e := start(t)
	there, going := e.board(directory.Retention{}), e.board(directory.Retention{})
	hold := func(board string) {
		body := "x"
		if _, _, err := e.st.Hold(t.Context(), store.RoomKey{Tenant: e.tenant, Board: board, Room: "r"},
			&session.Participant{ID: "p_a", Kind: session.KindAnon},
			store.Draft{ID: uuid.NewString(), Type: store.TypeMessage, Body: &body}, "policy"); err != nil {
			t.Fatal(err)
		}
	}
	hold(there)
	hold(going)
	dir := &moody{boards: e.dir}
	s := e.sweeper(1)
	s.Directory, s.Gone = dir, 300*time.Millisecond
	look := func(want int) {
		t.Helper()
		if err := s.dropHeld(t.Context()); err != nil {
			t.Fatal(err)
		}
		if got, _, err := e.st.Held(t.Context(), e.tenant, store.HeldQuery{Limit: 10}); err != nil || len(got) != want {
			t.Errorf("%d wait, want %d, %v", len(got), want, err)
		}
	}
	look(2)
	delete(e.dir, going)
	look(2) // from now on
	dir.err = directory.ErrUnavailable
	time.Sleep(350 * time.Millisecond)
	look(2)
	dir.err = nil
	look(2) // an outage is no word of the directory's: anew
	time.Sleep(350 * time.Millisecond)
	look(1)
	// It is somebody else's now, under the same id.
	e.dir[there] = &directory.Board{ID: there, Tenant: "another"}
	look(1)
	time.Sleep(350 * time.Millisecond)
	look(0)
}

// How far behind retention is goes back only when a circle ended.
func TestAge(t *testing.T) {
	e := start(t)
	board := e.board(directory.Retention{})
	for i := range 3 {
		e.fill(e.tenant, board, fmt.Sprint(i), 1)
	}
	s := e.sweeper(1)
	first := s.seen.Load()
	for ended := 0; ended < 2; {
		if r, err := s.Tick(t.Context()); err != nil || r.Busy {
			t.Fatalf("%+v %v", r, err)
		}
		if s.cursor == 0 {
			ended++
		}
		if ended < 2 && s.seen.Load() != first {
			t.Fatal("it moved before the first circle that was begun after the start ended")
		}
	}
	if s.seen.Load() <= first {
		t.Error("two circles, and it did not move")
	}
}
