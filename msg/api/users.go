package api

import (
	"context"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

// nameUsers gives senders the site's own ids of them, on a board that shows these. It is
// the same for whoever reads. It comes after [store.Event.ConcealVote], which makes the
// sender of a secret vote nobody.
//
// When they cannot be read they are left out, since nothing else depends on them.
func (s *Server) nameUsers(ctx context.Context, b *directory.Board, senders ...*store.Sender) {
	if !b.UserIDs {
		return
	}
	var (
		ids  []string
		seen = map[string]bool{}
	)
	of := func(p *store.Sender) bool {
		return p.Kind == session.KindUser && p.User == "" && p.ID != store.ErasedSender
	}
	for _, p := range senders {
		if of(p) && !seen[p.ID] {
			seen[p.ID] = true
			ids = append(ids, p.ID)
		}
	}
	if len(ids) == 0 {
		return
	}
	users, err := s.Store.Users(ctx, b.Tenant, ids)
	if err != nil {
		s.Log.Warn("ids of users not read", "board", b.ID, "error", err)
	}
	for _, p := range senders {
		if of(p) {
			p.User = users[p.ID]
		}
	}
}

// nameSenders is [Server.nameUsers] of events.
func (s *Server) nameSenders(ctx context.Context, b *directory.Board, es ...*store.Event) {
	if !b.UserIDs {
		return
	}
	senders := make([]*store.Sender, 0, len(es))
	for _, e := range es {
		if e != nil {
			senders = append(senders, &e.Sender)
		}
	}
	s.nameUsers(ctx, b, senders...)
}

// nameSendersOn is [Server.nameSenders] for when only the name of the board is known.
func (s *Server) nameSendersOn(ctx context.Context, board string, es ...*store.Event) {
	if b, err := s.Directory.Board(ctx, board); err == nil {
		s.nameSenders(ctx, b, es...)
	}
}

// shown makes events what readers of a room get, for what is told of outside of a request.
// An export has the ids of users in lines of their own.
func (s *Server) shown(ctx context.Context) func(store.RoomKey, *store.Event) {
	link := s.roomLinks(ctx)
	return func(k store.RoomKey, e *store.Event) {
		link(k, e)
		s.nameSendersOn(ctx, k.Board, e)
	}
}

// nameMembers is [Server.nameUsers] of the members of a room.
func nameMembers(b *directory.Board, ms []store.Member) []store.Member {
	if b.UserIDs {
		for i := range ms {
			ms[i].User = ms[i].Subject
		}
	}
	return ms
}

// asSelf is a participant as it is told of itself.
func asSelf(b *directory.Board, p *session.Participant) *session.Participant {
	if p == nil || !b.UserIDs || p.Kind != session.KindUser {
		return p
	}
	self := *p
	self.User = p.Subject
	return &self
}
