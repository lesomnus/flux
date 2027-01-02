// Package api serves the flux protocol, docs/protocol.md, over HTTP and WebSocket.
package api

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"strings"
	"time"

	"github.com/lesomnus/flux/msg/admin"
	"github.com/lesomnus/flux/msg/bus"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/files"
	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/preview"
	"github.com/lesomnus/flux/msg/push"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/msg/webhook"
)

const (
	maxEventRequest   = 256 << 10
	maxSessionRequest = 16 << 10

	// opTimeout bounds a write and its publication. They are not cut short when the
	// client leaves, since a stored event nobody hears of is noticed late.
	opTimeout = 10 * time.Second
)

type Config struct {
	Directory directory.Directory
	Sessions  *session.Issuer
	Store     *store.Store
	Bus       bus.Bus
	Log       *slog.Logger
	// Admin says who may use the administration API. Without it nobody may.
	Admin admin.Authenticator
	// PresenceInterval is how often presence counts are exchanged and sent.
	PresenceInterval time.Duration
	Limits           Limits
	// Metrics is where the server counts. Nil counts nothing.
	Metrics *metrics.Registry
	// Webhooks is told what happens. Somebody has to run it for anything to be
	// delivered.
	Webhooks *webhook.Sender
	// Search finds messages. Nil is the store.
	Search Searcher
	// Files is where what messages carry is kept. Without it no board takes files.
	Files *files.Service
	// Previews looks at the links of messages. Nil is nobody.
	Previews *preview.Service
	// Push tells participants of what they miss. Somebody has to run it for anything to
	// be told.
	Push *push.Service
}

// Server is the handler of the whole protocol. Close it with [Server.Shutdown].
type Server struct {
	Config
	mux     *http.ServeMux
	hub     *hub
	limits  *limiters
	metrics *serverMetrics
	outbox  *outbox
	pages   *pages
	present *present
	hooks   hooks
	// captchas has a place for each token that is being verified.
	captchas chan struct{}
	started  time.Time
	// They are here for tests, which do not wait that long. opTimeout is of what a frame
	// asks for, and of the way in to a room or a session over HTTP; the rest goes by the
	// constant.
	pingInterval, pongTimeout, opTimeout time.Duration
}

const pagePattern = "GET /v1/boards/{board}/rooms/{room}/events"

func New(c Config) *Server {
	if c.Log == nil {
		c.Log = slog.Default()
	}
	if c.PresenceInterval <= 0 {
		c.PresenceInterval = 10 * time.Second
	}
	m := newServerMetrics(c.Metrics)
	if c.Webhooks == nil {
		c.Webhooks = webhook.New(webhook.Config{Store: c.Store, Log: c.Log})
	}
	if c.Push == nil {
		c.Push = push.New(push.Config{Store: c.Store, Directory: c.Directory, Log: c.Log})
	}
	if c.Search == nil {
		c.Search = c.Store
	}
	s := &Server{
		Config: c, mux: http.NewServeMux(), started: time.Now().UTC(), limits: newLimiters(), metrics: m,
		hub: newHub(c.Bus, c.Store, c.Directory, c.Log, c.PresenceInterval, m.hub),
	}
	s.pingInterval, s.pongTimeout, s.opTimeout = pingInterval, pongTimeout, opTimeout
	s.pages = newPages()
	s.captchas = make(chan struct{}, maxCaptchas)
	s.outbox = newOutbox(s.publishStored)
	s.present = newPresent(s.hub)
	c.Push.Use(push.Ways{Present: s.present.ask, Link: s.shown(context.Background())})
	c.Store.OnStored(s.stored)
	s.observe(c.Metrics)
	c.Bus.OnGap(func(subject string) {
		m.hub.gaps.Inc()
		s.hub.gaps.add(subject)
	})
	go s.hub.fillGaps(c.Store.Room)

	const room = "/v1/boards/{board}/rooms/{room}"
	s.mux.HandleFunc("GET /livez", func(w http.ResponseWriter, _ *http.Request) { reply(w, map[string]string{"status": "ok"}) })
	s.mux.HandleFunc("GET /healthz", s.health)
	s.mux.HandleFunc("POST /v1/session", s.openSession)
	s.mux.HandleFunc("POST /v1/session/challenge", s.withSession(s.getChallenge))
	s.mux.HandleFunc("POST /v1/session/proof", s.withSession(s.postProof))
	s.mux.HandleFunc("GET "+room, s.getRoom)
	s.mux.HandleFunc(pagePattern, s.listEvents)
	s.mux.HandleFunc("POST "+room+"/events", s.postEvent)
	s.mux.HandleFunc("PUT "+room+"/read", s.putRead)
	s.mux.HandleFunc("POST "+room+"/events/{event}/report", s.postReport)
	s.mux.HandleFunc("GET "+room+"/events/{event}/relations", s.onRoom(true, s.getRelations))
	s.mux.HandleFunc("GET "+room+"/held", s.listHeld)
	s.mux.HandleFunc("GET "+room+"/presence", s.onRoom(true, s.getPresence))
	s.mux.HandleFunc("GET /v1/ws", s.serveWS)
	s.mux.HandleFunc("OPTIONS /v1/", preflight)
	s.readRoutes()
	s.searchRoutes()
	s.fileRoutes()
	s.memberRoutes()
	s.contentRoutes()
	s.notifyRoutes()
	s.adminRoutes()
	return s
}

