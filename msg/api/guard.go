package api

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/lesomnus/flux/msg/admin"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/moderation"
	"github.com/lesomnus/flux/msg/ratelimit"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/msg/webhook"
)

// guardOf is what the board does against abuse: what the directory says, and over it
// what staff set.
func (s *Server) guardOf(ctx context.Context, b *directory.Board) (*directory.Guard, error) {
	set, err := s.Store.BoardGuard(ctx, b.Tenant, b.ID)
	if err != nil || set == nil {
		return &b.Guard, err
	}
	g := b.Guard
	if err := overlayGuard(&g, set); err != nil {
		// Only a server of another version could have written it.
		s.Log.Error("the guard of a board is not understood", "board", b.ID, "error", err)
		return &b.Guard, nil
	}
	return &g, nil
}

func overlayGuard(g *directory.Guard, set json.RawMessage) error {
	if err := json.Unmarshal(set, g); err != nil {
		return err
	}
	return g.Normalize()
}

// slowOf is how many seconds a participant waits between two messages in the room.
func slowOf(g *directory.Guard, r *store.Room) int {
	if r.SlowMode != nil {
		return *r.SlowMode
	}
	return g.SlowMode
}

type slowKey struct {
	room store.RoomKey
	who  string
}

func slowRate(seconds int) ratelimit.Rate {
	return ratelimit.Rate{N: min(seconds, 1), Per: time.Duration(seconds) * time.Second, Burst: 1}
}

func (s *Server) slowKey(q *request) slowKey { return slowKey{q.key, q.participant().ID} }

func (s *Server) tooSoon(reason, message string, wait time.Duration) error {
	s.metrics.refused.Inc(reason)
	e := limited(message, wait).(*apiError)
	e.Reason = reason
	return e
}

func (s *Server) slowed(wait time.Duration) error {
	return s.tooSoon("slow_mode", "the room is in slow mode", wait)
}

func (s *Server) overDaily(wait time.Duration) error {
	return s.tooSoon("daily", "you sent as many messages as you may today", wait)
}

// pace refuses a message that comes too soon, and takes nothing yet, since it may be
// refused for something else. [Server.paid] does when it is about to be stored.
func (s *Server) pace(q *request, g *directory.Guard, room *store.Room, typ string) error {
	if typ != store.TypeMessage || trusted(q.participant()) {
		return nil
	}
	if wait := s.limits.slow.Wait(s.slowKey(q), slowRate(slowOf(g, room))); wait > 0 {
		return s.slowed(wait)
	}
	if wait := s.limits.daily.wait(personOf(q.sess), g.DailyMessages, time.Now()); wait > 0 {
		return s.overDaily(wait)
	}
	return nil
}

func (s *Server) paid(q *request, g *directory.Guard, room *store.Room, typ string) error {
	if typ != store.TypeMessage || trusted(q.participant()) {
		return nil
	}
	if wait, ok := s.limits.slow.Allow(s.slowKey(q), slowRate(slowOf(g, room))); !ok {
		return s.slowed(wait)
	}
	if wait := s.limits.daily.take(personOf(q.sess), g.DailyMessages, time.Now()); wait > 0 {
		return s.overDaily(wait)
	}
	return nil
}

// slowFor is what `GET R` says of slow mode: the setting, and how long the caller has to
// wait for its next message, as far as this process knows.
func (s *Server) slowFor(ctx context.Context, q *request, room *store.Room) (seconds, wait int, err error) {
	g, err := s.guardOf(ctx, q.board)
	if err != nil {
		return 0, 0, err
	}
	seconds = slowOf(g, room)
	if seconds == 0 || q.participant() == nil {
		return seconds, 0, nil
	}
	in, err := s.admit(ctx, q)
	if err != nil || trusted(in.participant()) {
		return seconds, 0, nil // one who is refused hears of that elsewhere
	}
	left := s.limits.slow.Wait(s.slowKey(q), slowRate(seconds))
	return seconds, int((left + time.Second - 1) / time.Second), nil
}

// dailyCount counts what participants sent since midnight, UTC.
type dailyCount struct {
	mu  sync.Mutex
	day time.Time
	n   map[participantKey]int
}

// today is called with the lock. It is how long it is until tomorrow.
func (d *dailyCount) today(now time.Time) time.Duration {
	day := now.UTC().Truncate(24 * time.Hour)
	if d.n == nil || !day.Equal(d.day) || len(d.n) >= maxBuckets {
		d.day, d.n = day, map[participantKey]int{}
	}
	return day.Add(24 * time.Hour).Sub(now)
}

