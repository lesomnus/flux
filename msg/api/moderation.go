package api

import (
	"context"
	"crypto/sha256"
	"net/http"
	"time"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/moderation"
	"github.com/lesomnus/flux/msg/ratelimit"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/msg/webhook"
)

// reportRate is of what one participant reports on a board. The rate of what it
// sends counts reports as well.
var reportRate = ratelimit.MustParse("20/h:10")

// What a message is held for.
const (
	causePolicy  = "policy"
	causeLinks   = "links"
	causeFilter  = "filter"
	causeReports = "reports"
	// These three are of the guard of the board.
	causeNewcomer = "newcomer"
	causeFlood    = "flood"
	causeHook     = "hook"
)

// repeatKey is a text of a participant.
type repeatKey struct {
	who  participantKey
	text [sha256.Size]byte
}

func moderationOf(b *directory.Board, r *store.Room) directory.ModerationMode {
	if r.Moderation != "" {
		return r.Moderation
	}
	return b.Moderation.Mode
}

func trusted(p *session.Participant) bool {
	return p.HasRole(session.RoleWriter) || p.HasRole(session.RoleModerator)
}

func refuseText(reason, message string) error {
	return &apiError{Code: "invalid", Message: message, Reason: reason}
}

// review looks at what a participant sends before it is stored. It may mask words of
// the draft and of the participant's name. A cause is what the event is held for.
func (s *Server) review(ctx context.Context, q *request, g *directory.Guard, room *store.Room, d *store.Draft) (from *session.Participant, cause string, err error) {
	from = q.participant()
	if d.Type == store.TypeRedaction || d.Type == store.TypeVote || d.Type == store.TypePollClose || trusted(from) {
		return from, "", nil
	}
	list, err := s.Store.Blocklist(ctx, q.key.Tenant, q.key.Board)
	if err != nil {
		return nil, "", err
	}
	blocked := refuseText("blocked_word", "the message has words that are not welcome here")
	if d.Type == store.TypeReaction {
		if list.Has(*d.Key) {
			s.metrics.filtered.Inc("reject")
			return nil, "", blocked
		}
		return from, "", nil
	}

	body := ""
	if d.Body != nil {
		body = *d.Body
	}
	rules, mode := &q.board.Moderation, moderationOf(q.board, room)
	if rules.MaxLinks > 0 && moderation.Links(body+optionTexts(d), rules.MaxLinks+1) > rules.MaxLinks {
		return nil, "", refuseText("too_many_links", "the message has too many links")
	}
	if list != nil {
		action, masked := list.Check(body)
		inContent, _ := list.Check(moderation.Strings(d.Content) + optionTexts(d))
		inFiles := checkFileNames(list, d.Files)
		inName := moderation.Action("")
		// A site answers for the names of its own users.
		if from.Kind == session.KindAnon {
			var name string
			if inName, name = list.Check(from.Name); name != from.Name {
				p := *from
				p.Name, from = name, &p
			}
		}
		switch {
		case action == moderation.Reject || inContent == moderation.Reject || inName == moderation.Reject || inFiles == moderation.Reject:
			s.metrics.filtered.Inc("reject")
			return nil, "", blocked
		case action != "" || inContent != "" || inName != "" || inFiles != "":
			s.metrics.filtered.Inc("hold")
			cause = causeFilter
		case masked != body || from != q.participant():
			s.metrics.filtered.Inc("mask")
		}
		if masked != body {
			d.Body = &masked
		}
	}
	if d.Type == store.TypeMessage && !rules.Repeat.Unlimited() {
		h := sha256.New()
		h.Write([]byte(moderation.Normalize(body) + "\x00"))
		h.Write(d.Content)
		for _, f := range d.Files { // the same words under another picture are not the same
			h.Write([]byte(f.ID))
		}
		k := repeatKey{who: participantKey{q.key.Tenant, q.key.Board, from.ID}}
		h.Sum(k.text[:0])
		if _, ok := s.limits.repeats.Allow(k, rules.Repeat); !ok {
			return nil, "", refuseText("repeated", "you sent the same message too many times")
		}
	}
	newcomer, err := s.welcome(ctx, q, &g.Newcomers, body+optionTexts(d))
	if err != nil {
		return nil, "", err
	}
	// Whatever becomes of this one, it counts for the next.
	flood := d.Type == store.TypeMessage && s.limits.floods.add(q.key, from.ID, body+optionTexts(d), g.Flood, time.Now())
	if cause == "" {
		cause = newcomer
	}
	if cause == "" && flood {
		cause = causeFlood
	}
	if cause != "" {
		return from, cause, nil
	}
	switch mode {
	case directory.ModerateAll:
		cause = causePolicy
	case directory.ModerateAnonymous:
		if from.Kind == session.KindAnon {
			cause = causePolicy
		}
	case directory.ModerateLinks:
		if moderation.Links(body+optionTexts(d), 1) > 0 {
			cause = causeLinks
		}
	}
	if cause == "" { // staff look at the others anyway
		cause, err = s.ask(ctx, q, &g.Hook, from, d)
	}
	return from, cause, err
}

