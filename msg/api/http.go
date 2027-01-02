package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

const (
	defaultLimit = 50
	maxLimit     = 200
)

// request is what every call on a room starts from. A call on a board has a key
// without a room.
type request struct {
	board *directory.Board
	sess  *session.Session // nil for a public read
	key   store.RoomKey
	// staff reads what is held, too.
	staff bool
	// shadowed says that nobody else is to see what the participant sends. It is known
	// after [Server.admit].
	shadowed bool
	// member is what the caller is in a room for members, as [Server.enter] found, and open
	// says that the room is none.
	member store.Membership
	open   bool
}

func (q *request) participant() *session.Participant {
	if q.sess == nil {
		return nil
	}
	return q.sess.Participant
}

// open resolves the board, the room and the session of a call. With read, a board
// open to the public needs no session.
func (s *Server) open(w http.ResponseWriter, r *http.Request, read bool) (*request, error) {
	ctx, cancel := context.WithTimeout(r.Context(), s.opTimeout)
	defer cancel()
	q, err := s.openBoard(w, r.WithContext(ctx), read)
	if err != nil {
		return nil, err
	}
	q.key.Room = r.PathValue("room")
	if err := checkRoom(q.key.Room); err != nil {
		return nil, err
	}
	return q, s.enter(ctx, q)
}

// openBoard is [Server.open] for a call that is about no single room.
func (s *Server) openBoard(w http.ResponseWriter, r *http.Request, read bool) (*request, error) {
	b, err := s.board(r.Context(), r.PathValue("board"), r.Header.Get("Origin"))
	allowOrigin(w, r, b)
	if err != nil {
		return nil, err
	}
	q := &request{board: b, key: store.RoomKey{Tenant: b.Tenant, Board: b.ID}}

	w.Header().Add("Vary", "Authorization")
	if token := bearer(r); token != "" {
		w.Header().Set("Cache-Control", "private, no-store")
		q.sess, err = s.verify(token, b)
		return q, err
	}
	if !read || !b.PublicRead {
		return nil, refuse("unauthenticated", "a session is needed")
	}
	w.Header().Set("Cache-Control", "public, max-age=2")
	return q, nil
}

func decode(w http.ResponseWriter, r *http.Request, limit int64, v any) error {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil {
		if _, ok := err.(*http.MaxBytesError); ok {
			return err
		}
		return refuse("invalid", "the body could not be read")
	}
	return unmarshal(raw, v)
}

func unmarshal(raw []byte, v any) error {
	if !utf8.Valid(raw) {
		return refuse("invalid", "not UTF-8")
	}
	if err := json.Unmarshal(raw, v); err != nil {
		return refuse("invalid", "not the JSON expected: "+err.Error())
	}
	return nil
}

