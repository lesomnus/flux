package api

import (
	"context"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/moderation"
	"github.com/lesomnus/flux/msg/store"
)

// maxDecided is how many messages one call decides on.
const maxDecided = 100

// matterQuery reads what the lists of held and of reported messages are narrowed
// down by.
func (c *staffCall) matterQuery() (store.HeldQuery, error) {
	v := c.URL.Query()
	q := store.HeldQuery{Room: v.Get("room"), Cursor: v.Get("cursor")}
	var err error
	if q.Board, err = c.scope(v.Get("board")); err != nil {
		return q, err
	}
	if q.Room != "" && q.Board == "" {
		return q, refuse("invalid", "a room needs its board")
	}
	if v.Get("participant") != "" || v.Get("user") != "" {
		if q.Participant, err = subjectOf(c.tenant, v.Get("participant"), v.Get("user")); err != nil {
			return q, err
		}
	}
	q.Limit, err = c.limit()
	return q, err
}

func (s *Server) adminHeld(ctx context.Context, c *staffCall) (any, error) {
	q, err := c.matterQuery()
	if err != nil {
		return nil, err
	}
	switch q.Cause = c.URL.Query().Get("cause"); q.Cause {
	case "", causePolicy, causeLinks, causeFilter, causeNewcomer, causeFlood, causeHook, store.CauseShadow:
	default:
		return nil, refuse("invalid", "no message is held for this cause")
	}
	if q.Reader, err = s.staffReader(ctx, c.tenant); err != nil {
		return nil, err
	}
	rows, next, err := s.Store.Held(ctx, c.tenant, q)
	if err == nil {
		err = logLooksAt(ctx, s, c, rows, func(h store.HeldItem) (string, string) { return h.Board, h.Room })
	}
	if err != nil {
		return nil, err
	}
	for _, h := range rows {
		s.linkFiles(h.Board, false, h.Event)
		s.nameSendersOn(ctx, h.Board, h.Event)
	}
	return page("held", rows, next, err)
}

// decided is what became of one of the messages of a call.
type decided struct {
	ID    int64        `json:"id"`
	Event *store.Event `json:"event,omitempty"`
	Error *apiError    `json:"error,omitempty"`
}

// decide does the same to each message that the body names. One that fails does not
// keep the others from it.
func (s *Server) decide(ctx context.Context, c *staffCall, do func(h store.HeldItem, reason string) (*store.Event, error)) (any, error) {
	var body struct {
		IDs    []int64 `json:"ids"`
		Reason string  `json:"reason"`
	}
	if err := c.decode(&body); err != nil {
		return nil, err
	}
	if len(body.IDs) == 0 {
		return nil, refuse("invalid", "ids is empty")
	}
	if len(body.IDs) > maxDecided {
		return nil, refuse("too_large", "100 ids at most")
	}
	if err := checkReason(body.Reason); err != nil {
		return nil, err
	}
	who, err := s.staffReader(ctx, c.tenant)
	if err != nil {
		return nil, err
	}
	out := make([]decided, len(body.IDs))
	for i, id := range body.IDs {
		h, err := s.Store.HeldItem(ctx, c.tenant, c.boardID(), id, who)
		out[i].ID = id
		if err == nil {
			out[i].Event, err = do(h, body.Reason)
		}
		if err != nil {
			out[i].Error = s.explain(err)
		}
	}
	return map[string]any{"results": out}, nil
}

func (s *Server) adminApprove(ctx context.Context, c *staffCall) (any, error) {
	return s.decide(ctx, c, func(h store.HeldItem, _ string) (*store.Event, error) {
		k := store.RoomKey{Tenant: c.tenant, Board: h.Board, Room: h.Room}
		room, err := s.Store.RoomPolicy(ctx, k)
		if err != nil {
			return nil, err
		}
		if room.Closed {
			return nil, refuse("forbidden", "the room is closed")
		}
		e, err := s.Store.Approve(ctx, c.tenant, h, c.caller.String())
		if err != nil {
			return nil, err
		}
		s.metrics.decided.Inc("approved")
		s.linkFiles(k.Board, s.isPublic(ctx, k), e)
		s.nameSendersOn(ctx, k.Board, e)
		s.notify(ctx, k, e)
		return e, nil
	})
}

