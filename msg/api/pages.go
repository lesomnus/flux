package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/lesomnus/flux/msg/store"
)

const (
	// pageTTL is for how long the first page of a public room is given to others as it
	// is.
	pageTTL = time.Second
	// keptPage is the Cache-Control of such a one. Others have max-age=2, so with both
	// nobody sees a page that is older than 2 s.
	keptPage = "public, max-age=1"
	// maxPages is of all pages kept, in bytes. Past it no more are.
	maxPages = 64 << 20
)

type pageKey struct {
	room  store.RoomKey
	order store.Order
	limit int
}

// pages are the first pages that were just made for somebody without a session, and
// those that are being made: who asks for one of these waits for it.
type pages struct {
	mu    sync.Mutex
	size  int
	pages map[pageKey]*pageInWork
}

type pageInWork struct {
	done chan struct{}
	body []byte
	err  error
	size int // of the body, once it is kept
}

// encodedPage is an answer that needs no more work. It was kept when somebody else
// had it first.
type encodedPage struct {
	body []byte
	kept bool
}

func newPages() *pages { return &pages{pages: map[pageKey]*pageInWork{}} }

func (p *pages) get(ctx context.Context, k pageKey, read func(context.Context) (any, error)) (any, error) {
	p.mu.Lock()
	e := p.pages[k]
	if e != nil {
		p.mu.Unlock()
		select {
		case <-e.done:
			if e.err != nil {
				return nil, e.err
			}
			return &encodedPage{e.body, true}, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	e = &pageInWork{done: make(chan struct{}), err: errors.New("api: the page was not made")}
	p.pages[k] = e
	p.mu.Unlock()

	// The time counts from before it is read.
	start := time.Now()
	defer func() { p.made(k, e, pageTTL-time.Since(start)) }()
	// Others may be waiting, so it does not end with this request.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), opTimeout)
	defer cancel()
	v, err := read(ctx)
	if err == nil {
		var b bytes.Buffer
		err = json.NewEncoder(&b).Encode(v)
		e.body = b.Bytes()
	}
	if e.err = err; err != nil {
		return nil, err
	}
	return &encodedPage{e.body, false}, nil
}

// made gives the page to those who wait for it, and keeps it for as long as left. It is
// not kept when it was dropped while it was made.
func (p *pages) made(k pageKey, e *pageInWork, left time.Duration) {
	defer close(e.done)
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.pages[k] != e {
		return
	}
	if e.err != nil || left <= 0 || p.size+len(e.body) > maxPages {
		delete(p.pages, k)
		return
	}
	e.size = len(e.body)
	p.size += e.size
	time.AfterFunc(left, func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.pages[k] == e {
			p.remove(k, e)
		}
	})
}

// remove is called with the lock.
func (p *pages) remove(k pageKey, e *pageInWork) {
	p.size -= e.size
	delete(p.pages, k)
}

// drop forgets the pages of a room.
func (p *pages) drop(room store.RoomKey) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for k, e := range p.pages {
		if k.room == room {
			p.remove(k, e)
		}
	}
}
