package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/lesomnus/flux/msg/bus"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

// controlSubject is what every process listens to for as long as it runs: what
// staff changed, which is not about the sockets of one room. A room's subject has
// more parts, so it is never this one.
const controlSubject = "flux.control"

// Kinds of signals on [controlSubject].
const (
	// signalStanding says that a participant's bans, mutes or grants changed, in the
	// room, on the board or, with neither, in the whole tenant.
	signalStanding = "standing"
	// signalBan is a standing that changed for the worse: sockets are closed too.
	signalBan = "ban"
	// signalShadow is a standing that nobody but staff is to notice.
	signalShadow = "shadow"
	// signalRoom says that a room was changed or deleted. Its frame is for the
	// sockets subscribed to the room.
	signalRoom = "room"
	// signalMembers says that who is in a room changed, for the participants it is to, or
	// when there is no room that they block or are blocked.
	signalMembers = "members"
	// signalFilters, signalWebhooks and signalGuard say that a board's blocklist, a tenant's
	// webhooks or the guard of a board changed.
	signalFilters  = "filters"
	signalWebhooks = "webhooks"
	signalGuard    = "guard"
	// signalErased says that a participant was erased or, without one, that everything of
	// a tenant was.
	signalErased = "erased"
)

// roomFrame tells sockets what became of a room.
type roomFrame struct {
	Op      string           `json:"op"`
	Board   string           `json:"board"`
	Room    string           `json:"room"`
	Write   directory.Access `json:"write"`
	React   directory.Access `json:"react"`
	Closed  bool             `json:"closed"`
	Slow    int              `json:"slow_mode"`
	Deleted bool             `json:"deleted"`
}

// standingFrame tells a participant that what it may do changed, and not what.
type standingFrame struct {
	Op    string  `json:"op"`
	Board string  `json:"board"`
	Room  *string `json:"room"` // null is every room of the board
}

// refused is a ban or a mute in the words of `GET R`.
type refused struct {
	Code  string     `json:"code"`
	Until *time.Time `json:"until"`
}

// refusedIn is nil for who is neither banned nor muted in the room. That the
// board is restricted is not said here: a client of before it would not know the word.
func (s *Server) refusedIn(ctx context.Context, q *request) (*refused, error) {
	p := q.participant()
	if p == nil {
		return nil, nil
	}
	st, err := s.Store.Standing(ctx, q.key.Tenant, p.ID)
	if err != nil {
		return nil, err
	}
	var e *apiError
	if errors.As(refuseSanction(st.Sanction(q.key.Board, q.key.Room)), &e) {
		return &refused{e.Code, e.Until}, nil
	}
	return nil, nil
}

// refuseSanction is nil when nothing is in force.
func refuseSanction(v *store.Sanction) error {
	if v == nil {
		return nil
	}
	e := &apiError{Code: "muted", Message: "you are muted here", Until: v.ExpiresAt}
	if v.Kind == store.Ban {
		e.Code, e.Message = "banned", "you are banned here"
	}
	return e
}

// admit refuses a participant who is banned or muted in the room, and adds the
// roles that staff granted there to those of the session.
func (s *Server) admit(ctx context.Context, q *request) (*request, error) {
	p := q.participant()
	if p == nil {
		return q, nil
	}
	st, err := s.Store.Standing(ctx, q.key.Tenant, p.ID)
	if err != nil {
		return nil, err
	}
	if err := refuseSanction(st.Sanction(q.key.Board, q.key.Room)); err != nil {
		return nil, err
	}
	granted, shadowed := st.Roles(q.key.Board, q.key.Room), st.Shadowed(q.key.Board)
	if len(granted) == 0 && !shadowed {
		return q, nil
	}
	out := *q
	out.shadowed = shadowed
	if len(granted) > 0 {
		out.sess = withRoles(q.sess, granted)
	}
	return &out, nil
}

