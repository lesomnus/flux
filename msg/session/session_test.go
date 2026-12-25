package session

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/lesomnus/flux/msg/directory"
)

type fakeDir struct {
	keys map[string]*directory.Key
	down bool
}

func (d fakeDir) Board(context.Context, string) (*directory.Board, error) {
	return nil, directory.ErrNotFound
}

func (d fakeDir) Tenant(_ context.Context, id string) (*directory.Tenant, error) {
	return &directory.Tenant{ID: id, Secret: []byte("secret of " + id)}, nil
}

func (d fakeDir) Key(_ context.Context, kid string) (*directory.Key, error) {
	if d.down {
		return nil, directory.ErrUnavailable
	}
	if k := d.keys[kid]; k != nil {
		return k, nil
	}
	return nil, directory.ErrNotFound
}

func board(id string, a directory.Anonymity) *directory.Board {
	b := &directory.Board{ID: id, Tenant: "acme", Anonymity: a}
	if err := b.Normalize(); err != nil {
		panic(err)
	}
	return b
}

func issuer1(t *testing.T, d directory.Directory, secrets string) *Issuer {
	t.Helper()
	ss, err := ParseSecrets(secrets)
	if err != nil {
		t.Fatal(err)
	}
	i, err := NewIssuer(d, ss, 0)
	if err != nil {
		t.Fatal(err)
	}
	return i
}

var (
	secretA = "a:" + strings.Repeat("a", 32)
	secretB = "b:" + strings.Repeat("b", 32)
)

func TestAnonymity(t *testing.T) {
	i := issuer1(t, fakeDir{}, secretA)
	open := func(b *directory.Board, seed string) *Participant {
		t.Helper()
		_, s, err := i.Open(t.Context(), b, OpenRequest{Seed: seed})
		if err != nil {
			t.Fatal(err)
		}
		if s.CanWrite != (s.Participant != nil) {
			t.Error("can_write")
		}
		return s.Participant
	}

	p := open(board("x", directory.AnonymityBoard), "seed")
	h := hmac.New(sha256.New, []byte("secret of acme"))
	h.Write([]byte("x\x00seed"))
	if p.Subject != hex.EncodeToString(h.Sum(nil)) {
		t.Error("subject is not what the protocol says")
	}
	if !regexp.MustCompile(`^p_[a-z2-7]{26}$`).MatchString(p.ID) || !regexp.MustCompile(`^anon-[0-9a-f]{4}$`).MatchString(p.Name) {
		t.Errorf("%+v", p)
	}
	if p.ID != open(board("x", directory.AnonymityBoard), "seed").ID {
		t.Error("the same seed is somebody else")
	}
	if p.ID == open(board("y", directory.AnonymityBoard), "seed").ID {
		t.Error("the same on two boards")
	}
	if open(board("x", directory.AnonymityTenant), "seed").ID != open(board("y", directory.AnonymityTenant), "seed").ID {
		t.Error("tenant scope differs between boards")
	}
	if open(board("x", directory.AnonymitySession), "seed").ID == open(board("x", directory.AnonymitySession), "seed").ID {
		t.Error("session scope repeats")
	}
	if open(board("x", directory.AnonymitySession), "") == nil {
		t.Error("session scope needs no seed")
	}
	if open(board("x", directory.AnonymityOff), "seed") != nil || open(board("x", directory.AnonymityBoard), "") != nil {
		t.Error("a reader got a participant")
	}
}

func TestRotation(t *testing.T) {
	b := board("x", directory.AnonymityBoard)
	old, _, err := issuer1(t, fakeDir{}, secretA).Open(t.Context(), b, OpenRequest{Seed: "s", Name: " Kim\x00\n"})
	if err != nil {
		t.Fatal(err)
	}
	s, err := issuer1(t, fakeDir{}, secretB+","+secretA).Verify(old)
	if err != nil {
		t.Fatal(err)
	}
	if s.Participant.Name != "Kim" || s.Board != "x" || s.Tenant != "acme" {
		t.Errorf("%+v", s)
	}
	if _, err := issuer1(t, fakeDir{}, secretB).Verify(old); !errors.Is(err, ErrUnauthenticated) {
		t.Errorf("retired secret accepted: %v", err)
	}
}

