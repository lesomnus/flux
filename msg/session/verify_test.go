package session

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// What is remembered of a token is no way around its end.
func TestVerifiedTokensExpire(t *testing.T) {
	i, err := NewIssuer(nil, []Secret{{"s", []byte(strings.Repeat("s", 32))}}, 0)
	if err != nil {
		t.Fatal(err)
	}
	made := &Session{Tenant: "t", Board: "b", ExpiresAt: time.Now().Add(2 * time.Second).UTC().Truncate(time.Second)}
	token, err := i.sign(made)
	if err != nil {
		t.Fatal(err)
	}
	first, err := i.Verify(token)
	if err != nil {
		t.Fatal(err)
	}
	if again, err := i.Verify(token); err != nil || again != first {
		t.Error("not remembered", err)
	}
	for _, bad := range []string{token + "x", token[:len(token)-2], ""} {
		if _, err := i.Verify(bad); !errors.Is(err, ErrUnauthenticated) {
			t.Error(bad, err)
		}
	}
	if n := len(i.verified); n != 1 {
		t.Errorf("%d are remembered", n)
	}
	time.Sleep(time.Until(made.ExpiresAt))
	if _, err := i.Verify(token); !errors.Is(err, ErrUnauthenticated) {
		t.Error("it works after its end:", err)
	}
}

func BenchmarkVerify(b *testing.B) {
	i, _ := NewIssuer(nil, []Secret{{"s", []byte(strings.Repeat("s", 32))}}, 0)
	token, err := i.sign(&Session{Tenant: "t", Board: "b", ExpiresAt: time.Now().Add(time.Hour), Participant: &Participant{ID: "p_" + strings.Repeat("a", 26), Kind: KindAnon, Name: "somebody", Subject: "s"}})
	if err != nil {
		b.Fatal(err)
	}
	b.Run("signature", func(b *testing.B) {
		for b.Loop() {
			i.verify(token)
		}
	})
	b.Run("remembered", func(b *testing.B) {
		for b.Loop() {
			i.Verify(token)
		}
	})
}
