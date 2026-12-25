package directory

import (
	"errors"
	"fmt"
	"net/url"
	"time"
)

const (
	// MaxSlowMode is the longest that one may have to wait between two messages.
	MaxSlowMode = 6 * 60 * 60
	// DefaultDifficulty is of a puzzle, in bits. Each one more doubles the work.
	DefaultDifficulty = 18
	MaxDifficulty     = 24

	DefaultHookTimeout = 800
	MaxHookTimeout     = 3000

	maxFloodWriters = 20
	maxFloodSeconds = 3600
)

// Guard is what a board does against abuse. The zero value does nothing. Staff may set
// each of its fields over /v1/admin as well, which wins over what the directory says.
type Guard struct {
	// SlowMode is how many seconds a participant waits between two messages in a room.
	SlowMode int `json:"slow_mode" yaml:"slow_mode"`
	// DailyMessages is how many messages a participant may send in a day; 0 is any number.
	DailyMessages int       `json:"daily_messages" yaml:"daily_messages"`
	Newcomers     Newcomers `json:"newcomers" yaml:"newcomers"`
	Flood         Flood     `json:"flood" yaml:"flood"`
	Challenge     Challenge `json:"challenge" yaml:"challenge"`
	Hook          Hook      `json:"hook" yaml:"hook"`
}

// What is done with a message that is not refused or taken as it is.
const (
	GuardAllow  = "allow"
	GuardHold   = "hold"
	GuardReject = "reject"
)

// Newcomers says who is one, and what they may not do yet.
type Newcomers struct {
	// Minutes is for how long after their first message somebody is a newcomer.
	Minutes int `json:"minutes" yaml:"minutes"`
	// Anonymous has every anonymous participant be one for good.
	Anonymous bool `json:"anonymous" yaml:"anonymous"`
	// Links is what becomes of a message with a link: reject, hold or allow.
	Links string `json:"links" yaml:"links"`
	// Messages is what becomes of the others: allow or hold.
	Messages string `json:"messages" yaml:"messages"`
}

// Flood holds a text that several participants send to a room within some seconds.
type Flood struct {
	// Writers is with how many of them it begins; 0 is never.
	Writers int `json:"writers" yaml:"writers"`
	Seconds int `json:"seconds" yaml:"seconds"`
}

// Kinds of a [Challenge].
const (
	ChallengeNone    = "none"
	ChallengePoW     = "pow"
	ChallengeCaptcha = "captcha"
)

// captchas are the verify URLs of those that are known by name.
var captchas = map[string]string{
	"turnstile": "https://challenges.cloudflare.com/turnstile/v0/siteverify",
	"hcaptcha":  "https://api.hcaptcha.com/siteverify",
}

// Challenge is what an anonymous session has to prove before it writes.
type Challenge struct {
	Kind string `json:"kind" yaml:"kind"`
	// Difficulty is of the puzzle of [ChallengePoW], in bits.
	Difficulty int `json:"difficulty" yaml:"difficulty"`
	// Provider tells the page which widget to show.
	Provider  string `json:"provider" yaml:"provider"`
	VerifyURL string `json:"verify_url" yaml:"verify_url"`
	SiteKey   string `json:"site_key" yaml:"site_key"`
	Secret    string `json:"secret,omitempty" yaml:"secret"`
	// SecretFile is only of a [File], which reads it into Secret.
	SecretFile string `json:"-" yaml:"secret_file"`
}

// Hook is asked about each message before it is stored.
type Hook struct {
	URL string `json:"url" yaml:"url"`
	// Secret signs the questions as those of webhooks are.
	Secret string `json:"secret,omitempty" yaml:"secret"`
	// SecretFile is as that of [Challenge].
	SecretFile string `json:"-" yaml:"secret_file"`
	TimeoutMS  int    `json:"timeout_ms" yaml:"timeout_ms"`
	// OnFailure is what to do without an answer: allow or hold.
	OnFailure string `json:"on_failure" yaml:"on_failure"`
}

func (h *Hook) Timeout() time.Duration { return time.Duration(h.TimeoutMS) * time.Millisecond }

// Normalize fills the defaults in and checks the rest.
func (g *Guard) Normalize() error {
	n, f, c, h := &g.Newcomers, &g.Flood, &g.Challenge, &g.Hook
	def(&n.Links, GuardReject)
	def(&n.Messages, GuardAllow)
	def(&c.Kind, ChallengeNone)
	def(&h.OnFailure, GuardAllow)
	if f.Seconds == 0 {
		f.Seconds = 60
	}
	if c.Difficulty == 0 {
		c.Difficulty = DefaultDifficulty
	}
	if c.VerifyURL == "" {
		c.VerifyURL = captchas[c.Provider]
	}
	if h.TimeoutMS == 0 {
		h.TimeoutMS = DefaultHookTimeout
	}
	switch {
	case g.SlowMode < 0 || g.SlowMode > MaxSlowMode:
		return fmt.Errorf("slow_mode is 0 to %d seconds", MaxSlowMode)
	case g.DailyMessages < 0:
		return errors.New("daily_messages is negative")
	case n.Minutes < 0 || n.Minutes > 365*24*60:
		return errors.New("newcomers.minutes is 0 to a year")
	case n.Links != GuardAllow && n.Links != GuardHold && n.Links != GuardReject:
		return errors.New("newcomers.links is allow, hold or reject")
	case n.Messages != GuardAllow && n.Messages != GuardHold:
		return errors.New("newcomers.messages is allow or hold")
	case f.Writers < 0 || f.Writers == 1 || f.Writers > maxFloodWriters:
		return fmt.Errorf("flood.writers is 2 to %d, or 0", maxFloodWriters)
	case f.Seconds < 1 || f.Seconds > maxFloodSeconds:
		return fmt.Errorf("flood.seconds is 1 to %d", maxFloodSeconds)
	case c.Kind != ChallengeNone && c.Kind != ChallengePoW && c.Kind != ChallengeCaptcha:
		return errors.New("challenge.kind is none, pow or captcha")
	case c.Difficulty < 1 || c.Difficulty > MaxDifficulty:
		return fmt.Errorf("challenge.difficulty is 1 to %d", MaxDifficulty)
	case c.Kind == ChallengeCaptcha && (c.Secret == "" || c.SiteKey == ""):
		return errors.New("a captcha needs challenge.secret and challenge.site_key")
	case c.Kind == ChallengeCaptcha && !isURL(c.VerifyURL):
		return errors.New("challenge.verify_url is not a URL, and the provider is none that flux knows")
	case h.URL != "" && !isURL(h.URL):
		return errors.New("hook.url is not a URL")
	case h.URL != "" && len(h.Secret) < 16:
		return errors.New("hook.secret is 16 bytes or more")
	case h.TimeoutMS < 50 || h.TimeoutMS > MaxHookTimeout:
		return fmt.Errorf("hook.timeout_ms is 50 to %d", MaxHookTimeout)
	case h.OnFailure != GuardAllow && h.OnFailure != GuardHold:
		return errors.New("hook.on_failure is allow or hold")
	}
	return nil
}

func isURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && (u.Scheme == "https" || u.Scheme == "http") && u.Hostname() != ""
}