func TestUserToken(t *testing.T) {
	edPub, ed, _ := ed25519.GenerateKey(rand.Reader)
	ec, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	rs, _ := rsa.GenerateKey(rand.Reader, 2048)
	hs := []byte(strings.Repeat("h", 32))
	key := func(id, tenant, alg string, pub crypto.PublicKey) *directory.Key {
		k := &directory.Key{ID: id, Tenant: tenant, Alg: alg, Public: pub}
		if err := k.Validate(); err != nil {
			t.Fatal(err)
		}
		return k
	}
	dir := fakeDir{keys: map[string]*directory.Key{
		"ed": key("ed", "acme", "EdDSA", edPub), "ec": key("ec", "acme", "ES256", &ec.PublicKey),
		"rs": key("rs", "acme", "RS256", &rs.PublicKey), "hs": key("hs", "acme", "HS256", hs),
		"other": key("other", "umbrella", "HS256", hs),
	}}
	i := issuer1(t, dir, secretA)
	b := board("x", directory.AnonymityOff)

	sign := func(m jwt.SigningMethod, kid string, key any, c jwt.MapClaims) string {
		tok := jwt.NewWithClaims(m, c)
		tok.Header["kid"] = kid
		s, err := tok.SignedString(key)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	claims := func(kv ...any) jwt.MapClaims {
		c := jwt.MapClaims{"sub": "u1", "exp": time.Now().Add(time.Minute).Unix(), "name": "Lee", "roles": []string{"moderator", "root"}, "tenant": "umbrella"}
		for n := 0; n < len(kv); n += 2 {
			if kv[n+1] == nil {
				delete(c, kv[n].(string))
			} else {
				c[kv[n].(string)] = kv[n+1]
			}
		}
		return c
	}

	ids := map[string]bool{}
	for _, tok := range []string{
		sign(jwt.SigningMethodEdDSA, "ed", ed, claims()),
		sign(jwt.SigningMethodES256, "ec", ec, claims("board", "x")),
		sign(jwt.SigningMethodRS256, "rs", rs, claims()),
		sign(jwt.SigningMethodHS256, "hs", hs, claims()),
	} {
		_, s, err := i.Open(t.Context(), b, OpenRequest{UserToken: tok, Seed: "ignored", Name: "ignored"})
		if err != nil {
			t.Fatal(err)
		}
		p := s.Participant
		if p.Kind != KindUser || p.Name != "Lee" || len(p.Roles) != 1 || p.Roles[0] != RoleModerator || s.Tenant != "acme" {
			t.Errorf("%+v", p)
		}
		ids[p.ID] = true
	}
	if len(ids) != 1 {
		t.Error("one sub is several participants")
	}

	for name, tt := range map[string]struct {
		tok  string
		want error
	}{
		"unknown kid":    {sign(jwt.SigningMethodHS256, "nope", hs, claims()), ErrUnauthenticated},
		"public as hmac": {sign(jwt.SigningMethodHS256, "ed", []byte(edPub), claims()), ErrUnauthenticated},
		"no exp":         {sign(jwt.SigningMethodHS256, "hs", hs, claims("exp", nil)), ErrUnauthenticated},
		"expired":        {sign(jwt.SigningMethodHS256, "hs", hs, claims("exp", time.Now().Add(-time.Hour).Unix())), ErrUnauthenticated},
		"no sub":         {sign(jwt.SigningMethodHS256, "hs", hs, claims("sub", nil)), ErrUnauthenticated},
		"none":           {sign(jwt.SigningMethodNone, "hs", jwt.UnsafeAllowNoneSignatureType, claims()), ErrUnauthenticated},
		"another board":  {sign(jwt.SigningMethodHS256, "hs", hs, claims("board", "y")), ErrForbidden},
		"another tenant": {sign(jwt.SigningMethodHS256, "other", hs, claims()), ErrForbidden},
		"not a jwt":      {"xxx", ErrUnauthenticated},
	} {
		if _, _, err := i.Open(t.Context(), b, OpenRequest{UserToken: tt.tok}); !errors.Is(err, tt.want) {
			t.Errorf("%s: want %v, got %v", name, tt.want, err)
		}
	}

	dir.down = true
	_, _, err := issuer1(t, dir, secretA).Open(t.Context(), b, OpenRequest{UserToken: sign(jwt.SigningMethodHS256, "hs", hs, claims())})
	if !errors.Is(err, directory.ErrUnavailable) {
		t.Errorf("an outage must not look like a refusal: %v", err)
	}
}

func TestDisplayName(t *testing.T) {
	made := displayName("", KindAnon, "p_x")
	for name, want := range map[string]string{
		" Lee ": "Lee", "a\x00b\nc": "abc", "이름": "이름", "می\u200cخواهم": "می\u200cخواهم", "👩\u200d💻": "👩\u200d💻", "é": "é",
		"\u202egnp.exe": "gnp.exe", "\u2066a\u2069": "a", "a\u2028b": "ab",
		"\u200b": made, "\u3164": made, "\u2800 \u115f": made, "\u0301": made, "\U000e0041": made, "\u200d\ufe0f": made,
	} {
		if got := displayName(name, KindAnon, "p_x"); got != want {
			t.Errorf("%+q: want %+q, got %+q", name, want, got)
		}
	}
}
