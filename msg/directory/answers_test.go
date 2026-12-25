package directory

import (
	"bytes"
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

// book is an [Answers] in memory.
type book struct {
	mu sync.Mutex
	m  map[string]page
}

type page struct {
	sealed []byte
	at     time.Time
}

func (b *book) KeepAnswer(_ context.Context, name string, sealed []byte) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.m[name] = page{sealed, time.Now()}
	return nil
}

func (b *book) Answer(_ context.Context, name string) ([]byte, time.Time, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.m[name].sealed, b.m[name].at, nil
}

func (b *book) DropAnswer(_ context.Context, name string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.m, name)
	return nil
}

func (b *book) wait(t *testing.T, n int) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
		b.mu.Lock()
		got := len(b.m)
		b.mu.Unlock()
		if got == n {
			return
		}
		if time.Now().After(end) {
			t.Fatalf("%d answers, want %d", got, n)
		}
	}
}

func TestStartWithoutControlPlane(t *testing.T) {
	c := serveControl(t)
	kept := &book{m: map[string]page{}}
	older, newer := bytes.Repeat([]byte("o"), 32), bytes.Repeat([]byte("n"), 32)
	first := c.remote(RemoteOptions{Answers: kept, Secrets: [][]byte{older}})
	board, err := first.Board(t.Context(), boardID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := first.Key(t.Context(), kidEd); err != nil {
		t.Fatal(err)
	}
	kept.wait(t, 2)
	for name, p := range kept.m {
		if bytes.Contains(p.sealed, []byte(acme)) || bytes.Contains(p.sealed, []byte("secret")) {
			t.Error(name, "can be read")
		}
	}

	c.mu.Lock()
	c.down = true
	c.mu.Unlock()
	// The secret of sessions was replaced meanwhile, and the old one is there still.
	second := c.remote(RemoteOptions{Answers: kept, Secrets: [][]byte{newer, older}})
	got, err := second.Board(t.Context(), boardID)
	if err != nil || got.Tenant != board.Tenant || got.Write != board.Write || got.Retention != board.Retention {
		t.Errorf("%+v %v", got, err)
	}
	if tenant, err := second.Tenant(t.Context(), acme); err != nil || len(tenant.Secret) == 0 {
		t.Error("the tenant came along with its board:", err)
	}
	if _, err := second.Key(t.Context(), kidEd); err != nil {
		t.Error(err)
	}
	if _, err := second.Key(t.Context(), kidHS); !errors.Is(err, ErrUnavailable) {
		t.Error("nobody ever asked for it:", err)
	}
	if _, err := c.remote(RemoteOptions{Answers: kept, Secrets: [][]byte{newer}}).Board(t.Context(), boardID); !errors.Is(err, ErrUnavailable) {
		t.Error("read with another secret:", err)
	}
	if _, err := c.remote(RemoteOptions{Answers: kept, Secrets: [][]byte{older}, Stale: time.Nanosecond}).Board(t.Context(), boardID); !errors.Is(err, ErrUnavailable) {
		t.Error("too old:", err)
	}

	// What is true now counts again as soon as it is known.
	c.mu.Lock()
	c.down, c.closed = false, true
	c.mu.Unlock()
	if err := second.Poll(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := second.Board(t.Context(), boardID); !errors.Is(err, ErrNotFound) {
		t.Error(err)
	}
	kept.wait(t, 1) // the key is there still
}

// An answer is of the one thing that it was given for.
func TestAnswersAreNotSwapped(t *testing.T) {
	c := serveControl(t)
	kept := &book{m: map[string]page{}}
	secrets := [][]byte{bytes.Repeat([]byte("o"), 32)}
	if _, err := c.remote(RemoteOptions{Answers: kept, Secrets: secrets}).Board(t.Context(), boardID); err != nil {
		t.Fatal(err)
	}
	kept.wait(t, 1)
	kept.m["board/"+nobody] = kept.m["board/"+boardID]
	c.mu.Lock()
	c.down = true
	c.mu.Unlock()
	if _, err := c.remote(RemoteOptions{Answers: kept, Secrets: secrets}).Board(t.Context(), nobody); !errors.Is(err, ErrUnavailable) {
		t.Error(err)
	}
}