// Shutdown says goodbye to every socket and waits for them to close. Requests are
// the business of the [http.Server], and [Server.Flush] comes after them.
func (s *Server) Shutdown(ctx context.Context) error {
	s.present.close()
	return s.hub.shutdown(ctx)
}

// Flush waits until the other servers were told of all that was stored.
func (s *Server) Flush(ctx context.Context) error { return s.outbox.wait(ctx) }

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	rec := &recorder{ResponseWriter: w}
	s.mux.ServeHTTP(rec, r)
	s.metrics.request(r.Pattern, rec.status)
	if r.Pattern == pagePattern {
		s.metrics.pages.Observe(time.Since(start))
	}

	level := slog.LevelDebug
	if rec.status >= 500 {
		level = slog.LevelWarn
	}
	s.Log.Log(r.Context(), level, "request",
		"method", r.Method, "path", r.URL.Path, "status", rec.status, "took", time.Since(start))
}

type recorder struct {
	http.ResponseWriter
	status int
}

func (r *recorder) WriteHeader(status int) {
	if r.status == 0 {
		r.status = status
	}
	r.ResponseWriter.WriteHeader(status)
}

func (r *recorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

// preflight lets any page ask. It cannot tell the board of a session request, and
// the request itself is refused when the origin is not one of the board's.
func preflight(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE")
	h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
	h.Set("Access-Control-Max-Age", "600")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) health(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := s.Store.Ping(ctx); err != nil {
		s.fail(w, r, err)
		return
	}
	out := map[string]string{"status": "ok"}
	// It serves without the others, and they are likely away as well: to say that it is not
	// ready would end what still works.
	if b, ok := s.Bus.(interface{ Connected() bool }); ok && !b.Connected() {
		out["bus"] = "away"
	}
	reply(w, out)
}

// apiError is a refusal in the words of the protocol.
type apiError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	EventID string `json:"event_id,omitempty"`
	// Reason says more than Code: why the text of a message is refused, which rate it was,
	// that a challenge is to be met, or why nothing may be written, when it is "restricted".
	Reason string `json:"reason,omitempty"`
	// Until is when a ban or a mute ends, if it does.
	Until *time.Time `json:"until,omitempty"`
	// RetryAfter is in seconds, when Code is "rate_limited" or "unavailable".
	RetryAfter int `json:"retry_after,omitempty"`
}

func (e *apiError) Error() string { return e.Code + ": " + e.Message }

func refuse(code, message string) error { return &apiError{Code: code, Message: message} }

