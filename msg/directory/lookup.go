package directory

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/lesomnus/flux/msg/admin"
)

// lookup remembers one kind of thing that a remote directory has. For each id one
// call at most is under way, and what is known is used when that call fails.
type lookup[T any] struct {
	fetch  func(ctx context.Context, id string) ([]byte, error)
	read   func(id string, answer []byte) (*T, error)
	kept   *keptOf // nil when nothing outlives the process
	tenant func(*T) string
	stale  time.Duration
	max    int
	count  func(result string)

	mu     sync.RWMutex
	held   map[string]*held[T]
	gone   map[string]time.Time // until when there is no such thing
	calls  map[string]*lookupCall[T]
	polled time.Time // when the directory last told all that had changed
}

type held[T any] struct {
	v *T
	// at is when it was read, and again when it is to be asked for again.
	at, again time.Time
	// changed says that it is known to be another by now.
	changed bool
	// waiting says that a call failed, and that no other is made before again.
	waiting bool
}

type lookupCall[T any] struct {
	done chan struct{}
	v    *T
	err  error
}

func newLookup[T any](stale time.Duration, fetch func(context.Context, string) ([]byte, error), read func(string, []byte) (*T, error), tenant func(*T) string) *lookup[T] {
	return &lookup[T]{
		fetch: fetch, read: read, tenant: tenant, stale: stale, max: maxHeld, count: func(string) {},
		held: map[string]*held[T]{}, gone: map[string]time.Time{}, calls: map[string]*lookupCall[T]{},
	}
}

// usable reports whether it may be answered with, new or not. It is called with the
// lock.
func (l *lookup[T]) usable(e *held[T], now time.Time) bool {
	right := e.at
	if !e.changed && l.polled.After(right) {
		right = l.polled
	}
	return now.Sub(right) < l.stale
}

var errWaiting = fmt.Errorf("%w: it did not answer a moment ago", ErrUnavailable)

func (l *lookup[T]) get(ctx context.Context, id string) (*T, error) {
	now := time.Now()
	l.mu.RLock()
	v, ok, err := l.known(id, now)
	overdue := ok && l.held[id] != nil && l.held[id].waiting
	l.mu.RUnlock()
	if ok {
		if overdue {
			l.count("stale")
		} else {
			l.count("hit")
		}
		return v, err
	}

	l.mu.Lock()
	if v, ok, err := l.known(id, now); ok {
		l.mu.Unlock()
		l.count("hit")
		return v, err
	}
	c := l.calls[id]
	if c == nil {
		c = &lookupCall[T]{done: make(chan struct{})}
		l.calls[id] = c
		// It is for everybody who asks, so it does not end with the first of them.
		go l.call(context.WithoutCancel(ctx), id, c)
	}
	if e := l.held[id]; e != nil && !e.changed && l.usable(e, now) {
		l.mu.Unlock()
		l.count("stale")
		return e.v, nil // nothing says that it is wrong, so nobody waits
	}
	l.mu.Unlock()
	l.count("miss")

	select {
	case <-c.done:
		return c.v, c.err
	case <-ctx.Done():
		return nil, fmt.Errorf("%w: %w", ErrUnavailable, ctx.Err())
	}
}

// known answers from memory, if it can without a call. It is called with the lock.
func (l *lookup[T]) known(id string, now time.Time) (v *T, ok bool, err error) {
	e := l.held[id]
	if e == nil {
		return nil, now.Before(l.gone[id]), ErrNotFound
	}
	if !now.Before(e.again) {
		return nil, false, nil
	}
	if l.usable(e, now) {
		return e.v, true, nil
	}
	return nil, e.waiting, errWaiting
}

func (l *lookup[T]) call(ctx context.Context, id string, c *lookupCall[T]) {
	at := time.Now()
	answer, err := l.fetch(ctx, id)
	var v *T
	if err == nil {
		v, err = l.read(id, answer)
	}
	before := l.before(id, answer, err)

	l.mu.Lock()
	defer l.mu.Unlock()
	defer close(c.done)
	delete(l.calls, id)
	now := time.Now()
	switch {
	case err == nil:
		l.store(id, v, at)
	case errors.Is(err, ErrNotFound):
		delete(l.held, id)
		if len(l.gone) >= maxGone {
			clear(l.gone) // ids that somebody makes up
		}
		l.gone[id] = now.Add(goneFor)
	default:
		if before != nil && l.held[id] == nil {
			l.store(id, before.v, before.at)
		}
		if e := l.held[id]; e != nil {
			e.again, e.waiting = now.Add(retryAfter), true
			if l.usable(e, now) {
				v, err = e.v, nil
			}
		}
	}
	c.v, c.err = v, err
}

// before keeps an answer for another process, or finds what one of them was told, when
// there is no answer and nothing is known here.
func (l *lookup[T]) before(id string, answer []byte, err error) *held[T] {
	switch {
	case l.kept == nil:
	case err == nil:
		go l.kept.keep(id, answer)
	case errors.Is(err, ErrNotFound):
		go l.kept.drop(id)
	default:
		l.mu.RLock()
		known := l.held[id] != nil
		l.mu.RUnlock()
		if known {
			return nil
		}
		if answer, at := l.kept.find(id); answer != nil {
			if v, err := l.read(id, answer); err == nil {
				l.count("kept")
				return &held[T]{v: v, at: at}
			}
		}
	}
	return nil
}

// put remembers what came along with something else.
func (l *lookup[T]) put(id string, v *T) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.store(id, v, time.Now())
}

// store is called with the lock.
func (l *lookup[T]) store(id string, v *T, at time.Time) {
	delete(l.gone, id)
	if l.held[id] == nil && len(l.held) >= l.max {
		// Of a few that come first, which is by chance, the one read longest ago.
		oldest, n := "", 0
		for k, e := range l.held {
			if oldest == "" || e.at.Before(l.held[oldest].at) {
				oldest = k
			}
			if n++; n == 8 {
				break
			}
		}
		delete(l.held, oldest)
	}
	l.held[id] = &held[T]{v: v, at: at, again: at.Add(goodFor)}
}

// changed has these read again when they are next asked for, with all that is of the
// tenants. at is when the directory was asked.
func (l *lookup[T]) changed(at time.Time, ids, tenants []string, all bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.polled = at
	mark := func(e *held[T]) { e.changed, e.again = true, time.Time{} }
	if all || len(tenants) > 0 {
		of := make(map[string]bool, len(tenants))
		for _, t := range tenants {
			of[t] = true
		}
		for _, e := range l.held {
			if all || of[l.tenant(e.v)] {
				mark(e)
			}
		}
		clear(l.gone) // whose they would be is not known
	}
	for _, id := range ids {
		if e := l.held[id]; e != nil {
			mark(e)
		}
		delete(l.gone, id)
	}
}

// passes remembers staff by the digest of their pass.
type passes struct {
	mu sync.Mutex
	m  map[[sha256.Size]byte]heldPass
}

type heldPass struct {
	c     *admin.Caller
	until time.Time
}

func newPasses() *passes { return &passes{m: map[[sha256.Size]byte]heldPass{}} }

func (p *passes) get(sum [sha256.Size]byte) *admin.Caller {
	p.mu.Lock()
	defer p.mu.Unlock()
	if h, ok := p.m[sum]; ok && time.Now().Before(h.until) {
		return h.c
	}
	return nil
}

func (p *passes) put(sum [sha256.Size]byte, c *admin.Caller, expires time.Time) {
	until := time.Now().Add(staffFor)
	if expires.Before(until) {
		until = expires
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.m) >= maxGone {
		clear(p.m)
	}
	p.m[sum] = heldPass{c, until}
}