func (s *Server) hold(ctx context.Context, k store.RoomKey, from *session.Participant, d store.Draft, cause string) (*store.Event, bool, error) {
	h, dup, err := s.Store.Hold(ctx, k, from, d, cause)
	if err != nil {
		return nil, false, err
	}
	if dup {
		s.linkFiles(k.Board, false, h.Event)
		s.nameSendersOn(ctx, k.Board, h.Event)
		return h.Event, true, nil
	}
	s.tellHeld(ctx, k, h.Event, cause)
	return h.Event, false, nil
}

func (s *Server) tellHeld(ctx context.Context, k store.RoomKey, e *store.Event, cause string) {
	s.metrics.held.Inc(cause)
	s.linkFiles(k.Board, false, e)
	s.nameSendersOn(ctx, k.Board, e)
	s.notice(ctx, k, webhook.MessageHeld, map[string]any{"event": e, "cause": cause})
}

// withdraw is for a redaction of what is not in the log: the sender may take back
// what waits. Nothing is written then, so the answer has no seq.
func (s *Server) withdraw(ctx context.Context, q *request, d store.Draft, notFound error) (*store.Event, bool, error) {
	e, err := s.Store.Withdraw(ctx, q.key, q.participant(), d)
	if err != nil {
		return nil, false, err
	}
	if e == nil {
		return nil, false, notFound
	}
	s.nameSenders(ctx, q.board, e)
	if e.Shadow { // to its sender it was in the log
		s.tellOwn(ctx, q.key, e)
		return e, false, nil
	}
	s.metrics.decided.Inc("withdrawn")
	return e, false, nil
}

// show makes events what the caller gets: it hides what only staff and the sender may
// read, and links to the files that are left.
func (s *Server) show(ctx context.Context, q *request, es []*store.Event) {
	viewer := ""
	if p := q.participant(); p != nil {
		viewer = p.ID
	}
	for _, e := range es {
		e.ConcealVote(viewer, q.staff)
		if q.staff {
			e.ShowResults()
		} else {
			e.Conceal(viewer)
		}
	}
	s.link(ctx, q.board, q.key.Room, es...)
}

func (s *Server) listHeld(w http.ResponseWriter, r *http.Request) {
	es, err := func() ([]*store.Event, error) {
		q, err := s.open(w, r, false)
		if err != nil {
			return nil, err
		}
		if q.participant() == nil {
			return nil, refuse("forbidden", "the session has no participant")
		}
		es, err := s.Store.HeldBy(r.Context(), q.key, q.participant().ID)
		s.link(r.Context(), q.board, q.key.Room, es...)
		return es, err
	}()
	if err != nil {
		s.fail(w, r, err)
		return
	}
	reply(w, map[string]any{"events": orEmpty(es)})
}

func (s *Server) postReport(w http.ResponseWriter, r *http.Request) {
	if err := s.report(w, r); err != nil {
		s.fail(w, r, err)
		return
	}
	reply(w, map[string]any{"reported": true})
}

func (s *Server) report(w http.ResponseWriter, r *http.Request) error {
	q, err := s.open(w, r, false)
	if err != nil {
		return err
	}
	var body struct {
		Reason string `json:"reason"`
	}
	if r.ContentLength != 0 {
		if err := decode(w, r, maxSessionRequest, &body); err != nil {
			return err
		}
	}
	if err := checkReason(body.Reason); err != nil {
		return err
	}
	target := r.PathValue("event")
	if !uuidPattern.MatchString(target) {
		return refuse("invalid", "not an event id")
	}
	rules := &q.board.Moderation
	p := q.participant()
	if p == nil || rules.Reports == directory.ReportsOff || !q.sess.Allowed(rules.Reports) {
		return refuse("forbidden", "the board does not take reports from you")
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), opTimeout)
	defer cancel()
	if q, err = s.admit(ctx, q); err != nil {
		return err
	}
	g, err := s.guardOf(ctx, q.board)
	if err == nil {
		err = s.proven(q, g)
	}
	if err != nil {
		return err
	}
	// Like a redaction it does not count against the room.
	if err := s.limitSend(q, store.TypeRedaction); err != nil {
		return err
	}
	if wait, ok := s.limits.reports.Allow(participantKey{q.key.Tenant, q.key.Board, p.ID}, reportRate); !ok {
		s.metrics.refused.Inc("report")
		return limited("you are reporting too much", wait)
	}

	if q.shadowed { // it would be a way to be heard, and to hide what others say
		return nil
	}
	got, err := s.Store.Report(ctx, q.key, p, target, body.Reason)
	if err != nil {
		return err
	}
	s.metrics.reports.Inc()
	s.link(ctx, q.board, q.key.Room, got.Event)
	if got.First {
		s.notice(ctx, q.key, webhook.ReportOpened, map[string]any{
			"event": got.Event, "participant": p.ID, "reason": body.Reason,
		})
	}
	if rules.HideAfter > 0 && got.Count >= rules.HideAfter && !got.Event.Held {
		// The report is made whatever becomes of this. The next one tries again.
		if _, err := s.Store.HideReported(ctx, q.key, target); err != nil {
			s.Log.Warn("reported event not hidden", "error", err)
			return nil
		}
		got.Event.Held = true
		s.tellHeld(ctx, q.key, got.Event, causeReports)
	}
	return nil
}