func (d *dailyCount) wait(k participantKey, limit int, now time.Time) time.Duration {
	if limit == 0 {
		return 0
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if left := d.today(now); d.n[k] >= limit {
		return left
	}
	return 0
}

func (d *dailyCount) take(k participantKey, limit int, now time.Time) time.Duration {
	if limit == 0 {
		return 0
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	left := d.today(now)
	if d.n[k] >= limit {
		return left
	}
	d.n[k]++
	return 0
}

// isNew reports whether the board takes the participant for a newcomer.
func (s *Server) isNew(ctx context.Context, q *request, n *directory.Newcomers) (bool, error) {
	p := q.participant()
	if n.Anonymous && p.Kind == session.KindAnon {
		return true, nil
	}
	if n.Minutes == 0 {
		return false, nil
	}
	at, known, err := s.Store.FirstSeen(ctx, q.key.Tenant, p.ID)
	return !known || time.Since(at) < time.Duration(n.Minutes)*time.Minute, err
}

// welcome is what becomes of a text for the sake of who is new here.
func (s *Server) welcome(ctx context.Context, q *request, n *directory.Newcomers, body string) (cause string, err error) {
	if !n.Anonymous && n.Minutes == 0 {
		return "", nil
	}
	action := n.Messages
	if n.Links != directory.GuardAllow && moderation.Links(body, 1) > 0 {
		action = n.Links
	}
	if action == directory.GuardAllow {
		return "", nil
	}
	if is, err := s.isNew(ctx, q, n); err != nil || !is {
		return "", err
	}
	if action == directory.GuardReject {
		return "", refuseText("newcomer_link", "you cannot send links yet")
	}
	return causeNewcomer, nil
}

const (
	// maxFloods is how many texts are remembered, and minFlood of how many letters and
	// digits one is that is looked at: many people say "thanks".
	maxFloods = 10_000
	minFlood  = 10
)

type floodKey struct {
	room store.RoomKey
	text [sha256.Size]byte
}

type floodText struct {
	until time.Time
	// who sent it, up to as many as it takes.
	who []string
}

// floods notices a text that several participants send to a room.
type floods struct {
	mu sync.Mutex
	m  map[floodKey]*floodText
}

// core is what is left of a text when nothing but its letters and digits count.
func core(text string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			return r
		}
		return -1
	}, moderation.Normalize(text))
}

// add reports whether the text is a flood, with this participant.
func (f *floods) add(room store.RoomKey, who, text string, rule directory.Flood, now time.Time) bool {
	if rule.Writers == 0 {
		return false
	}
	text = core(text)
	if utf8.RuneCountInString(text) < minFlood {
		return false
	}
	k := floodKey{room, sha256.Sum256([]byte(text))}
	f.mu.Lock()
	defer f.mu.Unlock()
	t := f.m[k]
	if t == nil || !now.Before(t.until) {
		if t == nil && len(f.m) >= maxFloods {
			f.sweep(now)
		}
		if f.m == nil {
			f.m = map[floodKey]*floodText{}
		}
		t = &floodText{until: now.Add(time.Duration(rule.Seconds) * time.Second)}
		f.m[k] = t
	}
	if len(t.who) < rule.Writers && !slices.Contains(t.who, who) {
		t.who = append(t.who, who)
	}
	if len(t.who) < rule.Writers {
		return false
	}
	t.until = now.Add(time.Duration(rule.Seconds) * time.Second) // for as long as it goes on
	return true
}

// sweep forgets what is over, and all when that is not enough to be worth it.
func (f *floods) sweep(now time.Time) {
	for k, t := range f.m {
		if !now.Before(t.until) {
			delete(f.m, k)
		}
	}
	if len(f.m) > maxFloods/2 {
		f.m = nil
	}
}

// guardView is a guard as staff read it, without its secrets.
type guardView struct {
	directory.Guard
	Challenge challengeView `json:"challenge"`
	Hook      hookView      `json:"hook"`
}

type (
	challengeView struct {
		directory.Challenge
		Secret    *struct{} `json:"secret,omitempty"` // hides that of the setting
		HasSecret bool      `json:"has_secret"`
	}
	hookView struct {
		directory.Hook
		Secret    *string `json:"secret,omitempty"` // only of one that was just made
		HasSecret bool    `json:"has_secret"`
		// Down says that this server does not ask for now, since it had no good answers.
		Down bool `json:"down"`
	}
)

func (s *Server) viewGuard(ctx context.Context, b *directory.Board, made *string) (any, error) {
	g, err := s.guardOf(ctx, b)
	if err != nil {
		return nil, err
	}
	set, err := s.Store.BoardGuard(ctx, b.Tenant, b.ID)
	if err != nil {
		return nil, err
	}
	fields := map[string]json.RawMessage{}
	if set != nil {
		if err := json.Unmarshal(set, &fields); err != nil {
			return nil, err
		}
	}
	names := make([]string, 0, len(fields))
	for name := range fields {
		names = append(names, name)
	}
	slices.Sort(names)
	return map[string]any{
		"set": names,
		"guard": guardView{
			Guard:     *g,
			Challenge: challengeView{Challenge: g.Challenge, HasSecret: g.Challenge.Secret != ""},
			Hook: hookView{
				Hook: g.Hook, Secret: made, HasSecret: g.Hook.Secret != "",
				Down: s.hooks.isDown(hookKey{b.Tenant, b.ID, g.Hook.URL}),
			},
		},
	}, nil
}