func (s *Server) openSession(w http.ResponseWriter, r *http.Request) {
	allowOrigin(w, r, nil)
	w.Header().Set("Cache-Control", "no-store")
	if err := s.limitAddress(s.limits.sessions, s.Limits.Sessions, r); err != nil {
		s.fail(w, r, err)
		return
	}

	var req session.OpenRequest
	if err := decode(w, r, maxSessionRequest, &req); err != nil {
		s.fail(w, r, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), s.opTimeout)
	defer cancel()
	b, err := s.board(ctx, req.Board, r.Header.Get("Origin"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	token, sess, err := s.Sessions.Open(ctx, b, req)
	if err == nil {
		err = s.refuseBanned(ctx, sess, "")
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out, err := s.sessionAnswer(ctx, b, token, sess)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	reply(w, out)
}

// sessionAnswer is what whoever opened a session, or proved something for it, gets.
func (s *Server) sessionAnswer(ctx context.Context, b *directory.Board, token string, sess *session.Session) (any, error) {
	g, err := s.guardOf(ctx, b)
	if err != nil {
		return nil, err
	}
	sess, err = s.withGrants(ctx, b, sess)
	if err != nil {
		return nil, err
	}
	render := renderPolicy(b, sess.Allowed)
	return map[string]any{
		"token":       token,
		"expires_at":  sess.ExpiresAt,
		"expires_in":  secondsLeft(sess.ExpiresAt),
		"participant": asSelf(b, sess.Participant),
		"can_write":   sess.CanWrite,
		"board": map[string]any{
			"id": b.ID, "preset": b.Preset, "write": b.Write, "react": b.React, "pin": b.Pin,
			"features": map[string]bool{"typing": b.Features.Typing, "presence": b.Features.Presence, "room_list": b.Features.RoomList, "search": b.Features.Search, "files": s.takesFiles(b), "notifications": b.Features.Notifications},
			"presence": map[string]any{"list": b.Presence.List},
			"files":    s.filePolicy(b, sess.Allowed),
			"access":   b.Access, "member_rooms": memberRoomsFor(b, sess), "direct": directFor(b, sess),
			"render":  render,
			"content": render, // Deprecated: its name before v0.1.0, until v0.2.0.
		},
		"challenge": s.challenge(g, sess),
	}, nil
}

// secondsLeft is for a client whose clock is not to be trusted.
func secondsLeft(at time.Time) int64 { return max(0, int64(time.Until(at)/time.Second)) }

func (s *Server) getRoom(w http.ResponseWriter, r *http.Request) {
	q, err := s.open(w, r, true)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	room, err := s.Store.Room(r.Context(), q.key)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var read *int64
	if p := q.participant(); p != nil {
		seq, err := s.Store.ReadSeq(r.Context(), q.key, p.ID)
		if err != nil {
			s.fail(w, r, err)
			return
		}
		read = &seq
	}
	mayWrite, mayReact, err := s.rights(r.Context(), q, &room)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	pins, err := s.Store.Pinned(r.Context(), &room, q.member.Floor)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.link(r.Context(), q.board, q.key.Room, pins...)
	mayPin, err := s.mayPin(r.Context(), q, mayWrite)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	refused, err := s.refusedIn(r.Context(), q)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	facts, err := s.roomFacts(r.Context(), q, &room)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	activity := room.LastActivity()
	slow, wait, err := s.slowFor(r.Context(), q, &room)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if room.HeadSeq, err = s.headFor(r.Context(), q, room.HeadSeq); err != nil {
		s.fail(w, r, err)
		return
	}
	canWrite, canReact := policy(q.board, &room)
	render := renderPolicy(q.board, q.allowed)
	reply(w, map[string]any{
		"access": facts.Access, "history": facts.History, "title": facts.Title, "direct": facts.Direct, "role": facts.Role,
		"head_seq": room.HeadSeq, "floor_seq": max(room.FloorSeq, q.member.Floor), "generation": room.Generation(),
		"write": canWrite, "react": canReact, "read_seq": read,
		"closed": room.Closed, "can_write": mayWrite, "can_react": mayReact, "can_pin": mayPin,
		"messages": room.Messages, "last_activity": activity, "pins": pins,
		"moderation": moderationOf(q.board, &room), "refused": refused, "slow_mode": slow, "slow_wait": wait,
		"render":  render,
		"content": render, // Deprecated, as in a session.
	})
}

func (s *Server) listEvents(w http.ResponseWriter, r *http.Request) {
	q, err := s.open(w, r, true)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out, err := s.list(r, q)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if page, ok := out.(*encodedPage); ok {
		if page.kept && q.sess == nil {
			w.Header().Set("Cache-Control", keptPage)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		_, _ = w.Write(page.body)
		return
	}
	reply(w, out)
}

func (s *Server) list(r *http.Request, q *request) (any, error) {
	v := r.URL.Query()
	number := func(name string) (*int64, error) {
		if v.Get(name) == "" {
			return nil, nil
		}
		n, err := strconv.ParseInt(v.Get(name), 10, 64)
		if err != nil || n < 0 {
			return nil, refuse("invalid", name+" is not a number")
		}
		return &n, nil
	}
	limit := defaultLimit
	if n, err := number("limit"); err != nil {
		return nil, err
	} else if n != nil {
		if *n == 0 {
			return nil, refuse("invalid", "limit is 0")
		}
		limit = int(min(*n, maxLimit))
	}

	switch v.Get("view") {
	case "log":
		after, err := number("after")
		if err != nil {
			return nil, err
		}
		before, err := number("before")
		if err != nil {
			return nil, err
		}
		if after != nil && before != nil {
			return nil, refuse("invalid", "after and before do not go together")
		}
		if after == nil {
			after = new(int64)
		}
		room, events, err := s.Store.Log(r.Context(), q.key, max(*after, q.member.Floor-1), before, limit)
		if err != nil {
			return nil, err
		}
		events = slices.DeleteFunc(events, func(e *store.Event) bool { return e.Seq < q.member.Floor })
		s.show(r.Context(), q, events)
		if events, err = s.addToLog(r.Context(), q, &room, events, max(*after, q.member.Floor-1), before, limit); err != nil {
			return nil, err
		}
		return struct {
			Events     []*store.Event `json:"events"`
			HeadSeq    int64          `json:"head_seq"`
			FloorSeq   int64          `json:"floor_seq"`
			Generation *string        `json:"generation"`
		}{orEmpty(events), room.HeadSeq, max(room.FloorSeq, q.member.Floor), room.Generation()}, nil

	case "", "messages":
		mq := store.MessagesQuery{Order: store.OrderNew, Cursor: v.Get("cursor"), Limit: limit, Floor: q.member.Floor}
		if o := v.Get("order"); o != "" {
			mq.Order = store.Order(o)
		}
		if t := v.Get("thread"); t != "" {
			if !uuidPattern.MatchString(t) {
				return nil, refuse("invalid", "thread is not an event id")
			}
			mq.Thread = &t
		}
		if p := q.participant(); p != nil {
			mq.Reader = p.ID
		}
		// What everybody who comes by asks for.
		if q.open && !q.staff && mq.Cursor == "" && mq.Thread == nil {
			if page, err := s.sharedPage(r.Context(), q, mq); page != nil || err != nil {
				return page, err
			}
		}
		page, err := s.Store.Messages(r.Context(), q.key, mq)
		if err != nil {
			return nil, err
		}
		s.show(r.Context(), q, page.Events)
		if err := s.addToMessages(r.Context(), q, &mq, page); err != nil {
			return nil, err
		}
		return messagesOf(page), nil
	}
	return nil, refuse("invalid", "view is log or messages")
}

type messagesAnswer struct {
	Events     []*store.Event `json:"events"`
	HeadSeq    int64          `json:"head_seq"`
	Generation *string        `json:"generation"`
	Next       string         `json:"next,omitempty"`
}

func messagesOf(p *store.MessagesPage) messagesAnswer {
	return messagesAnswer{orEmpty(p.Events), p.HeadSeq, p.Generation, p.Next}
}

// orEmpty keeps an empty page from being null.
func orEmpty(es []*store.Event) []*store.Event {
	if es == nil {
		return []*store.Event{}
	}
	return es
}

func (s *Server) postEvent(w http.ResponseWriter, r *http.Request) {
	q, err := s.open(w, r, false)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var ev clientEvent
	if err := decode(w, r, maxEventRequest, &ev); err != nil {
		s.fail(w, r, err)
		return
	}
	e, dup, err := s.timedSend(r.Context(), q, &ev)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	reply(w, map[string]any{"event": e, "duplicate": dup})
}

func (s *Server) putRead(w http.ResponseWriter, r *http.Request) {
	q, err := s.open(w, r, false)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	var body struct {
		Seq int64 `json:"seq"`
	}
	if err := decode(w, r, maxSessionRequest, &body); err != nil {
		s.fail(w, r, err)
		return
	}
	seq, err := s.markRead(r.Context(), q, body.Seq)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	reply(w, map[string]int64{"read_seq": seq})
}

func (s *Server) markRead(ctx context.Context, q *request, seq int64) (int64, error) {
	p := q.participant()
	if p == nil {
		return 0, refuse("forbidden", "the session has no participant")
	}
	if seq < 0 {
		return 0, refuse("invalid", "seq is negative")
	}
	ctx, cancel := context.WithTimeout(ctx, opTimeout)
	defer cancel()
	at, moved, err := s.Store.MarkRead(ctx, q.key, p.ID, seq)
	if err == nil && moved {
		s.hub.tellPeople(ctx, q.key, []string{p.ID}, readFrame{Op: "read", Board: q.key.Board, Room: q.key.Room, ReadSeq: at})
	}
	return at, err
}
