package api

import (
	"context"

	"github.com/lesomnus/flux/msg/admin"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/msg/webhook"
)

type effective struct {
	Write      directory.Access         `json:"write"`
	React      directory.Access         `json:"react"`
	Moderation directory.ModerationMode `json:"moderation"`
	SlowMode   int                      `json:"slow_mode"`
	Access     directory.RoomAccess     `json:"access"`
}

// roomView is a room with the policy that its overrides make of the board's.
type roomView struct {
	store.RoomInfo
	Effective effective `json:"effective"`
}

func viewRoom(b *directory.Board, g *directory.Guard, r store.RoomInfo) roomView {
	room := store.Room{SlowMode: r.SlowMode}
	if r.Write != nil {
		room.Write = *r.Write
	}
	if r.React != nil {
		room.React = *r.React
	}
	if r.Moderation != nil {
		room.Moderation = *r.Moderation
	}
	access := b.Access
	if r.Access != nil {
		access = *r.Access
	}
	write, react := policy(b, &room)
	return roomView{r, effective{write, react, moderationOf(b, &room), slowOf(g, &room), access}}
}

func (s *Server) adminRooms(ctx context.Context, c *staffCall) (any, error) {
	limit, err := c.limit()
	if err != nil {
		return nil, err
	}
	v := c.URL.Query()
	order := store.RoomsByName
	if o := v.Get("order"); o != "" {
		order = store.RoomOrder(o)
	}
	rooms, next, err := s.Store.Rooms(ctx, c.tenant, c.board.ID, store.RoomsQuery{
		Order: order, Prefix: v.Get("prefix"), Cursor: v.Get("cursor"), Limit: limit,
	})
	if err != nil {
		return nil, err
	}
	g, err := s.guardOf(ctx, c.board)
	views := make([]roomView, len(rooms))
	for i, r := range rooms {
		views[i] = viewRoom(c.board, g, r)
	}
	return page("rooms", views, next, err)
}

func (s *Server) adminRoom(ctx context.Context, c *staffCall) (any, error) {
	k, err := c.room()
	if err != nil {
		return nil, err
	}
	info, err := s.Store.RoomInfo(ctx, k)
	if err != nil {
		return nil, err
	}
	room, err := s.Store.Room(ctx, k)
	if err != nil {
		return nil, err
	}
	if hidesDirect(c.board, &room) {
		room.Pins = nil
	}
	pins, err := s.Store.Pinned(ctx, &room, 0)
	if err != nil {
		return nil, err
	}
	if len(pins) > 0 {
		if err := s.logLooks(ctx, c, k); err != nil {
			return nil, err
		}
	}
	s.link(ctx, c.board, k.Room, pins...)
	g, err := s.guardOf(ctx, c.board)
	if err != nil {
		return nil, err
	}
	return struct {
		roomView
		Pins []*store.Event `json:"pins"`
	}{viewRoom(c.board, g, info), pins}, nil
}

func (s *Server) adminSetRoom(ctx context.Context, c *staffCall) (any, error) {
	k, err := c.room()
	if err != nil {
		return nil, err
	}
	var body struct {
		Write      optional[directory.Access]         `json:"write"`
		React      optional[directory.Access]         `json:"react"`
		Closed     *bool                              `json:"closed"`
		Moderation optional[directory.ModerationMode] `json:"moderation"`
		SlowMode   optional[int]                      `json:"slow_mode"`
		Access     optional[directory.RoomAccess]     `json:"access"`
		History    *string                            `json:"history"`
		Title      *string                            `json:"title"`
	}
	if err := c.decode(&body); err != nil {
		return nil, err
	}
	p := store.RoomPatch{Closed: body.Closed}
	for _, f := range []struct {
		from optional[directory.Access]
		to   **directory.Access
	}{{body.Write, &p.Write}, {body.React, &p.React}} {
		if !f.from.set {
			continue
		}
		if !c.caller.Has(admin.RoleAdmin) {
			return nil, refuse("forbidden", "changing the policy takes the role admin")
		}
		if f.from.v == nil {
			f.from.v = new(directory.Access) // back to the board's
		} else if !f.from.v.Valid() {
			return nil, refuse("invalid", "a policy is anyone, users, writers or null")
		}
		*f.to = f.from.v
	}
	if f := body.Moderation; f.set {
		if !c.caller.Has(admin.RoleAdmin) {
			return nil, refuse("forbidden", "changing the moderation takes the role admin")
		}
		if f.v == nil {
			f.v = new(directory.ModerationMode)
		} else if !f.v.Valid() {
			return nil, refuse("invalid", "moderation is none, hold_anonymous, hold_all, hold_links or null")
		}
		p.Moderation = f.v
	}
	if f := body.SlowMode; f.set { // like closing a room, for whoever is there when it burns
		if f.v == nil {
			f.v = new(int)
			*f.v = -1 // back to the board's
		} else if *f.v < 0 || *f.v > directory.MaxSlowMode {
			return nil, refuse("invalid", "slow_mode is 0 to 21600 seconds, or null")
		}
		p.SlowMode = f.v
	}
	if body.Access.set || body.History != nil {
		if !c.caller.Has(admin.RoleAdmin) {
			return nil, refuse("forbidden", "changing who reads the room takes the role admin")
		}
	}
	if f := body.Access; f.set {
		if f.v == nil {
			f.v = new(directory.RoomAccess)
		} else if !f.v.Valid() {
			return nil, refuse("invalid", "access is open, members or null")
		}
		p.Access = f.v
	}
	if body.History != nil {
		since, err := sinceJoin(*body.History)
		if err != nil {
			return nil, err
		}
		p.SinceJoin = &since
	}
	if p.Title = body.Title; p.Title != nil {
		if err := checkTitle(*p.Title); err != nil {
			return nil, err
		}
	}
	if p == (store.RoomPatch{}) {
		return nil, refuse("invalid", "nothing to change: give write, react, moderation, slow_mode, access, history, title or closed")
	}
	g, err := s.guardOf(ctx, c.board)
	if err != nil {
		return nil, err
	}
	r, err := s.Store.SetRoom(ctx, k, p, c.caller.String())
	if err != nil {
		return nil, err
	}
	view := viewRoom(c.board, g, r)
	s.hub.tellRoom(ctx, k, roomFrame{
		Op: "room", Board: k.Board, Room: k.Room,
		Write: view.Effective.Write, React: view.Effective.React, Closed: r.Closed, Slow: view.Effective.SlowMode,
	})
	if p.Closed != nil && *p.Closed {
		s.notice(ctx, k, webhook.RoomClosed, map[string]any{"room": view})
	}
	return view, nil
}

