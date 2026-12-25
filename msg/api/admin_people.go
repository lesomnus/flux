package api

import (
	"context"
	"strings"
	"time"

	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/msg/webhook"
)

// standingQuery reads what the lists of bans and grants are narrowed down by.
func (c *staffCall) standingQuery(kind string) (store.ListQuery, error) {
	v := c.URL.Query()
	q := store.ListQuery{
		Room: v.Get("room"), Kind: v.Get(kind), Cursor: v.Get("cursor"),
	}
	var err error
	if q.Board, err = c.scope(v.Get("board")); err != nil {
		return q, err
	}
	if v.Get("participant") != "" || v.Get("user") != "" {
		if q.Participant, err = subjectOf(c.tenant, v.Get("participant"), v.Get("user")); err != nil {
			return q, err
		}
	}
	q.Limit, err = c.limit()
	return q, err
}

// person is the participant that the path names, by its id or as `user:<sub>`.
func (c *staffCall) person() (string, error) {
	who := c.PathValue("participant")
	if user, ok := strings.CutPrefix(who, "user:"); ok {
		return subjectOf(c.tenant, "", user)
	}
	return subjectOf(c.tenant, who, "")
}

func (s *Server) adminGrants(ctx context.Context, c *staffCall) (any, error) {
	q, err := c.standingQuery("role")
	if err != nil {
		return nil, err
	}
	rows, next, err := s.Store.Grants(ctx, c.tenant, q)
	return page("grants", rows, next, err)
}

func (s *Server) adminGrant(ctx context.Context, c *staffCall) (any, error) {
	var body struct {
		Participant string `json:"participant"`
		User        string `json:"user"`
		Role        string `json:"role"`
		Board       string `json:"board"`
		Room        string `json:"room"`
	}
	if err := c.decode(&body); err != nil {
		return nil, err
	}
	who, err := subjectOf(c.tenant, body.Participant, body.User)
	if err != nil {
		return nil, err
	}
	if body.Role != session.RoleWriter && body.Role != session.RoleModerator {
		return nil, refuse("invalid", "role is writer or moderator")
	}
	if body.Board, err = c.scope(body.Board); err != nil {
		return nil, err
	}
	if body.Board == "" {
		return nil, refuse("invalid", "a role is granted on a board")
	}
	if err := s.place(ctx, c, body.Board, body.Room); err != nil {
		return nil, err
	}
	g, err := s.Store.PutGrant(ctx, c.tenant, store.Grant{
		Participant: who, Role: body.Role, Board: body.Board, Room: nonEmpty(body.Room), CreatedBy: c.caller.String(),
	})
	if err != nil {
		return nil, err
	}
	s.hub.tellStanding(ctx, signal{Kind: signalStanding, Tenant: c.tenant, Participant: who, Board: body.Board, Room: body.Room})
	return g, nil
}

func (s *Server) adminRevoke(ctx context.Context, c *staffCall) (any, error) {
	return s.undo(ctx, c, s.Store.DeleteGrant)
}

func (s *Server) adminUnban(ctx context.Context, c *staffCall) (any, error) {
	return s.undo(ctx, c, s.Store.DeleteSanction)
}

func (s *Server) undo(ctx context.Context, c *staffCall,
	del func(ctx context.Context, tenant, board string, id int64, actor string) (store.StaffAction, error),
) (any, error) {
	id, err := c.id()
	if err != nil {
		return nil, err
	}
	was, err := del(ctx, c.tenant, c.boardID(), id, c.caller.String())
	if err != nil {
		return nil, err
	}
	kind := signalStanding
	if was.Action == "un"+string(store.Shadow) {
		kind = signalShadow
	}
	s.hub.tellStanding(ctx, signal{Kind: kind, Tenant: c.tenant, Participant: was.Participant, Board: was.Board, Room: was.Room})
	return nil, nil
}

func (s *Server) adminBans(ctx context.Context, c *staffCall) (any, error) {
	q, err := c.standingQuery("kind")
	if err != nil {
		return nil, err
	}
	rows, next, err := s.Store.Sanctions(ctx, c.tenant, q)
	return page("bans", rows, next, err)
}

// banBody is a ban of somebody that is named elsewhere.
type banBody struct {
	Kind      store.SanctionKind `json:"kind"`
	Board     string             `json:"board"`
	Room      string             `json:"room"`
	Reason    string             `json:"reason"`
	ExpiresAt *time.Time         `json:"expires_at"`
}

func (s *Server) adminBan(ctx context.Context, c *staffCall) (any, error) {
	var body struct {
		Participant string `json:"participant"`
		User        string `json:"user"`
		banBody
	}
	if err := c.decode(&body); err != nil {
		return nil, err
	}
	who, err := subjectOf(c.tenant, body.Participant, body.User)
	if err != nil {
		return nil, err
	}
	return s.ban(ctx, c, who, &body.banBody)
}

