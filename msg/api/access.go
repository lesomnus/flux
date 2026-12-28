package api

import (
	"context"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/store"
)

const (
	// ownNames is what the names begin with that flux gives to rooms. Nobody gets to know
	// whether there is one that they are not in, and none comes to be by writing to it.
	ownNames = "~"
	// recheckEvery is how often it is looked at whether sockets are where they may be, for
	// changes that this process was not told of.
	recheckEvery = time.Minute
)

var errNotMember = refuse("not_member", "the room is for its members")

// isPrivate reports whether a room, which may not exist, is for members alone.
func isPrivate(b *directory.Board, k store.RoomKey, r *store.Room) bool {
	if r.Access == "" && b.Access == directory.RoomMembers || r.Access == directory.RoomMembers {
		return true
	}
	return !r.Exists() && strings.HasPrefix(k.Room, ownNames)
}

// enter is what says who gets to a room: every call on one goes through it, and it notes in
// the request what the caller is there. For a room that is open it costs a look at what is
// remembered of the room. Lists over many rooms go by [store.Reader] instead, which says
// the same in SQL.
func (s *Server) enter(ctx context.Context, q *request) error {
	room, err := s.Store.RoomPolicy(ctx, q.key)
	if err != nil {
		return err
	}
	q.open = !isPrivate(q.board, q.key, &room)
	if q.staff || q.open {
		return nil
	}
	if q.sess == nil {
		return refuse("unauthenticated", "a session is needed")
	}
	p := q.participant()
	if p == nil {
		return s.notMember()
	}
	var m store.Membership
	if room.Exists() {
		if m, err = s.Store.Membership(ctx, q.key.Tenant, &room, p.ID); err != nil {
			return err
		}
	}
	if letIn(q.sess.Rooms, q.key, &room) {
		m.Floor = 0
		if !m.In() {
			m.Role = store.RoleMember
		}
	}
	if !m.In() {
		return s.notMember()
	}
	q.member = m
	return nil
}

func (s *Server) notMember() error {
	s.metrics.outsiders.Inc()
	return errNotMember
}

// letIn is whether the site's token names the room. It cannot for a conversation, nor for
// a name of flux's own that no room has.
func letIn(rooms []string, k store.RoomKey, r *store.Room) bool {
	return r.Direct == 0 && (r.Exists() || !strings.HasPrefix(k.Room, ownNames)) && slices.Contains(rooms, k.Room)
}

// isPublic is whether anybody may read the room, as far as is known.
func (s *Server) isPublic(ctx context.Context, k store.RoomKey) bool {
	b, err := s.Directory.Board(ctx, k.Board)
	if err != nil || !b.PublicRead {
		return false
	}
	r, err := s.Store.RoomPolicy(ctx, k)
	return err == nil && !isPrivate(b, k, &r)
}

// notice tells the webhooks of a tenant what happened in a room, and when it is private
// that it is.
func (s *Server) notice(ctx context.Context, k store.RoomKey, kind string, payload map[string]any) {
	private, direct := s.kindOf(ctx, k)
	s.noticeOf(ctx, k, kind, payload, private, direct)
}

func (s *Server) noticeOf(ctx context.Context, k store.RoomKey, kind string, payload map[string]any, private, direct bool) {
	if private {
		payload["private"] = true
	}
	if direct {
		payload["direct"] = true
	}
	s.Webhooks.Notify(ctx, k.Tenant, k.Board, k.Room, kind, payload)
}

// kindOf takes a room for a private one when it cannot tell.
func (s *Server) kindOf(ctx context.Context, k store.RoomKey) (private, direct bool) {
	b, err := s.Directory.Board(ctx, k.Board)
	if err != nil {
		return true, false
	}
	r, err := s.Store.RoomPolicy(ctx, k)
	if err != nil {
		return true, false
	}
	return isPrivate(b, k, &r), r.Direct > 0
}

// insiders are those of the participants that a frame about something in the room may go to.
// Those that only a token let in are not among them, since it is not here.
func (s *Server) insiders(ctx context.Context, k store.RoomKey, ids []string) ([]string, error) {
	b, err := s.Directory.Board(ctx, k.Board)
	if err != nil {
		return nil, err
	}
	r, err := s.Store.RoomPolicy(ctx, k)
	if err != nil || !isPrivate(b, k, &r) {
		return ids, err
	}
	in, err := s.Store.MembersAmong(ctx, k.Tenant, r.ID, ids)
	return slices.DeleteFunc(slices.Clone(ids), func(id string) bool { return !in[id] }), err
}

// unsubFrame ends a subscription that nobody asked to end.
type unsubFrame struct {
	Op    string `json:"op"`
	Board string `json:"board"`
	Room  string `json:"room"`
	Code  string `json:"code"`
}

// has reports whether the socket still hears of the room.
func (r *room) has(c *conn) bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	_, ok := r.conns[c]
	return ok
}

// recheck ends the subscriptions of those who are not to hear of the room any more, among
// all sockets or those of some participants. When it cannot tell, the next time does.
func (h *hub) recheck(r *room, only []string) {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	b, err := h.boards.Board(ctx, r.key.Board)
	var room store.Room
	if err == nil {
		room, err = h.store.RoomPolicy(ctx, r.key)
	}
	if err != nil {
		h.log.Warn("subscriptions not checked", "error", err)
		return
	}
	h.follow(r, b)
	if !isPrivate(b, r.key, &room) {
		return
	}
	who, ids := map[*conn]string{}, map[string]bool{}
	r.mu.RLock()
	for c := range r.conns {
		s := c.sess.Load()
		id := c.participantID()
		if len(only) > 0 && !slices.Contains(only, id) || s != nil && id != "" && letIn(s.Rooms, r.key, &room) {
			continue
		}
		who[c] = id
		ids[id] = true
	}
	r.mu.RUnlock()
	if len(who) == 0 {
		return
	}
	in, err := h.store.MembersAmong(ctx, r.key.Tenant, room.ID, slices.Collect(maps.Keys(ids)))
	if err != nil {
		h.log.Warn("subscriptions not checked", "error", err)
		return
	}
	for c, id := range who {
		if !in[id] {
			h.leave(c, r)
			h.metrics.evicted.Inc()
			c.enqueue(encode(unsubFrame{Op: "unsub", Board: r.key.Board, Room: r.key.Room, Code: "not_member"}))
		}
	}
}

func (h *hub) keepOutsidersOut() {
	t := time.NewTicker(recheckEvery)
	defer t.Stop()
	for {
		select {
		case <-h.stop:
			return
		case <-t.C:
		}
		h.mu.Lock()
		rooms := slices.Collect(maps.Values(h.rooms))
		h.mu.Unlock()
		for _, r := range rooms {
			h.recheck(r, nil)
		}
	}
}

// onMembers is about participants whose membership changed, in a room or, without one,
// wherever they are.
func (h *hub) onMembers(sig signal) {
	h.store.ForgetMembers(sig.To)
	if sig.Room == "" {
		return
	}
	h.mu.Lock()
	r := h.rooms[subject(store.RoomKey{Tenant: sig.Tenant, Board: sig.Board, Room: sig.Room})]
	h.mu.Unlock()
	if r != nil {
		go h.recheck(r, sig.To) // the bus does not wait for the database
	}
}
