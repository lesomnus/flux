package directory

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/lesomnus/flux/msg/ratelimit"
)

const base = `
tenants:
  - id: acme
    secret: 0123456789abcdef
boards:
  - id: talk
    tenant: acme
    preset: chat
    origins: ["https://Example.com"]
    retention: { max_age: 720h, max_events: 10 }
    features: { presence: false, room_list: true }
  - id: notes
    tenant: acme
`

func write(t *testing.T, path, s string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(s), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "d.yaml")
	write(t, path, base)
	f, err := OpenFile(path)
	if err != nil {
		t.Fatal(err)
	}
	b, err := f.Board(t.Context(), "talk")
	if err != nil {
		t.Fatal(err)
	}
	if !b.Features.Typing || b.Features.Presence || !b.Features.RoomList || b.Write != AccessAnyone || b.Retention.MaxAge != 720*time.Hour {
		t.Errorf("unexpected board: %+v", b)
	}
	if !b.AllowsOrigin("https://example.com") || b.AllowsOrigin("https://evil.com") || !b.AllowsOrigin("") {
		t.Error("origins")
	}
	if _, err := f.Board(t.Context(), "nope"); !errors.Is(err, ErrNotFound) {
		t.Errorf("want not found, got %v", err)
	}

	// A broken file keeps the last good one.
	write(t, path, "boards: [")
	if _, err := f.Reload(); err == nil {
		t.Error("broken file accepted")
	}
	if _, err := f.Board(t.Context(), "talk"); err != nil {
		t.Error(err)
	}
	write(t, path, base+"  - { id: late, tenant: acme }\n")
	if changed, err := f.Reload(); err != nil || !changed {
		t.Fatal(changed, err)
	}
	if _, err := f.Board(t.Context(), "late"); err != nil {
		t.Error(err)
	}
}

