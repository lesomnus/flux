package api

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

const (
	// maxAsking is how many messages of a board wait for its hook at once, and
	// maxAskingAll of all boards. One more goes on without it.
	maxAsking    = 64
	maxAskingAll = 512
	// After so many failures in a row the hook is not asked for hookRest. Then one
	// message tries.
	hookFailures = 5
	hookRest     = 30 * time.Second
	// hookNews is how often the staff log is told at most that a hook is down.
	hookNews = 10 * time.Minute
	// maxHooks is how many hooks are remembered.
	maxHooks     = 10_000
	maxHookWords = 200
)

type hookKey struct{ tenant, board, url string }

// hook is what is known of one: the breaker that keeps a dead one from holding up all
// that is sent.
type hook struct {
	asking   int
	failures int
	rests    time.Time // until then
	down     bool
	trying   bool // one message, after a rest
	logged   bool // that it is down
	told     time.Time
}

type hooks struct {
	mu     sync.Mutex
	m      map[hookKey]*hook
	asking int
}

func (h *hooks) isDown(k hookKey) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.m[k] != nil && h.m[k].down
}

func (h *hooks) countDown() (n int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, v := range h.m {
		if v.down {
			n++
		}
	}
	return n
}

// begin returns nil with the reason when the hook is not to be asked.
func (h *hooks) begin(k hookKey, now time.Time) (*hook, string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	v := h.m[k]
	if v == nil {
		if h.m == nil || len(h.m) >= maxHooks {
			h.m = map[hookKey]*hook{} // those under way still have theirs
		}
		v = &hook{}
		h.m[k] = v
	}
	switch {
	case v.down && (v.trying || now.Before(v.rests)):
		return nil, "skipped"
	case v.asking >= maxAsking || h.asking >= maxAskingAll:
		return nil, "busy"
	}
	v.trying = v.down
	v.asking++
	h.asking++
	return v, ""
}

// end returns what the staff log is to hear, if anything.
func (h *hooks) end(v *hook, ok bool, now time.Time) (news string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.asking--
	v.asking--
	if ok {
		v.failures, v.trying = 0, false
		if v.down {
			v.down = false
			if v.logged {
				v.logged = false
				return "hook_up"
			}
		}
		return ""
	}
	v.failures++
	if v.failures < hookFailures && !v.down {
		return ""
	}
	v.rests, v.trying = now.Add(hookRest), false
	if v.down {
		return ""
	}
	v.down = true
	if now.Sub(v.told) < hookNews {
		return ""
	}
	v.told, v.logged = now, true
	return "hook_down"
}

// verdict is what a hook answers.
type verdict struct {
	Action string  `json:"action"`
	Reason string  `json:"reason"`
	Body   *string `json:"body"`
}

func readVerdict(raw []byte, d *store.Draft) (*verdict, error) {
	v := &verdict{}
	if len(raw) > 0 {
		if err := unmarshal(raw, v); err != nil {
			return nil, errors.New("the answer is not the JSON expected")
		}
	}
	switch v.Action {
	case "":
		v.Action = "allow"
	case "allow", "hold", "reject":
	case "replace":
		empty := v.Body == nil || strings.TrimSpace(*v.Body) == ""
		poll := d.Extra != nil && d.Extra.Poll != nil // whose question it is
		if empty && (poll || len(d.Content) == 0 && len(d.Files) == 0) ||
			!empty && (len(*v.Body) > maxBody || strings.ContainsRune(*v.Body, 0)) {
			return nil, errors.New("the body to replace it with is not good")
		}
	default:
		return nil, errors.New("the action is none that is known")
	}
	return v, nil
}

// question is what a hook gets of a message.
type question struct {
	Event *store.Event `json:"event"`
	// User is the site's own id of who sends it, null for an anonymous one.
	User *string `json:"user"`
	// Private and Direct are of the room, as in what webhooks get.
	Private bool `json:"private,omitempty"`
	Direct  bool `json:"direct,omitempty"`
}