func (s *Server) adminGuard(ctx context.Context, c *staffCall) (any, error) {
	return s.viewGuard(ctx, c.board, nil)
}

func (s *Server) adminSetGuard(ctx context.Context, c *staffCall) (any, error) {
	// Each setting is replaced as a whole.
	body := map[string]json.RawMessage{}
	if err := c.decode(&body); err != nil {
		return nil, err
	}
	var made *string
	set := map[string]json.RawMessage{}
	for name, raw := range body {
		if string(raw) == "null" {
			set[name] = nil
			continue
		}
		var err error
		switch name {
		case "slow_mode", "daily_messages":
			set[name], err = reencode[int](raw, nil)
		case "newcomers":
			set[name], err = reencode[directory.Newcomers](raw, nil)
		case "flood":
			set[name], err = reencode[directory.Flood](raw, nil)
		case "challenge":
			set[name], err = reencode(raw, func(v *directory.Challenge) error {
				if v.VerifyURL == "" {
					return nil
				}
				return s.checkURL(v.VerifyURL)
			})
		case "hook":
			set[name], err = reencode(raw, func(v *directory.Hook) error {
				if v.URL == "" {
					return nil
				}
				return s.checkURL(v.URL)
			})
		default:
			return nil, refuse("invalid", "no such setting: "+name)
		}
		if err != nil {
			return nil, err
		}
	}
	if len(set) == 0 {
		return nil, refuse("invalid", "nothing to change: give slow_mode, daily_messages, newcomers, flood, challenge or hook")
	}

	detail := map[string]any{}
	err := s.Store.SetGuard(ctx, c.tenant, c.board.ID, c.caller.String(), detail, func(now map[string]json.RawMessage) error {
		// A secret that is not given stays, wherever the one before came from.
		before := c.board.Guard
		raw, _ := json.Marshal(now)
		if err := overlayGuard(&before, raw); err != nil {
			before = c.board.Guard
		}
		for name, v := range set {
			if v == nil {
				delete(now, name)
				detail[name] = nil
				continue
			}
			switch name {
			case "challenge":
				var ch directory.Challenge
				_ = json.Unmarshal(v, &ch)
				// It is sent to whatever verify_url says, so it stays only for the same.
				if filled := (directory.Guard{Challenge: ch}); ch.Secret == "" {
					_ = filled.Normalize()
					if filled.Challenge.VerifyURL == before.Challenge.VerifyURL {
						ch.Secret = before.Challenge.Secret
					}
				}
				v, _ = json.Marshal(ch)
				ch.Secret = ""
				detail[name] = ch
			case "hook":
				var h directory.Hook
				_ = json.Unmarshal(v, &h)
				h.Secret = cmp.Or(h.Secret, before.Hook.Secret)
				if h.Secret == "" && h.URL != "" {
					h.Secret = webhook.NewSecret()
					made = &h.Secret
				}
				v, _ = json.Marshal(h)
				shown := h
				shown.Secret = ""
				detail[name] = shown
			default:
				detail[name] = v
			}
			now[name] = v
		}
		after := c.board.Guard
		raw, err := json.Marshal(now)
		if err != nil {
			return err
		}
		if err := overlayGuard(&after, raw); err != nil {
			return refuse("invalid", err.Error())
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.hub.tellControl(ctx, signal{Kind: signalGuard, Tenant: c.tenant, Board: c.board.ID}, nil)
	return s.viewGuard(ctx, c.board, made)
}

func (s *Server) checkURL(raw string) error {
	if err := s.Webhooks.CheckURL(raw); err != nil {
		return refuse("invalid", err.Error())
	}
	return nil
}

// reencode reads a setting and writes what was understood of it.
func reencode[T any](raw json.RawMessage, check func(*T) error) (json.RawMessage, error) {
	var v T
	if err := unmarshal(raw, &v); err != nil {
		return nil, err
	}
	if check != nil {
		if err := check(&v); err != nil {
			return nil, err
		}
	}
	return json.Marshal(v)
}

func (s *Server) guardRoutes(staff func(pattern string, role admin.Role, h staffFunc), person func(pattern string, role admin.Role, h staffFunc)) {
	staff("GET /v1/admin/boards/{board}/guard", admin.RoleModerator, s.adminGuard)
	staff("PATCH /v1/admin/boards/{board}/guard", admin.RoleAdmin, s.adminSetGuard)
	person("POST /v1/admin/tenants/{tenant}/participants/{participant}/purge", admin.RoleModerator, s.adminPurgeBy)
}