func TestFileRefuses(t *testing.T) {
	for name, s := range map[string]string{
		"typo":           "tenant: []",
		"unknown tenant": "boards: [{id: a, tenant: x}]",
		"bad access":     base + "  - {id: x, tenant: acme, write: nobody}",
		"twice":          base + "  - {id: talk, tenant: acme}",
		"bad pin":        base + "  - {id: x, tenant: acme, pin: anyone}",
		"not to write":   base + "  - {id: x, tenant: acme, write: moderators}",
		"bad rate":       base + "  - {id: x, tenant: acme, limits: {room: fast}}",
		"bad origin":     base + "  - {id: x, tenant: acme, origins: [example.com]}",
	} {
		if _, err := parse([]byte(s)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestUserIDs(t *testing.T) {
	s, err := parse([]byte(base + "  - {id: shown, tenant: acme, user_ids: true}\n"))
	if err != nil {
		t.Fatal(err)
	}
	if !s.boards["shown"].UserIDs || s.boards["talk"].UserIDs {
		t.Error("the ids of users are shown where the board says so, and nowhere else")
	}

	c := serveControl(t)
	if b, err := c.remote(RemoteOptions{}).Board(t.Context(), boardID); err != nil || b.UserIDs {
		t.Errorf("a control plane that says nothing: %+v %v", b, err)
	}
	c.board["userIds"] = true
	if b, err := c.remote(RemoteOptions{}).Board(t.Context(), boardID); err != nil || !b.UserIDs {
		t.Errorf("%+v %v", b, err)
	}
}

func TestFormat(t *testing.T) {
	s, err := parse([]byte(base + `
  - {id: unsaid, tenant: acme}
  - {id: other, tenant: acme, render: {previews: 1}}
  - {id: empty, tenant: acme, render: {format: ""}}
  - {id: plain, tenant: acme, render: {format: plain}}
`))
	if err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]Format{"unsaid": FormatMarkdown, "other": FormatMarkdown, "empty": FormatMarkdown, "plain": FormatPlain} {
		if c := s.boards[id].Render; c.Format != want || c.Images {
			t.Errorf("%s: %+v", id, c)
		}
	}
}

// `content` is what `render` was called before v0.1.0.
func TestRenderByItsOldName(t *testing.T) {
	s, err := parse([]byte(base + `
  - {id: old, tenant: acme, content: {format: plain, polls: users}}
  - {id: new, tenant: acme, render: {format: plain, polls: users}}
`))
	if err != nil {
		t.Fatal(err)
	}
	if o, n := s.boards["old"].Render, s.boards["new"].Render; o.Format != FormatPlain || o.Polls != AccessUsers || !reflect.DeepEqual(o, n) {
		t.Errorf("%+v, and by its new name %+v", o, n)
	}
	_, err = parse([]byte(base + `
  - {id: both, tenant: acme, content: {previews: 1}, render: {previews: 1}}
`))
	if err == nil || !strings.Contains(err.Error(), `"both"`) || !strings.Contains(err.Error(), "render") || !strings.Contains(err.Error(), "content") {
		t.Error(err)
	}
	if _, err = parse([]byte(base + `
  - {id: odd, tenant: acme, content: {format: html}}
`)); err == nil {
		t.Error("the old name is not looked at")
	}
}

func TestLimits(t *testing.T) {
	s, err := parse([]byte(base + `
  - {id: plain, tenant: acme}
  - {id: tuned, tenant: acme, limits: {participant: 5/s:7, room: off}}
`))
	if err != nil {
		t.Fatal(err)
	}
	if l := s.boards["plain"].Limits; l.Participant != DefaultParticipantRate || l.Room != DefaultRoomRate {
		t.Errorf("%+v", l)
	}
	if l := s.boards["tuned"].Limits; l.Participant != ratelimit.MustParse("5/s:7") || l.Room != ratelimit.Off {
		t.Errorf("%+v", l)
	}
}

func TestKeys(t *testing.T) {
	ed, _, _ := ed25519.GenerateKey(rand.Reader)
	ec, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	point, _ := ec.PublicKey.Bytes()
	der, _ := x509.MarshalPKIXPublicKey(ed)
	spki := strings.ReplaceAll(string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})), "\n", "\n          ")
	b64 := base64.RawURLEncoding.EncodeToString

	doc := func(alg, body string) string {
		return fmt.Sprintf("tenants:\n  - id: a\n    secret: 0123456789abcdef\n    keys:\n      - kid: k\n        alg: %s\n        %s\n", alg, body)
	}
	good := map[string]string{
		"pem": doc("EdDSA", "public_key: |\n          "+spki),
		"okp": doc("EdDSA", "jwk: {kty: OKP, crv: Ed25519, x: "+b64(ed)+"}"),
		"ec":  doc("ES256", "jwk: {kty: EC, crv: P-256, x: "+b64(point[1:33])+", y: "+b64(point[33:])+"}"),
		"hs":  doc("HS256", "secret: "+strings.Repeat("s", 32)),
	}
	for name, s := range good {
		if _, err := parse([]byte(s)); err != nil {
			t.Errorf("%s: %v\n%s", name, err, s)
		}
	}
	bad := map[string]string{
		"alg does not fit": doc("HS256", "jwk: {kty: OKP, crv: Ed25519, x: "+b64(ed)+"}"),
		"alg none":         doc("none", "secret: "+strings.Repeat("s", 32)),
		"short secret":     doc("HS256", "secret: short"),
		"off curve":        doc("ES256", "jwk: {kty: EC, crv: P-256, x: "+b64(point[1:33])+", y: "+b64(point[1:33])+"}"),
	}
	for name, s := range bad {
		if _, err := parse([]byte(s)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestPin(t *testing.T) {
	s, err := parse([]byte(base + "  - {id: staffed, tenant: acme, pin: moderators}\n  - {id: said, tenant: acme, pin: writers}\n"))
	if err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]Access{"notes": AccessWriters, "said": AccessWriters, "staffed": AccessModerators} {
		if got := s.boards[id].Pin; got != want {
			t.Errorf("%s: %q", id, got)
		}
	}
}

func TestBoardsOfAKey(t *testing.T) {
	const doc = "tenants:\n  - id: a\n    secret: 0123456789abcdef\n    keys:\n      - kid: k\n        alg: HS256\n        secret: 01234567890123456789012345678901\n        %s\n"
	for boards, want := range map[string][2]string{ // what is covered, and what is not
		"":                              {"poster poster-a other", ""},
		"boards: [poster]":              {"poster", "poster-a poste other"},
		"boards: [poster-*, helpdesk]":  {"poster-a poster- helpdesk", "poster helpdesk-2 other"},
		"boards:\n          - poster-*": {"poster-a", "poster"},
	} {
		s, err := parse(fmt.Appendf(nil, doc, boards))
		if err != nil {
			t.Fatal(boards, err)
		}
		for i, ids := range want {
			for _, id := range strings.Fields(ids) {
				if s.keys["k"].Covers(id) != (i == 0) {
					t.Errorf("%q: %s", boards, id)
				}
			}
		}
	}
	// None of them may be taken for a key of all boards.
	for _, boards := range []string{"boards:", "boards: []", "boards: ~", `boards: [""]`, `boards: ["*"]`, `boards: ["a*b"]`, `boards: ["a**"]`, "boards: [a b]", "boards: {a: b}"} {
		if _, err := parse(fmt.Appendf(nil, doc, boards)); err == nil {
			t.Errorf("%q: accepted", boards)
		}
	}
}

func TestModeration(t *testing.T) {
	const doc = "tenants: [{id: t, secret: 0123456789abcdef}]\nboards: [{id: b, tenant: t, moderation: {%s}}]\n"
	s, err := parse(fmt.Appendf(nil, doc, `mode: hold_links, reports: "off", hide_after: 3, max_links: 2, repeat: "3/m:3"`))
	if err != nil {
		t.Fatal(err)
	}
	if m := s.boards["b"].Moderation; m.Mode != ModerateLinks || m.Reports != ReportsOff || m.HideAfter != 3 || m.MaxLinks != 2 || m.Repeat.N != 3 {
		t.Errorf("%+v", m)
	}
	if s, err = parse(fmt.Appendf(nil, doc, "")); err != nil {
		t.Fatal(err)
	}
	if m := s.boards["b"].Moderation; m.Mode != ModerateNone || m.Reports != AccessAnyone || m.HideAfter != 0 || !m.Repeat.Unlimited() {
		t.Errorf("%+v", m)
	}
	for _, bad := range []string{"mode: x", "reports: writers", "hide_after: -1", "repeat: x", "x: 1"} {
		if _, err := parse(fmt.Appendf(nil, doc, bad)); err == nil {
			t.Errorf("%s is taken", bad)
		}
	}
}

func TestPresenceList(t *testing.T) {
	path := filepath.Join(t.TempDir(), "d.yaml")
	write(t, path, base+"    presence: { list: required }\n    features: { presence: false }\n")
	f, err := OpenFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := f.Board(t.Context(), "notes"); b.Presence.List != PresenceListRequired || !b.Features.Presence {
		t.Errorf("%+v", b) // the list brings the count
	}
	if b, _ := f.Board(t.Context(), "talk"); b.Presence.List != PresenceListOff || b.Features.Presence {
		t.Errorf("%+v", b)
	}
	write(t, path, base+"    presence: { list: sometimes }\n")
	if _, err := f.Reload(); err == nil || !strings.Contains(err.Error(), "presence.list") {
		t.Error(err)
	}
}
