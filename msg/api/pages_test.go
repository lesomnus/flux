package api

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lesomnus/flux/msg/store"
)

func TestPagesAreMadeOnce(t *testing.T) {
	p := newPages()
	k := pageKey{room: store.RoomKey{Room: "r"}}
	var made atomic.Int64
	let := make(chan struct{})
	read := func(context.Context) (any, store.PageMark, error) { <-let; return made.Add(1), store.PageMark{}, nil }

	// The one that began it leaves, and the others get it all the same.
	leaving, leave := context.WithCancel(t.Context())
	var wg sync.WaitGroup
	var kept atomic.Int64
	for i := range 10 {
		ctx := t.Context()
		if i == 0 {
			ctx = leaving
		}
		wg.Go(func() {
			got, err := p.get(ctx, k, read)
			if err != nil {
				t.Error(err)
				return
			}
			if string(got.body) != "1\n" {
				t.Errorf("%s", got.body)
			} else if got.kept {
				kept.Add(1)
			}
		})
		if i == 0 {
			for p.waiting() == 0 {
				time.Sleep(time.Millisecond)
			}
		}
	}
	leave()
	close(let)
	wg.Wait()
	if kept.Load() != 9 {
		t.Errorf("%d were told that it is a kept one", kept.Load())
	}
	time.Sleep(pageTTL + 100*time.Millisecond)
	if p.waiting() != 0 || p.size != 0 {
		t.Errorf("%d pages of %d bytes are left", p.waiting(), p.size)
	}

	no := errors.New("no")
	if _, err := p.get(t.Context(), k, func(context.Context) (any, store.PageMark, error) { return nil, store.PageMark{}, no }); err != no {
		t.Error(err)
	}
	if p.waiting() != 0 {
		t.Error("a failure is kept")
	}
}

// A page that was read before a redaction and is done after it is given to nobody else.
func TestDroppedPagesAreNotKept(t *testing.T) {
	p := newPages()
	k := pageKey{room: store.RoomKey{Room: "r"}}
	if _, err := p.get(t.Context(), k, func(context.Context) (any, store.PageMark, error) { p.drop(k.room); return 1, store.PageMark{}, nil }); err != nil {
		t.Fatal(err)
	}
	if p.waiting() != 0 {
		t.Error("it is kept")
	}
	p.get(t.Context(), k, func(context.Context) (any, store.PageMark, error) { return 2, store.PageMark{}, nil })
	if p.drop(k.room); p.waiting() != 0 || p.size != 0 {
		t.Errorf("%d pages of %d bytes are left", p.waiting(), p.size)
	}
}

func (p *pages) waiting() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.pages)
}

// Only what is the same for everybody is kept, and a cache in front is told of its age.
func TestPublicPages(t *testing.T) {
	e := start(t, 0)
	a := e.anon("open", "a")
	at := roomPath("open", "r") + "/events"
	id := e.post("open", "r", a, "one")
	page := func(query, token string) (int, string) {
		t.Helper()
		_, out, h := e.call("GET", at+query, token, nil)
		return len(out["events"].([]any)), h.Get("Cache-Control")
	}
	if n, cc := page("", ""); n != 1 || cc != "public, max-age=2" {
		t.Error(n, cc)
	}
	e.post("open", "r", a, "two")
	if n, cc := page("", ""); n != 1 || cc != "public, max-age=1" {
		t.Error("not the page of before:", n, cc)
	}
	for _, q := range []string{"?limit=10", "?order=top", "?view=log"} {
		if n, _ := page(q, ""); n != 2 {
			t.Error(q, n)
		}
	}
	if n, cc := page("", a); n != 2 || cc != "private, no-store" {
		t.Error("with a session:", n, cc)
	}
	// A redacted message is gone at once.
	e.want(200, "POST", at, a, related("m.redaction", id))
	_, out, _ := e.call("GET", at, "", nil)
	if es := out["events"].([]any); es[1].(obj)["body"] != nil || es[1].(obj)["redacted"] != true {
		t.Error(es)
	}
}
