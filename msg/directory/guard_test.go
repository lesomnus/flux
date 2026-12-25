package directory

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestGuard(t *testing.T) {
	path := filepath.Join(t.TempDir(), "d.yaml")
	of := func(guard string) (*Board, error) {
		write(t, path, base+"    guard: "+guard+"\n")
		f, err := OpenFile(path)
		if err != nil {
			return nil, err
		}
		return f.Board(t.Context(), "notes")
	}
	b, err := of(`{ slow_mode: 5, newcomers: { minutes: 10 }, flood: { writers: 3 }, challenge: { kind: pow },
      hook: { url: "https://example.com", secret: 0123456789abcdef } }`)
	if err != nil {
		t.Fatal(err)
	}
	g := b.Guard
	if g.SlowMode != 5 || g.Newcomers.Links != GuardReject || g.Newcomers.Messages != GuardAllow || g.Flood.Seconds == 0 ||
		g.Challenge.Difficulty != DefaultDifficulty || g.Hook.OnFailure != GuardAllow || g.Hook.TimeoutMS != DefaultHookTimeout {
		t.Errorf("%+v", g)
	}
	for _, bad := range []string{
		`{ slow_mode: -1 }`, `{ slow_mode: 21601 }`, `{ daily_messages: -1 }`, `{ flood: { writers: 1 } }`, `{ flood: { writers: 3, seconds: 9999 } }`,
		`{ newcomers: { minutes: -1 } }`, `{ newcomers: { links: maybe } }`, `{ challenge: { kind: x } }`, `{ challenge: { kind: pow, difficulty: 25 } }`,
		`{ challenge: { kind: captcha, provider: other, site_key: a, secret: b } }`, `{ hook: { url: "https://example.com", secret: 0123456789abcdef, timeout_ms: 3001 } }`,
		`{ hook: { url: "https://example.com" } }`, `{ unknown: 1 }`,
	} {
		if _, err := of(bad); err == nil {
			t.Error("taken:", strings.TrimSpace(bad))
		}
	}
}
