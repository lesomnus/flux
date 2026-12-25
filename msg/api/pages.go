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
	// pageTTL is for how long the first page of an open room is given to others as it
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

// pages are the first pages of open rooms that were just made, as somebody gets them who
// is nobody in particular, and those that are being made: who asks for one of these waits
// for it.
type pages struct {
	mu    sync.Mutex
	size  int
	pages map[pageKey]*pageInWork
}

type pageInWork struct {
	begun time.Time // before it was read
	done  chan struct{}
	body  []byte
	mark  store.PageMark
	err   error
	size  int // of the body, once it is kept
}

// encodedPage is an answer that needs no more work. It was kept when somebody else
// had it first.
type encodedPage struct {
	*pageInWork
	kept bool
}

// sharedPage is the first page of an open room as everybody gets it, or nil when the
// caller is to get one of its own.
//
// Without a session it may be [pageTTL] old. With one it is as good as read now: what is
// kept is given only while the log is where it was, or when it was read after the call
// came. So nobody misses what they just wrote, whichever server took it.
func (s *Server) sharedPage(ctx context.Context, q *request, mq store.MessagesQuery) (*encodedPage, error) {
	came := time.Now()
	reader := mq.Reader
	mq.Reader = ""
	nobody := *q
	nobody.sess = nil
	read := func(ctx context.Context) (any, store.PageMark, error) {
		page, err := s.Store.Messages(ctx, q.key, mq)
		if err != nil {
			return nil, store.PageMark{}, err
		}
		mark := page.Mark() // before anything is taken out
		s.show(ctx, &nobody, page.Events)
		return messagesOf(page), mark, nil
	}
	k := pageKey{q.key, mq.Order, mq.Limit}
	for {
		page, err := s.pages.get(ctx, k, read)
		if err != nil || q.sess == nil {
			return page, err
		}
		same, own, err := s.Store.CheckPage(ctx, q.key, &page.mark, reader)
		if err != nil || own {
			return nil, err
		}
		if same || !page.begun.Before(came) {
			return page, nil
		}
		// The next one begins after this call did.
		s.pages.forget(k, page.pageInWork)
	}
}

func newPages() *pages { return &pages{pages: map[pageKey]*pageInWork{}} }

func (p *pages) get(ctx context.Context, k pageKey, read func(context.Context) (any, store.PageMark, error)) (*encodedPage, error) {
	p.mu.Lock()
	e := p.pages[k]
	if e != nil {
		p.mu.Unlock()
		select {
		case <-e.done:
			if e.err != nil {
				return nil, e.err
			}
			return &encodedPage{e, true}, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	// The time counts from before it is read.
	e = &pageInWork{begun: time.Now(), done: make(chan struct{}), err: errors.New("api: the page was not made")}
	p.pages[k] = e
	p.mu.Unlock()

	defer func() { p.made(k, e, pageTTL-time.Since(e.begun)) }()
	// Others may be waiting, so it does not end with this request.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), opTimeout)
	defer cancel()
	v, mark, err := read(ctx)
	if err == nil {
		var b bytes.Buffer
		err = json.NewEncoder(&b).Encode(v)
		e.body, e.mark = b.Bytes(), mark
	}
	if e.err = err; err != nil {
		return nil, err
	}
	return &encodedPage{e, false}, nil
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
	time.AfterFunc(left, func() { p.forget(k, e) })
}

// remove is called with the lock.
func (p *pages) remove(k pageKey, e *pageInWork) {
	p.size -= e.size
	delete(p.pages, k)
}

// forget drops one page, unless there is another in its place already.
func (p *pages) forget(k pageKey, e *pageInWork) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.pages[k] == e {
		p.remove(k, e)
	}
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
