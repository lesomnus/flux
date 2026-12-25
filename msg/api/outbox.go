package api

import (
	"context"
	"slices"
	"sync"

	"github.com/lesomnus/flux/msg/store"
)

// maxUnpublished is about how many stored events of a room wait to be published
// before the store has to wait with the next.
const maxUnpublished = 1024

// outbox publishes what was stored: that of a room one after another in the order of
// the seqs, and on its own time, so that who sent it is answered before. A room is
// here only while something of it waits.
type outbox struct {
	publish func(store.RoomKey, *store.Event)

	mu    sync.Mutex
	taken sync.Cond // some of what waited was
	rooms map[store.RoomKey][]*store.Event
}

func newOutbox(publish func(store.RoomKey, *store.Event)) *outbox {
	o := &outbox{publish: publish, rooms: map[store.RoomKey][]*store.Event{}}
	o.taken.L = &o.mu
	return o
}

// add is what [store.Store.OnStored] calls.
func (o *outbox) add(k store.RoomKey, es []*store.Event) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for len(o.rooms[k]) >= maxUnpublished {
		o.taken.Wait()
	}
	waiting, busy := o.rooms[k]
	o.rooms[k] = append(waiting, es...)
	if !busy {
		go o.run(k)
	}
}

func (o *outbox) run(k store.RoomKey) {
	for {
		o.mu.Lock()
		es := o.rooms[k]
		if len(es) == 0 {
			delete(o.rooms, k)
		} else {
			o.rooms[k] = nil
		}
		o.taken.Broadcast()
		o.mu.Unlock()
		if len(es) == 0 {
			return
		}
		for _, e := range es {
			o.publish(k, e)
		}
	}
}

// wait returns when nothing waits any more.
func (o *outbox) wait(ctx context.Context) error {
	stop := context.AfterFunc(ctx, func() {
		o.mu.Lock()
		defer o.mu.Unlock()
		o.taken.Broadcast()
	})
	defer stop()
	o.mu.Lock()
	defer o.mu.Unlock()
	for len(o.rooms) > 0 && ctx.Err() == nil {
		o.taken.Wait()
	}
	return ctx.Err()
}

// stored hears of what was written to the log before whoever sent it is answered.
func (s *Server) stored(k store.RoomKey, es []*store.Event) {
	// What was redacted, hidden or edited is not shown any more, nor a closed poll as open,
	// not by this server.
	if slices.ContainsFunc(es, func(e *store.Event) bool {
		switch e.Type {
		case store.TypeRedaction, store.TypeEdit, store.TypeHold, store.TypeRelease, store.TypePollClose:
			return true
		}
		return false
	}) {
		s.pages.drop(k)
	}
	s.outbox.add(k, es)
}

// publishStored tells everybody of an event of the log.
func (s *Server) publishStored(k store.RoomKey, e *store.Event) {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	e.ConcealVote("", false) // its sender has the answer
	if len(e.Files) > 0 {
		s.linkFiles(k.Board, s.isPublic(ctx, k), e)
	}
	s.nameSendersOn(ctx, k.Board, e)
	if err := s.hub.publishEvent(ctx, k, e); err != nil {
		// It is stored, so it was sent. Subscribers find it by the gap.
		s.Log.Warn("event not published", "error", err)
	}
	s.Push.Stored(k, e)
	if len(e.Mentions) > 0 && !e.Silent {
		to, err := s.insiders(ctx, k, e.Mentions)
		if err != nil {
			s.Log.Warn("participants not told", "error", err)
		} else if len(to) > 0 {
			s.hub.tellPeople(ctx, k, to, mentionFrame{Op: "mention", Board: k.Board, Room: k.Room, Event: e})
		}
	}
}