func (s *Server) adminDeleteRoom(ctx context.Context, c *staffCall) (any, error) {
	k, err := c.room()
	if err != nil {
		return nil, err
	}
	private, direct := s.kindOf(ctx, k)
	if err := s.Store.DeleteRoom(ctx, k, c.caller.String()); err != nil {
		return nil, err
	}
	g, err := s.guardOf(ctx, c.board)
	if err != nil {
		g = &c.board.Guard // it is deleted, and people are to hear of it
	}
	s.hub.tellRoom(ctx, k, roomFrame{
		Op: "room", Board: k.Board, Room: k.Room, Write: c.board.Write, React: c.board.React, Slow: g.SlowMode, Deleted: true,
	})
	s.noticeOf(ctx, k, webhook.RoomDeleted, map[string]any{}, private, direct)
	return nil, nil
}

func (s *Server) adminEvents(ctx context.Context, c *staffCall) (any, error) {
	k, err := c.room()
	if err != nil {
		return nil, err
	}
	q := &request{board: c.board, key: k, staff: true}
	// Not what is remembered of it: that may be from before there was a conversation.
	room, err := s.Store.Room(ctx, k)
	if err != nil {
		return nil, err
	}
	if room.Direct > 0 {
		return s.adminDirectEvents(ctx, c, q)
	}
	if err := s.logLooks(ctx, c, k); err != nil { // of what an import made of one
		return nil, err
	}
	return s.list(c.Request, q)
}

// eventAndReason reads a call about one event.
func (c *staffCall) eventAndReason() (k store.RoomKey, target, reason string, err error) {
	if k, err = c.room(); err != nil {
		return k, "", "", err
	}
	target = c.PathValue("event")
	if !uuidPattern.MatchString(target) {
		return k, "", "", refuse("invalid", "not an event id")
	}
	var body struct {
		Reason string `json:"reason"`
	}
	if c.ContentLength != 0 {
		if err := c.decode(&body); err != nil {
			return k, "", "", err
		}
	}
	return k, target, body.Reason, checkReason(body.Reason)
}

func (s *Server) adminRedact(ctx context.Context, c *staffCall) (any, error) {
	k, target, reason, err := c.eventAndReason()
	if err != nil {
		return nil, err
	}
	e, err := s.Store.RedactByStaff(ctx, k, target, reason, c.caller.String())
	if err != nil {
		return nil, err
	}
	return map[string]any{"event": e}, nil
}

func (s *Server) adminPin(typ string) staffFunc {
	return func(ctx context.Context, c *staffCall) (any, error) {
		k, err := c.room()
		if err != nil {
			return nil, err
		}
		target := c.PathValue("event")
		if !uuidPattern.MatchString(target) {
			return nil, refuse("invalid", "not an event id")
		}
		e, err := s.Store.PinByStaff(ctx, k, typ, target, c.caller.String())
		if err != nil {
			return nil, err
		}
		return map[string]any{"event": e}, nil
	}
}