var statuses = map[string]int{
	"invalid":         http.StatusBadRequest,
	"unauthenticated": http.StatusUnauthorized,
	"forbidden":       http.StatusForbidden,
	"banned":          http.StatusForbidden,
	"muted":           http.StatusForbidden,
	"not_member":      http.StatusForbidden,
	"restricted":      http.StatusForbidden,
	"not_found":       http.StatusNotFound,
	"already":         http.StatusConflict,
	"too_large":       http.StatusRequestEntityTooLarge,
	"rate_limited":    http.StatusTooManyRequests,
	"unavailable":     http.StatusServiceUnavailable,
}

// explain finds the words for an error. What is not a refusal is an outage: it is
// logged here, and the client hears only that it may try again.
func (s *Server) explain(err error) *apiError {
	var (
		known   *apiError
		refusal *store.Refusal
		tooBig  *http.MaxBytesError
	)
	switch {
	case errors.As(err, &known):
		return known
	case errors.As(err, &refusal):
		e := &apiError{Code: refusal.Code, Message: refusal.Message, EventID: refusal.EventID}
		switch e.Code {
		case "rate_limited": // it waits for staff
			e.RetryAfter = 60
		case "unavailable": // a search that took too long
			e.RetryAfter = 1 + rand.IntN(3)
		}
		return e
	case errors.As(err, &tooBig):
		return &apiError{Code: "too_large", Message: "the request is too large"}
	case errors.Is(err, session.ErrInvalid):
		return &apiError{Code: "invalid", Message: err.Error()}
	case errors.Is(err, session.ErrUnauthenticated):
		return &apiError{Code: "unauthenticated", Message: err.Error()}
	case errors.Is(err, session.ErrForbidden):
		return &apiError{Code: "forbidden", Message: err.Error()}
	case errors.Is(err, context.Canceled):
		// The client left; nobody reads the answer.
	default:
		s.Log.Error("operation failed", "error", err)
	}
	// Not the same for all, or they would all come back at once.
	return &apiError{Code: "unavailable", Message: "try again later", RetryAfter: 1 + rand.IntN(3)}
}

func (s *Server) fail(w http.ResponseWriter, _ *http.Request, err error) {
	e := s.explain(err)
	w.Header().Set("Cache-Control", "no-store")
	retryAfter(w.Header(), e)
	write(w, statuses[e.Code], map[string]any{"error": e})
}

func reply(w http.ResponseWriter, v any) { write(w, http.StatusOK, v) }

func write(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// board looks a board up and checks that the page asking is one of its own.
func (s *Server) board(ctx context.Context, id, origin string) (*directory.Board, error) {
	b, err := s.Directory.Board(ctx, id)
	if errors.Is(err, directory.ErrNotFound) {
		return nil, refuse("not_found", "no such board")
	}
	if err != nil {
		return nil, err
	}
	if !b.AllowsOrigin(origin) {
		return nil, refuse("forbidden", "the board does not allow this origin")
	}
	s.wantSearch(ctx, b)
	return b, nil
}

// allowOrigin sets what lets the page read the answer. A page that is refused gets
// to read why.
func allowOrigin(w http.ResponseWriter, r *http.Request, b *directory.Board) {
	h := w.Header()
	h.Set("Access-Control-Expose-Headers", "Retry-After")
	if b != nil && len(b.Origins) == 0 {
		h.Set("Access-Control-Allow-Origin", "*")
		return
	}
	h.Add("Vary", "Origin")
	if o := r.Header.Get("Origin"); o != "" {
		h.Set("Access-Control-Allow-Origin", o)
	}
}

// verify reads a session token and checks that it is for the board as it is now.
func (s *Server) verify(token string, b *directory.Board) (*session.Session, error) {
	sess, err := s.Sessions.Verify(token)
	if err != nil {
		return nil, err
	}
	if sess.Board != b.ID || sess.Tenant != b.Tenant {
		return nil, refuse("forbidden", "the session is for another board")
	}
	return sess, nil
}

func bearer(r *http.Request) string {
	scheme, token, _ := strings.Cut(r.Header.Get("Authorization"), " ")
	if !strings.EqualFold(scheme, "Bearer") {
		return ""
	}
	return strings.TrimSpace(token)
}
