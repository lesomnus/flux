package api

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/bus"
	"github.com/lesomnus/flux/msg/store"
)

// presentSubject is where processes ask one another who is there.
const presentSubject = "flux.present"

// presentWait is for how long answers are waited for. Who answers later is taken for
// nobody being there, and a notification too many is sent.
const presentWait = 300 * time.Millisecond

// presentLine is a question, or the answer to one.
type presentLine struct {
	Ask string `json:"ask,omitempty"`
	// Who is asked about, as tenant, board, room and participant.
	Who [][4]string `json:"who,omitempty"`
	// Answer is the Ask it is to, and Here the places in Who of those who are there.
	Answer string `json:"answer,omitempty"`
	Here   []int  `json:"here,omitempty"`
}

// present finds out who has a socket subscribed to a room, at any process.
type present struct {
	hub *hub

	mu      sync.Mutex
	sub     bus.Subscription
	waiting map[string]func(here []int)
	closed  bool
}

func newPresent(h *hub) *present {
	p := &present{hub: h, waiting: map[string]func([]int){}}
	p.listen()
	return p
}

// listen is tried again with every question.
func (p *present) listen() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.sub != nil || p.closed {
		return
	}
	sub, err := p.hub.bus.Subscribe(presentSubject, p.hear)
	if err != nil {
		p.hub.log.Warn("not listening to who is asked for", "error", err)
		return
	}
	p.sub = sub
}

func (p *present) close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closed = true
	if p.sub != nil {
		_ = p.sub.Unsubscribe()
		p.sub = nil
	}
}

func (p *present) hear(payload []byte) {
	var l presentLine
	if json.Unmarshal(payload, &l) != nil {
		return
	}
	if l.Answer != "" {
		p.mu.Lock()
		defer p.mu.Unlock()
		if take := p.waiting[l.Answer]; take != nil {
			take(l.Here)
		}
		return
	}
	p.mu.Lock()
	_, own := p.waiting[l.Ask]
	p.mu.Unlock()
	if own || l.Ask == "" {
		return
	}
	var here []int
	for i, w := range l.Who {
		if p.here(store.RoomKey{Tenant: w[0], Board: w[1], Room: w[2]}, w[3]) {
			here = append(here, i)
		}
	}
	if here == nil {
		return // most of the time
	}
	// Not from here: the bus must not be called by what it calls.
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), presentWait)
		defer cancel()
		raw, _ := json.Marshal(presentLine{Answer: l.Ask, Here: here})
		_ = p.hub.bus.Publish(ctx, presentSubject, raw)
	}()
}

// here reports whether a participant has a socket of this process in the room.
func (p *present) here(k store.RoomKey, participant string) bool {
	conns := p.hub.people.of(participantKey{k.Tenant, k.Board, participant})
	if len(conns) == 0 {
		return false
	}
	p.hub.mu.Lock()
	r := p.hub.rooms[subject(k)]
	p.hub.mu.Unlock()
	if r == nil {
		return false
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, c := range conns {
		if _, ok := r.conns[c]; ok {
			return true
		}
	}
	return false
}

// ask answers for each whether they are there.
func (p *present) ask(ctx context.Context, who []store.DueNotice) []bool {
	out := make([]bool, len(who))
	l := presentLine{Ask: uuid.NewString()}
	var at []int // of who, for each of l.Who
	for i, d := range who {
		if out[i] = p.here(d.Key, d.Participant); !out[i] {
			l.Who = append(l.Who, [4]string{d.Key.Tenant, d.Key.Board, d.Key.Room, d.Participant})
			at = append(at, i)
		}
	}
	if k, ok := p.hub.bus.(interface{ Kind() string }); len(at) == 0 || ok && k.Kind() == "local" {
		return out
	}
	p.listen()
	var mu sync.Mutex
	p.mu.Lock()
	p.waiting[l.Ask] = func(here []int) {
		mu.Lock()
		defer mu.Unlock()
		for _, i := range here {
			if i >= 0 && i < len(at) {
				out[at[i]] = true
			}
		}
	}
	p.mu.Unlock()
	raw, _ := json.Marshal(l)
	if err := p.hub.bus.Publish(ctx, presentSubject, raw); err == nil {
		select {
		case <-time.After(presentWait):
		case <-ctx.Done():
		}
	}
	p.mu.Lock()
	delete(p.waiting, l.Ask)
	p.mu.Unlock()
	mu.Lock()
	defer mu.Unlock()
	return out
}