func (s *Server) ban(ctx context.Context, c *staffCall, who string, body *banBody) (any, error) {
	var err error
	if body.Board, err = c.scope(body.Board); err != nil {
		return nil, err
	}
	switch {
	case body.Kind != store.Ban && body.Kind != store.Mute && body.Kind != store.Shadow:
		return nil, refuse("invalid", "kind is ban, mute or shadow")
	case body.Kind == store.Shadow && body.Room != "":
		return nil, refuse("invalid", "a shadow ban is of a board or of the tenant")
	case body.ExpiresAt != nil && !body.ExpiresAt.After(time.Now()):
		return nil, refuse("invalid", "expires_at is over already")
	}
	if err := checkReason(body.Reason); err != nil {
		return nil, err
	}
	if err := s.place(ctx, c, body.Board, body.Room); err != nil {
		return nil, err
	}
	b, err := s.Store.PutSanction(ctx, c.tenant, store.Sanction{
		Participant: who, Kind: body.Kind, Board: nonEmpty(body.Board), Room: nonEmpty(body.Room),
		Reason: body.Reason, ExpiresAt: body.ExpiresAt, CreatedBy: c.caller.String(),
	})
	if err != nil {
		return nil, err
	}
	sig := signal{Kind: signalStanding, Tenant: c.tenant, Participant: who, Board: body.Board, Room: body.Room}
	switch body.Kind {
	case store.Ban:
		sig.Kind, sig.Until = signalBan, b.ExpiresAt
	case store.Shadow:
		sig.Kind = signalShadow
	}
	s.hub.tellStanding(ctx, sig)
	s.Webhooks.Notify(ctx, c.tenant, body.Board, body.Room, webhook.BanCreated, map[string]any{"ban": b})
	return b, nil
}

func (s *Server) adminParticipants(ctx context.Context, c *staffCall) (any, error) {
	limit, err := c.limit()
	if err != nil {
		return nil, err
	}
	v := c.URL.Query()
	q := store.ParticipantsQuery{
		Name: v.Get("name"), Kind: session.Kind(v.Get("kind")), Cursor: v.Get("cursor"), Limit: limit,
	}
	if q.Kind != "" && q.Kind != session.KindAnon && q.Kind != session.KindUser {
		return nil, refuse("invalid", "kind is anon or user")
	}
	if v.Get("id") != "" || v.Get("user") != "" {
		if q.ID, err = subjectOf(c.tenant, v.Get("id"), v.Get("user")); err != nil {
			return nil, err
		}
	}
	rows, next, err := s.Store.Participants(ctx, c.tenant, q)
	return page("participants", rows, next, err)
}

func (s *Server) adminParticipant(ctx context.Context, c *staffCall) (any, error) {
	id, err := c.person()
	if err != nil {
		return nil, err
	}
	board := c.boardID()
	found, _, err := s.Store.Participants(ctx, c.tenant, store.ParticipantsQuery{ID: id, Limit: 1})
	if err != nil {
		return nil, err
	}
	if board != "" && len(found) > 0 {
		// Whoever is only on other boards is nobody here, and when somebody was seen is kept
		// for the whole tenant.
		here, err := s.Store.OnBoard(ctx, c.tenant, board, id)
		if err != nil {
			return nil, err
		}
		if !here {
			found = nil
		} else {
			found[0].FirstSeen, found[0].LastSeen = nil, nil
		}
	}
	bans, _, err := s.Store.Sanctions(ctx, c.tenant, store.ListQuery{Participant: id, Board: board, Limit: maxLimit})
	if err != nil {
		return nil, err
	}
	grants, _, err := s.Store.Grants(ctx, c.tenant, store.ListQuery{Participant: id, Board: board, Limit: maxLimit})
	if err != nil {
		return nil, err
	}
	if len(found)+len(bans)+len(grants) == 0 {
		return nil, refuse("not_found", "no such participant")
	}
	events, _, err := s.eventsBy(ctx, c, id, "", 20)
	if err != nil {
		return nil, err
	}
	out := map[string]any{"participant": nil, "bans": bans, "grants": grants, "events": events}
	if len(found) > 0 {
		out["participant"] = found[0]
	}
	return out, nil
}

func (s *Server) adminParticipantEvents(ctx context.Context, c *staffCall) (any, error) {
	id, err := c.person()
	if err != nil {
		return nil, err
	}
	limit, err := c.limit()
	if err != nil {
		return nil, err
	}
	rows, next, err := s.eventsBy(ctx, c, id, c.URL.Query().Get("cursor"), limit)
	return page("events", rows, next, err)
}

func (s *Server) eventsBy(ctx context.Context, c *staffCall, id, cursor string, limit int) ([]store.PlacedEvent, string, error) {
	who, err := s.staffReader(ctx, c.tenant)
	if err != nil {
		return nil, "", err
	}
	rows, next, err := s.Store.EventsBy(ctx, c.tenant, c.boardID(), id, who, cursor, limit)
	if err == nil {
		err = logLooksAt(ctx, s, c, rows, func(p store.PlacedEvent) (string, string) { return p.Board, p.Room })
	}
	if err != nil {
		return nil, "", err
	}
	for _, p := range rows {
		p.Event.ShowResults()
		s.linkFiles(p.Board, false, p.Event)
		s.nameSendersOn(ctx, p.Board, p.Event)
	}
	return rows, next, err
}

func (s *Server) adminLog(ctx context.Context, c *staffCall) (any, error) {
	limit, err := c.limit()
	if err != nil {
		return nil, err
	}
	rows, next, err := s.Store.StaffLog(ctx, c.tenant, c.URL.Query().Get("cursor"), limit)
	return page("log", rows, next, err)
}