// withRoles returns a copy, since sessions are shared.
func withRoles(sess *session.Session, roles []string) *session.Session {
	s, p := *sess, *sess.Participant
	p.Roles = slices.Clone(p.Roles)
	for _, r := range roles {
		if !p.HasRole(r) {
			p.Roles = append(p.Roles, r)
		}
	}
	s.Participant = &p
	return &s
}

// refuseBanned refuses a session whose participant is banned from the board, or
// from the room when it is not empty. A mute does not matter.
func (s *Server) refuseBanned(ctx context.Context, sess *session.Session, room string) error {
	if sess.Participant == nil {
		return nil
	}
	st, err := s.Store.Standing(ctx, sess.Tenant, sess.Participant.ID)
	if err != nil {
		return err
	}
	if v := st.Sanction(sess.Board, room); v != nil && v.Kind == store.Ban {
		return refuseSanction(v)
	}
	return nil
}

// withGrants shows the roles granted on the whole board in what a new session is
// answered with. They are not in its token, so that taking them back needs no
// renewal.
func (s *Server) withGrants(ctx context.Context, b *directory.Board, sess *session.Session) (*session.Session, error) {
	if sess.Participant == nil {
		return sess, nil
	}
	st, err := s.Store.Standing(ctx, sess.Tenant, sess.Participant.ID)
	if err != nil {
		return nil, err
	}
	if roles := st.Roles(sess.Board, ""); len(roles) > 0 {
		sess = withRoles(sess, roles)
		sess.CanWrite = sess.Allowed(b.Write)
	}
	return sess, nil
}

// rights is what the caller may do in the room now.
func (s *Server) rights(ctx context.Context, q *request, room *store.Room) (write, react bool, err error) {
	if q.participant() == nil || room.Closed || q.member.Blocked || q.board.Restricted != "" {
		return false, false, nil
	}
	in, err := s.admit(ctx, q)
	if refusal := (*apiError)(nil); errors.As(err, &refusal) {
		return false, false, nil
	}
	if err != nil {
		return false, false, err
	}
	w, r := policy(q.board, room)
	return in.sess.Allowed(w), in.sess.Allowed(r), nil
}

// mayPin is about somebody who may write in the room, or not.
func (s *Server) mayPin(ctx context.Context, q *request, mayWrite bool) (bool, error) {
	if !mayWrite {
		return false, nil
	}
	in, err := s.admit(ctx, q)
	if err != nil {
		if refusal := (*apiError)(nil); errors.As(err, &refusal) {
			err = nil // banned a moment ago
		}
		return false, err
	}
	return in.sess.Allowed(q.board.Pin), nil
}

// listen subscribes to what staff change. When the bus cannot, it is tried again
// with every presence exchange.
func (h *hub) listen() {
	h.controlMu.Lock()
	defer h.controlMu.Unlock()
	if h.control == nil {
		sub, err := h.bus.Subscribe(controlSubject, func(p []byte) { h.onControl(p, false) })
		if err != nil {
			h.log.Warn("not listening to what staff change", "error", err)
			return
		}
		h.control = sub
	}
	if h.toPeople == nil {
		sub, err := h.bus.Subscribe(peopleSubject, h.people.deliver)
		if err != nil {
			h.log.Warn("not listening to what is for participants", "error", err)
			return
		}
		h.toPeople = sub
	}
}

func (h *hub) unlisten() {
	h.controlMu.Lock()
	defer h.controlMu.Unlock()
	for _, sub := range []*bus.Subscription{&h.control, &h.toPeople} {
		if *sub != nil {
			_ = (*sub).Unsubscribe()
			*sub = nil
		}
	}
}

