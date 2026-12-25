package api

import (
	"context"
	"slices"
	"time"

	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/msg/webhook"
)

// signalOwn has an event for the sockets of its sender that are subscribed to the room.
// Processes that do not know it drop it, where they would give an event to everybody.
const signalOwn = "own"

// shadow keeps what somebody sends who is shadow banned, and tells nobody else.
func (s *Server) shadow(ctx context.Context, q *request, from *session.Participant, d store.Draft) (*store.Event, bool, error) {
	e, dup, err := s.Store.Shadow(ctx, q.key, from, d)
	if err != nil {
		return nil, false, err
	}
	s.link(ctx, q.board, q.key.Room, e)
	if dup {
		return e, true, nil
	}
	s.metrics.held.Inc(store.CauseShadow)
	if d.Type != store.TypeVote { // which is nobody's business
		s.notice(ctx, q.key, webhook.MessageHeld, map[string]any{"event": e, "cause": store.CauseShadow})
	}
	s.tellOwn(ctx, q.key, e)
	return e, false, nil
}

// tellOwn gives an event to the sockets of its sender alone, as others get theirs.
func (s *Server) tellOwn(ctx context.Context, k store.RoomKey, e *store.Event) {
	told := *e
	told.ConcealVote("", false) // as [Server.publishStored] does
	frame := encode(eventFrame{Op: "event", Board: k.Board, Room: k.Room, Event: &told})
	if err := s.hub.publish(ctx, subject(k), signal{Kind: signalOwn, To: []string{e.Sender.ID}}, frame); err != nil {
		s.Log.Warn("event not published", "error", err)
	}
}

// shadows are the events in the room that only the caller is to see, or nil. Hardly
// anybody has any, and that is known from memory. Those of before a member came back, who
// reads from where it joined, are gone for it like the rest.
func (s *Server) shadows(ctx context.Context, q *request) ([]*store.Event, error) {
	p := q.participant()
	if p == nil || q.staff {
		return nil, nil
	}
	st, err := s.Store.Standing(ctx, q.key.Tenant, p.ID)
	if err != nil || !st.HasShadows && !st.Shadowed(q.key.Board) {
		return nil, err
	}
	mine, err := s.Store.Shadows(ctx, q.key, p.ID)
	return slices.DeleteFunc(mine, func(e *store.Event) bool { return e.Seq < q.member.Floor }), err
}

// headFor is where the caller is to believe the head of the room.
func (s *Server) headFor(ctx context.Context, q *request, head int64) (int64, error) {
	mine, err := s.shadows(ctx, q)
	if n := len(mine); n > 0 {
		head = max(head, mine[n-1].Seq)
	}
	return head, err
}

// within reports whether a seq is on a page that goes from one seq to another. A shadow
// comes right before the event of the log with the same seq, so either way it is on the
// page that has that event.
type within struct{ after, to int64 }

const endless = 1<<63 - 1

func (w within) has(e *store.Event) bool { return e.Seq > w.after && e.Seq <= w.to }

// logSpan is what a page of `view=log` covers.
func logSpan(es []*store.Event, after int64, before *int64, head int64, limit int) within {
	w := within{after, endless}
	full := len(es) >= limit
	if before == nil {
		if full {
			w.to = es[len(es)-1].Seq
		}
		return w
	}
	w.after = 0
	if *before <= head {
		w.to = *before
	}
	if full {
		w.after = es[len(es)-1].Seq
	}
	return w
}

// addToLog adds the caller's shadows to a page of the log.
func (s *Server) addToLog(ctx context.Context, q *request, room *store.Room, es []*store.Event, after int64, before *int64, limit int) ([]*store.Event, error) {
	mine, err := s.shadows(ctx, q)
	if err != nil || len(mine) == 0 {
		return es, err
	}
	span := logSpan(es, after, before, room.HeadSeq, limit)
	es = store.Overlay(es, mine, before != nil, false, span.has)
	for _, e := range es {
		e.HideMine()
	}
	room.HeadSeq = max(room.HeadSeq, mine[len(mine)-1].Seq)
	return es, nil
}

// addToMessages adds the caller's shadows to a page of messages.
func (s *Server) addToMessages(ctx context.Context, q *request, mq *store.MessagesQuery, page *store.MessagesPage) error {
	mine, err := s.shadows(ctx, q)
	if err != nil || len(mine) == 0 {
		return err
	}
	span := within{0, endless}
	from := mq.At()
	last := int64(0)
	if n := len(page.Events); n > 0 {
		last = page.Events[n-1].Seq
	}
	switch mq.Order {
	case store.OrderNew:
		if mq.Cursor != "" {
			span.to = from
		}
		if page.Next != "" {
			span.after = last
		}
	case store.OrderOld:
		span.after = from
		if page.Next != "" {
			span.to = last
		}
	default: // nobody reacted to them
		if page.Next != "" {
			span.to = 0
		}
	}
	page.Events = store.Overlay(page.Events, mine, mq.Order != store.OrderOld, mq.Order == store.OrderTop, func(e *store.Event) bool {
		same := e.Thread == nil && mq.Thread == nil || e.Thread != nil && mq.Thread != nil && *e.Thread == *mq.Thread
		return e.Type == store.TypeMessage && same && span.has(e)
	})
	page.HeadSeq = max(page.HeadSeq, mine[len(mine)-1].Seq)
	return nil
}

// purgeByTime is how long one call removes messages.
const purgeByTime = eraseTime

// adminPurgeBy removes what a participant sent, and may ban it first.
func (s *Server) adminPurgeBy(ctx context.Context, c *staffCall) (any, error) {
	who, err := c.person()
	if err != nil {
		return nil, err
	}
	var body struct {
		Board  string     `json:"board"`
		Since  *time.Time `json:"since"`
		Reason string     `json:"reason"`
		Ban    *banBody   `json:"ban"`
	}
	if c.ContentLength != 0 {
		if err := c.decode(&body); err != nil {
			return nil, err
		}
	}
	if err := checkReason(body.Reason); err != nil {
		return nil, err
	}
	if err := s.place(ctx, c, body.Board, ""); err != nil {
		return nil, err
	}
	out := map[string]any{"participant_id": who, "ban": nil}
	if body.Ban != nil { // before the rest, or more would come meanwhile
		if out["ban"], err = s.ban(ctx, c, who, body.Ban); err != nil {
			return nil, err
		}
	}
	pq := store.PurgeQuery{Participant: who, Board: body.Board}
	detail := map[string]any{"reason": body.Reason}
	if body.Since != nil {
		pq.Since, detail["since"] = *body.Since, body.Since
	}
	if err := s.Store.LogStaff(ctx, c.tenant, store.StaffAction{
		Actor: c.caller.String(), Action: "purge", Board: body.Board, Participant: who, Detail: detail,
	}); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), purgeByTime+opTimeout)
	defer cancel()
	out["events"], out["done"], err = s.Store.PurgeBy(ctx, c.tenant, pq, time.Now().Add(purgeByTime))
	return out, err
}
