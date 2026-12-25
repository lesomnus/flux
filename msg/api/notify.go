package api

import (
	"context"
	"net/http"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/push"
	"github.com/lesomnus/flux/msg/store"
)

func (s *Server) notifyRoutes() {
	const (
		board = "/v1/boards/{board}"
		room  = board + "/rooms/{room}"
	)
	s.mux.HandleFunc("GET "+board+"/notifications", s.onBoard(false, s.getNotifications))
	s.mux.HandleFunc("PUT "+board+"/notifications", s.onBoardBody(s.putNotifications))
	s.mux.HandleFunc("GET "+board+"/follows", s.onBoard(false, s.getFollows))
	s.mux.HandleFunc("POST "+board+"/push", s.onBoardBody(s.postPush))
	s.mux.HandleFunc("DELETE "+board+"/push", s.onBoardBody(s.deletePush))
	s.mux.HandleFunc("GET "+room+"/follow", s.onBoardBody(s.getFollow))
	s.mux.HandleFunc("PUT "+room+"/follow", s.onBoardBody(s.putFollow))
}

// onBoardBody is [Server.onBoard] for a call that needs a session and reads a body.
func (s *Server) onBoardBody(h func(http.ResponseWriter, *http.Request, *request) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		s.onBoard(false, func(r *http.Request, q *request) (any, error) { return h(w, r, q) })(w, r)
	}
}

// toldOf refuses who cannot be told of anything. With change it is for a call that
// writes something, which counts as something sent.
func (s *Server) toldOf(ctx context.Context, q *request, change bool) error {
	switch {
	case !q.board.Features.Notifications:
		return refuse("forbidden", "the board has no notifications")
	case q.participant() == nil:
		return refuse("forbidden", "the session has no participant")
	case !push.Lasting(q.board, q.participant()):
		return refuse("forbidden", "the board makes somebody new of a visitor every time")
	case !change:
		return nil
	}
	if err := s.refuseBanned(ctx, q.sess, ""); err != nil {
		return err
	}
	// Like a redaction it does not count against a room.
	return s.limitSend(q, store.TypeRedaction)
}

type notificationsAnswer struct {
	Level      directory.NotifyLevel `json:"level"`
	Default    directory.NotifyLevel `json:"default"`
	AutoFollow bool                  `json:"auto_follow"`
	Push       *pushAnswer           `json:"push"`
}

type pushAnswer struct {
	Key string `json:"key"`
}

func (s *Server) notifications(ctx context.Context, q *request) (any, error) {
	n := &q.board.Notifications
	out := notificationsAnswer{Default: n.Level, AutoFollow: n.AutoFollow}
	var err error
	if out.Level, err = s.Store.NotifyLevel(ctx, q.key.Tenant, q.key.Board, q.participant().ID); err != nil {
		return nil, err
	}
	if out.Level == "" {
		out.Level = n.Level
	}
	key, err := s.Push.Key(ctx, q.key.Tenant)
	if err != nil {
		return nil, err
	}
	if key != "" {
		out.Push = &pushAnswer{key}
	}
	return out, nil
}

func (s *Server) getNotifications(r *http.Request, q *request) (any, error) {
	if err := s.toldOf(r.Context(), q, false); err != nil {
		return nil, err
	}
	return s.notifications(r.Context(), q)
}

func (s *Server) putNotifications(w http.ResponseWriter, r *http.Request, q *request) (any, error) {
	if err := s.toldOf(r.Context(), q, true); err != nil {
		return nil, err
	}
	// Absent is not null: a misspelled name must not change anything.
	missing := directory.NotifyLevel("?")
	p := &missing
	body := struct {
		Level **directory.NotifyLevel `json:"level"`
	}{&p}
	if err := decode(w, r, maxSessionRequest, &body); err != nil {
		return nil, err
	}
	level := directory.NotifyLevel("")
	if body.Level != nil && *body.Level != nil {
		if level = **body.Level; !level.Valid() {
			return nil, refuse("invalid", "level is off, mentions, all or null")
		}
	}
	if err := s.Store.SetNotifyLevel(r.Context(), q.key.Tenant, q.key.Board, q.participant(), level); err != nil {
		return nil, err
	}
	return s.notifications(r.Context(), q)
}

func (s *Server) getFollows(r *http.Request, q *request) (any, error) {
	if err := s.toldOf(r.Context(), q, false); err != nil {
		return nil, err
	}
	limit, err := readLimit(r)
	if err != nil {
		return nil, err
	}
	rows, next, err := s.Store.Followed(r.Context(), q.key.Tenant, q.key.Board, q.participant().ID, r.URL.Query().Get("cursor"), limit)
	return page("follows", rows, next, err)
}

func (s *Server) getFollow(_ http.ResponseWriter, r *http.Request, q *request) (any, error) {
	q.key.Room = r.PathValue("room")
	if err := checkRoom(q.key.Room); err != nil {
		return nil, err
	}
	if err := s.toldOf(r.Context(), q, false); err != nil {
		return nil, err
	}
	on, err := s.Store.Follows(r.Context(), q.key, q.participant().ID)
	return map[string]bool{"following": on}, err
}

func (s *Server) putFollow(w http.ResponseWriter, r *http.Request, q *request) (any, error) {
	q.key.Room = r.PathValue("room")
	if err := checkRoom(q.key.Room); err != nil {
		return nil, err
	}
	if err := s.toldOf(r.Context(), q, true); err != nil {
		return nil, err
	}
	var body struct {
		Following *bool `json:"following"`
	}
	if err := decode(w, r, maxSessionRequest, &body); err != nil {
		return nil, err
	}
	if body.Following == nil {
		return nil, refuse("invalid", "following is true or false")
	}
	// Whoever is not in a room any more may still stop following it.
	if *body.Following {
		if err := s.enter(r.Context(), q); err != nil {
			return nil, err
		}
	}
	if err := s.Store.Follow(r.Context(), q.key, q.participant(), *body.Following); err != nil {
		return nil, err
	}
	return map[string]bool{"following": *body.Following}, nil
}

func (s *Server) postPush(w http.ResponseWriter, r *http.Request, q *request) (any, error) {
	if err := s.toldOf(r.Context(), q, true); err != nil {
		return nil, err
	}
	if s.Push.Contact == "" {
		return nil, refuse("forbidden", "the server sends no push messages")
	}
	var body push.Subscription
	if err := decode(w, r, maxSessionRequest, &body); err != nil {
		return nil, err
	}
	b, err := s.Push.Browser(&body)
	if err != nil {
		return nil, refuse("invalid", err.Error())
	}
	// Nothing can be sent there without one. The browser has it already, or it would have
	// no subscription.
	if _, err := s.Push.Key(r.Context(), q.key.Tenant); err != nil {
		return nil, err
	}
	if err := s.Store.AddBrowser(r.Context(), q.key.Tenant, q.key.Board, q.participant(), b); err != nil {
		return nil, err
	}
	return map[string]bool{"subscribed": true}, nil
}

// deletePush is for everybody with a session, whatever became of the board and of them:
// who signed out may be nobody now, and knowing an endpoint is having the browser.
func (s *Server) deletePush(w http.ResponseWriter, r *http.Request, q *request) (any, error) {
	var body push.Subscription
	if err := decode(w, r, maxSessionRequest, &body); err != nil {
		return nil, err
	}
	if body.Endpoint == "" {
		return nil, refuse("invalid", "endpoint is missing")
	}
	if err := s.Store.RemoveBrowser(r.Context(), q.key.Tenant, q.key.Board, body.Endpoint); err != nil {
		return nil, err
	}
	return map[string]bool{"subscribed": false}, nil
}