// onControl is called by the bus, and by the process that made the change, which has
// done it by the time it hears itself.
func (h *hub) onControl(payload []byte, own bool) {
	head, frame, _ := bytes.Cut(payload, []byte("\n"))
	var sig signal
	if json.Unmarshal(head, &sig) != nil || sig.Node == h.node && !own {
		return
	}
	switch sig.Kind {
	case signalStanding, signalBan:
		h.store.ForgetStanding(sig.Tenant, sig.Participant)
		h.onStanding(sig)
	case signalShadow:
		h.store.ForgetStanding(sig.Tenant, sig.Participant)
		go h.reshadow(sig.Tenant, sig.Participant) // the bus does not wait for the database
	case signalGuard:
		h.store.ForgetGuard(sig.Tenant, sig.Board)
	case signalMembers:
		h.onMembers(sig)
	case signalFilters:
		h.store.ForgetBlocklist(sig.Tenant, sig.Board)
	case signalErased:
		if sig.Participant == "" {
			h.store.ForgetTenant(sig.Tenant)
			h.looks.forget(sig.Tenant)
		} else {
			h.store.ForgetParticipant(sig.Tenant, sig.Participant)
		}
	case signalWebhooks:
		h.store.ForgetWebhooks(sig.Tenant)
	case signalRoom:
		k := store.RoomKey{Tenant: sig.Tenant, Board: sig.Board, Room: sig.Room}
		h.store.ForgetRoom(k)
		h.mu.Lock()
		r := h.rooms[subject(k)]
		h.mu.Unlock()
		if r == nil {
			return
		}
		r.mu.RLock()
		for c := range r.conns {
			c.enqueue(frame)
		}
		r.mu.RUnlock()
		go h.recheck(r, nil) // it may be for members alone now
	}
}

// onStanding closes the sockets of a participant that a ban is about, and tells the
// others within the scope of the change. It looks at every socket of the process:
// changes are rare, and an index would be kept for all.
func (h *hub) onStanding(sig signal) {
	h.mu.Lock()
	defer h.mu.Unlock()
	var in map[*conn]*sock // subscribed to the room
	if r := h.rooms[subject(store.RoomKey{Tenant: sig.Tenant, Board: sig.Board, Room: sig.Room})]; sig.Room != "" && r != nil {
		r.mu.RLock()
		defer r.mu.RUnlock()
		in = r.conns
	}
	for c := range h.conns {
		s := c.sess.Load()
		if s == nil || s.Participant == nil || s.Participant.ID != sig.Participant ||
			s.Tenant != sig.Tenant || sig.Board != "" && s.Board != sig.Board {
			continue
		}
		if _, subscribed := in[c]; sig.Kind == signalBan && (sig.Room == "" || subscribed) {
			c.banned(nonEmpty(sig.Room), sig.Until)
			continue
		}
		c.enqueue(encode(standingFrame{Op: "standing", Board: s.Board, Room: nonEmpty(sig.Room)}))
	}
}

// tellControl does it here first, whatever becomes of the bus, and then tells the
// other processes.
func (h *hub) tellControl(ctx context.Context, sig signal, frame []byte) {
	sig.Node = h.node
	head, err := json.Marshal(sig)
	if err != nil {
		panic(err) // it is made of strings
	}
	payload := bytes.Join([][]byte{head, frame}, []byte("\n"))
	h.onControl(payload, true)

	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	h.metrics.published.Inc(sig.Kind)
	if err := h.bus.Publish(ctx, controlSubject, payload); err != nil {
		h.metrics.failed.Inc()
		h.log.Warn("other processes were not told", "kind", sig.Kind, "error", err)
	}
}

func (h *hub) tellStanding(ctx context.Context, sig signal) { h.tellControl(ctx, sig, nil) }

func (h *hub) tellRoom(ctx context.Context, k store.RoomKey, f roomFrame) {
	h.tellControl(ctx, signal{Kind: signalRoom, Tenant: k.Tenant, Board: k.Board, Room: k.Room}, encode(f))
}

func (h *hub) stats() (conns, subs, rooms int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, r := range h.rooms {
		r.mu.RLock()
		subs += len(r.conns)
		r.mu.RUnlock()
	}
	return len(h.conns), subs, len(h.rooms)
}
