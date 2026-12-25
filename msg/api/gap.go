package api

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lesomnus/flux/msg/store"
)

const (
	// gapDelay lets signals of the same trouble come together: each process of a
	// deployment tells of its own.
	gapDelay = time.Second
	// gapReaders is how many heads are read at once, so that a sweep over all rooms
	// leaves the database to the others.
	gapReaders = 4
)

// gaps is the rooms whose events the bus may have lost.
type gaps struct {
	wake chan struct{}

	mu       sync.Mutex
	subjects map[string]struct{} // the empty one is all rooms
}

func newGaps() *gaps {
	return &gaps{wake: make(chan struct{}, 1), subjects: map[string]struct{}{}}
}

// add does not block, as the bus asks.
func (g *gaps) add(subject string) {
	g.mu.Lock()
	g.subjects[subject] = struct{}{}
	g.mu.Unlock()
	select {
	case g.wake <- struct{}{}:
	default:
	}
}

func (g *gaps) take() map[string]struct{} {
	g.mu.Lock()
	defer g.mu.Unlock()
	s := g.subjects
	g.subjects = map[string]struct{}{}
	return s
}

// fillGaps tells the sockets of such a room where its head is, as if they had
// subscribed again. A client that is behind reads the rest over HTTP; without this,
// it would not know before the next event of the room.
func (h *hub) fillGaps(head func(context.Context, store.RoomKey) (store.Room, error)) {
	for {
		select {
		case <-h.stop:
			return
		case <-h.gaps.wake:
		}
		select {
		case <-h.stop:
			return
		case <-time.After(gapDelay):
		}

		subjects := h.gaps.take()
		var rooms []*room
		h.mu.Lock()
		if _, all := subjects[""]; all {
			for _, r := range h.rooms {
				rooms = append(rooms, r)
			}
		} else {
			for s := range subjects {
				if r := h.rooms[s]; r != nil {
					rooms = append(rooms, r)
				}
			}
		}
		h.mu.Unlock()

		slots := make(chan struct{}, gapReaders)
		var (
			wg     sync.WaitGroup
			failed atomic.Pointer[error]
		)
		for _, r := range rooms {
			slots <- struct{}{}
			if h.stopped() {
				<-slots
				break
			}
			wg.Go(func() {
				defer func() { <-slots }()
				ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
				defer cancel()
				at, err := head(ctx, r.key)
				if err != nil {
					failed.Store(&err)
					h.gaps.add(r.subject)
					return
				}
				r.tellHead(at)
			})
		}
		wg.Wait()
		if err := failed.Load(); err != nil && !h.stopped() {
			h.log.Warn("heads not read, trying again", "error", *err)
		}
	}
}

func (h *hub) stopped() bool {
	select {
	case <-h.stop:
		return true
	default:
		return false
	}
}

func (r *room) tellHead(at store.Room) {
	frame := encode(subFrame{
		Op: "sub", Board: r.key.Board, Room: r.key.Room,
		HeadSeq: at.HeadSeq, FloorSeq: at.FloorSeq, Generation: at.Generation(),
	})
	r.mu.RLock()
	defer r.mu.RUnlock()
	for c := range r.conns {
		c.enqueue(frame)
	}
}
