package api

import (
	"context"

	"github.com/lesomnus/flux/msg/admin"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/store"
)

// roomView is a room with the policy that its overrides make of the board's.
type roomView struct {
	store.RoomInfo
	Effective map[string]directory.Access `json:"effective"`
}

func viewRoom(b *directory.Board, r store.RoomInfo) roomView {
	var room store.Room
	if r.Write != nil {
		room.Write = *r.Write
	}
	if r.React != nil {
		room.React = *r.React
	}
	write, react := policy(b, &room)
	return roomView{r, map[string]directory.Access{"write": write, "react": react}}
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
	views := make([]roomView, len(rooms))
	for i, r := range rooms {
		views[i] = viewRoom(c.board, r)
	}
	return page("rooms", views, next, err)
}

func (s *Server) adminRoom(ctx context.Context, c *staffCall) (any, error) {
	k, err := c.room()
	if err != nil {
		return nil, err
	}
	r, err := s.Store.RoomInfo(ctx, k)
	return viewRoom(c.board, r), err
}

func (s *Server) adminSetRoom(ctx context.Context, c *staffCall) (any, error) {
	k, err := c.room()
	if err != nil {
		return nil, err
	}
	var body struct {
		Write  optional[directory.Access] `json:"write"`
		React  optional[directory.Access] `json:"react"`
		Closed *bool                      `json:"closed"`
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
	if p == (store.RoomPatch{}) {
		return nil, refuse("invalid", "nothing to change: give write, react or closed")
	}
	r, err := s.Store.SetRoom(ctx, k, p, c.caller.String())
	if err != nil {
		return nil, err
	}
	view := viewRoom(c.board, r)
	s.hub.tellRoom(ctx, k, roomFrame{
		Op: "room", Board: k.Board, Room: k.Room,
		Write: view.Effective["write"], React: view.Effective["react"], Closed: r.Closed,
	})
	return view, nil
}

func (s *Server) adminDeleteRoom(ctx context.Context, c *staffCall) (any, error) {
	k, err := c.room()
	if err != nil {
		return nil, err
	}
	if err := s.Store.DeleteRoom(ctx, k, c.caller.String()); err != nil {
		return nil, err
	}
	s.hub.tellRoom(ctx, k, roomFrame{
		Op: "room", Board: k.Board, Room: k.Room, Write: c.board.Write, React: c.board.React, Deleted: true,
	})
	return nil, nil
}

func (s *Server) adminEvents(_ context.Context, c *staffCall) (any, error) {
	k, err := c.room()
	if err != nil {
		return nil, err
	}
	return s.list(c.Request, &request{board: c.board, key: k})
}

func (s *Server) adminRedact(ctx context.Context, c *staffCall) (any, error) {
	k, err := c.room()
	if err != nil {
		return nil, err
	}
	target := c.PathValue("event")
	if !uuidPattern.MatchString(target) {
		return nil, refuse("invalid", "not an event id")
	}
	var body struct {
		Reason string `json:"reason"`
	}
	if c.ContentLength != 0 {
		if err := c.decode(&body); err != nil {
			return nil, err
		}
	}
	if err := checkReason(body.Reason); err != nil {
		return nil, err
	}
	e, err := s.Store.RedactByStaff(ctx, k, target, body.Reason, c.caller.String())
	if err != nil {
		return nil, err
	}
	if err := s.hub.publishEvent(ctx, k, e); err != nil {
		s.Log.Warn("event not published", "error", err)
	}
	return map[string]any{"event": e}, nil
}