// ask has the hook of the board say what becomes of a message. It may replace the body of
// the draft.
func (s *Server) ask(ctx context.Context, q *request, h *directory.Hook, from *session.Participant, d *store.Draft) (cause string, err error) {
	if h.URL == "" {
		return "", nil
	}
	k := hookKey{q.key.Tenant, q.key.Board, h.URL}
	start := time.Now()
	state, result := s.hooks.begin(k, start)
	if state != nil {
		var v *verdict
		v, err = s.verdict(ctx, q, h, from, d)
		s.metrics.hookTime.Observe(time.Since(start))
		if news := s.hooks.end(state, err == nil, time.Now()); news != "" {
			s.hookNews(ctx, q.key, h, news, err)
		}
		if err == nil {
			s.metrics.hooked.Inc(v.Action)
			switch v.Action {
			case "hold":
				return causeHook, nil
			case "reject":
				return "", refuseText("rejected", hookWords(v.Reason))
			case "replace":
				d.Body = v.Body
			}
			return "", nil
		}
		s.Log.Debug("a hook did not answer", "board", q.key.Board, "error", err)
		result = "failed"
	}
	s.metrics.hooked.Inc(result)
	if h.OnFailure == directory.GuardHold {
		return causeHook, nil
	}
	return "", nil
}

func (s *Server) verdict(ctx context.Context, q *request, h *directory.Hook, from *session.Participant, d *store.Draft) (*verdict, error) {
	ctx, cancel := context.WithTimeout(ctx, h.Timeout())
	defer cancel()
	ask := question{Event: d.Preview(from)}
	ask.Private, ask.Direct = s.kindOf(ctx, q.key)
	if from.Kind == session.KindUser {
		ask.User = &from.Subject
	}
	raw, err := s.Webhooks.Ask(ctx, h.URL, h.Secret, q.key.Tenant, q.key.Board, q.key.Room, ask)
	if err != nil {
		return nil, err
	}
	return readVerdict(raw, d)
}

func (s *Server) hookNews(ctx context.Context, k store.RoomKey, h *directory.Hook, action string, why error) {
	detail := map[string]any{"node": s.hub.node}
	if why != nil {
		detail["error"], detail["on_failure"] = why.Error(), h.OnFailure
	}
	s.Log.Warn("the hook of a board", "board", k.Board, "is", action, "error", why)
	if err := s.Store.LogStaff(ctx, k.Tenant, store.StaffAction{Actor: "flux", Action: action, Board: k.Board, Detail: detail}); err != nil {
		s.Log.Warn("not in the staff log", "action", action, "error", err)
	}
}

// hookWords cleans up what a hook has the writer told.
func hookWords(reason string) string {
	reason = strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, reason))
	if reason == "" {
		return "the message is not accepted here"
	}
	if utf8.RuneCountInString(reason) > maxHookWords {
		reason = string([]rune(reason)[:maxHookWords])
	}
	return reason
}

// maxCaptchas is how many tokens of captchas are looked at at once.
const maxCaptchas = 64

// captcha asks the service whose widget the page showed. The two that are known, and
// others after them, take the same form.
func (s *Server) captcha(ctx context.Context, c *directory.Challenge, token string) error {
	select {
	case s.captchas <- struct{}{}:
		defer func() { <-s.captchas }()
	default:
		return limited("too many are proving it", time.Second)
	}
	raw, err := s.Webhooks.PostForm(ctx, c.VerifyURL, map[string][]string{"secret": {c.Secret}, "response": {token}})
	var out struct {
		Success bool     `json:"success"`
		Errors  []string `json:"error-codes"`
	}
	if err == nil {
		err = json.Unmarshal(raw, &out)
	}
	if err != nil {
		s.metrics.proofs.Inc("unavailable")
		s.Log.Warn("a captcha could not be verified", "url", c.VerifyURL, "error", err)
		return err
	}
	if !out.Success {
		// A wrong secret looks like a wrong token to the visitor, and staff cannot see it.
		s.Log.Debug("a captcha was refused", "errors", out.Errors)
		return refuseText("proof", "the captcha is not solved")
	}
	return nil
}
