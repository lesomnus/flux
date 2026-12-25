package api

import (
	"context"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/lesomnus/flux/msg/store"
)

const (
	// lookEvery is for how long a member of the staff who was logged to look at a
	// conversation is not logged again for it.
	lookEvery = 10 * time.Minute
	maxLooks  = 10_000
	// directNames is what the names of conversations begin with. A room for members that an
	// import made of one has such a name, too.
	directNames = ownNames + "dm-"
)

type look struct {
	by   string
	room store.RoomKey
}

// looks remembers who of the staff was logged to look at which conversation. When there are
// too many it forgets all, so that there is more in the log and never less.
type looks struct {
	mu sync.Mutex
	at map[look]time.Time
}

func (l *looks) recent(v look, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	at, ok := l.at[v]
	return ok && now.Sub(at) < lookEvery
}

func (l *looks) add(vs []look, now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.at == nil || len(l.at)+len(vs) > maxLooks {
		l.at = map[look]time.Time{}
	}
	for _, v := range vs {
		l.at[v] = now
	}
}

// forget is for a tenant whose log is gone.
func (l *looks) forget(tenant string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for v := range l.at {
		if v.room.Tenant == tenant {
			delete(l.at, v)
		}
	}
}

// logLooks writes down that staff look at those of the rooms that are conversations. Whatever
// shows staff what is said in one calls it before it answers, and does not answer when it fails.
func (s *Server) logLooks(ctx context.Context, c *staffCall, rooms ...store.RoomKey) error {
	var (
		now     = time.Now()
		fresh   []look
		actions []store.StaffAction
	)
	for _, k := range rooms {
		v := look{c.caller.String(), k}
		if !strings.HasPrefix(k.Room, directNames) || slices.Contains(fresh, v) || s.hub.looks.recent(v, now) {
			continue
		}
		fresh = append(fresh, v)
		actions = append(actions, store.StaffAction{Actor: v.by, Action: "read_direct", Board: k.Board, Room: k.Room})
	}
	if len(fresh) == 0 {
		return nil
	}
	if err := s.Store.LogStaff(ctx, c.tenant, actions...); err != nil {
		return err
	}
	// Only now: one that failed has to be tried again.
	s.hub.looks.add(fresh, now)
	return nil
}

// logLooksAt is [Server.logLooks] for a list of what is in different rooms.
func logLooksAt[T any](ctx context.Context, s *Server, c *staffCall, rows []T, place func(T) (board, room string)) error {
	rooms := make([]store.RoomKey, len(rows))
	for i, v := range rows {
		rooms[i].Tenant = c.tenant
		rooms[i].Board, rooms[i].Room = place(v)
	}
	return s.logLooks(ctx, c, rooms...)
}
