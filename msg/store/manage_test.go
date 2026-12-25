package store

import (
	"errors"
	"sync"
	"testing"

	"github.com/lesomnus/flux/msg/directory"
)

// A sweep and a deletion take the room before its events, so they wait for each
// other and nothing worse.
func TestDeleteRoomWhileSwept(t *testing.T) {
	s := open(t)
	limits := directory.Retention{MaxEvents: 1}
	for range 20 {
		tt := tester{t, s, key(t)}
		p := who("a")
		m := tt.must(p, msg("x"))
		tt.must(p, react(m.ID, "+"))
		for range 10 {
			tt.must(p, msg("y"))
		}
		var wg sync.WaitGroup
		for range 2 {
			wg.Go(func() {
				for range 4 {
					if _, err := s.SweepRoom(t.Context(), tt.k, limits, 3); err != nil {
						t.Error("sweep:", err)
					}
				}
			})
		}
		wg.Go(func() {
			if err := s.DeleteRoom(t.Context(), tt.k, "staff/x"); err != nil {
				t.Error("delete:", err)
			}
		})
		wg.Wait()
		if _, err := s.RoomInfo(t.Context(), tt.k); !errors.Is(err, errNoRoom) {
			t.Fatal(err)
		}
		if e := tt.must(p, msg("again")); e.Seq != 1 {
			t.Error(e.Seq)
		}
	}
}

func TestSweepIsNoActivity(t *testing.T) {
	s := open(t)
	tt := tester{t, s, key(t)}
	for range 3 {
		tt.must(who("a"), msg("x"))
	}
	before, err := s.RoomInfo(t.Context(), tt.k)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := s.SweepRoom(t.Context(), tt.k, directory.Retention{MaxEvents: 1}, 100); err != nil || got.Events != 2 {
		t.Fatal(got, err)
	}
	after, err := s.RoomInfo(t.Context(), tt.k)
	if err != nil || after.Events != 1 || after.Bytes != 1 || !after.LastActivity.Equal(*before.LastActivity) {
		t.Errorf("%+v then %+v, %v", before, after, err)
	}
}