func (s *Server) adminReject(ctx context.Context, c *staffCall) (any, error) {
	return s.decide(ctx, c, func(h store.HeldItem, reason string) (*store.Event, error) {
		if err := s.Store.Reject(ctx, c.tenant, h, reason, c.caller.String()); err != nil {
			return nil, err
		}
		s.metrics.decided.Inc("rejected")
		return nil, nil
	})
}

func (s *Server) adminReports(ctx context.Context, c *staffCall) (any, error) {
	q, err := c.matterQuery()
	if err != nil {
		return nil, err
	}
	if q.Participant != "" {
		return nil, refuse("invalid", "reports are not listed by participant")
	}
	rows, next, err := s.Store.Reports(ctx, c.tenant, q)
	if err == nil {
		err = logLooksAt(ctx, s, c, rows, func(v store.ReportedEvent) (string, string) { return v.Board, v.Room })
	}
	if err != nil {
		return nil, err
	}
	for _, v := range rows {
		s.linkFiles(v.Board, false, v.Event)
		s.nameSendersOn(ctx, v.Board, v.Event)
	}
	return page("reports", rows, next, err)
}

func (s *Server) adminDismiss(ctx context.Context, c *staffCall) (any, error) {
	k, target, reason, err := c.eventAndReason()
	if err != nil {
		return nil, err
	}
	e, err := s.Store.Dismiss(ctx, k, target, reason, c.caller.String())
	if err != nil {
		return nil, err
	}
	if e != nil {
		s.metrics.decided.Inc("restored")
	}
	return map[string]any{"event": e}, nil
}

func (s *Server) adminFilters(ctx context.Context, c *staffCall) (any, error) {
	rows, err := s.Store.Filters(ctx, c.tenant, c.board.ID)
	return page("filters", rows, "", err)
}

func (s *Server) adminAddFilters(ctx context.Context, c *staffCall) (any, error) {
	var body struct {
		Patterns []string          `json:"patterns"`
		Action   moderation.Action `json:"action"`
	}
	// 500 patterns of 100 characters are more than other bodies of this API.
	if err := decode(c.w, c.Request, maxEventRequest, &body); err != nil {
		return nil, err
	}
	if !body.Action.Valid() {
		return nil, refuse("invalid", "action is reject, hold or mask")
	}
	if len(body.Patterns) == 0 {
		return nil, refuse("invalid", "patterns is empty")
	}
	if len(body.Patterns) > moderation.MaxPatterns {
		return nil, refuse("too_large", "a board has 500 patterns at most")
	}
	seen := map[string]bool{}
	var patterns []string
	for _, p := range body.Patterns {
		if err := moderation.CheckPattern(p); err != nil {
			return nil, refuse("invalid", err.Error())
		}
		if !seen[p] {
			seen[p] = true
			patterns = append(patterns, p)
		}
	}
	rows, err := s.Store.PutFilters(ctx, c.tenant, c.board.ID, patterns, body.Action, c.caller.String())
	if err != nil {
		return nil, err
	}
	s.tellFilters(ctx, c.board)
	return map[string]any{"filters": rows}, nil
}

func (s *Server) adminDeleteFilter(ctx context.Context, c *staffCall) (any, error) {
	id, err := c.id()
	if err != nil {
		return nil, err
	}
	if err := s.Store.DeleteFilter(ctx, c.tenant, c.board.ID, id, c.caller.String()); err != nil {
		return nil, err
	}
	s.tellFilters(ctx, c.board)
	return nil, nil
}

func (s *Server) tellFilters(ctx context.Context, b *directory.Board) {
	s.hub.tellControl(ctx, signal{Kind: signalFilters, Tenant: b.Tenant, Board: b.ID}, nil)
}
