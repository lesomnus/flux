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

	// Room asks who is in it, as tenant, board and room, and Roll is the answer.
	Room *[3]string `json:"room,omitempty"`
	Roll *roll      `json:"roll,omitempty"`
}

// present finds out who has a socket subscribed to a room, at any process.
type present struct {
	hub *hub

	mu      sync.Mutex
	sub     bus.Subscription
	waiting map[string]func(presentLine)
	closed  bool
}

func newPresent(h *hub) *present {
	p := &present{hub: h, waiting: map[string]func(presentLine){}}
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
			take(l)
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
	var in *roll
	if k := l.Room; k != nil {
		if of := p.hub.roll(store.RoomKey{Tenant: k[0], Board: k[1], Room: k[2]}); of.Count > 0 {
			in = &of
		}
	}
	if here == nil && in == nil {
		return // most of the time
	}
	// Not from here: the bus must not be called by what it calls.
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), presentWait)
		defer cancel()
		raw, _ := json.Marshal(presentLine{Answer: l.Ask, Here: here, Roll: in})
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

// question waits for the answers of the other processes, if there are any.
func (p *present) question(ctx context.Context, l presentLine) []presentLine {
	if p.hub.alone {
		return nil
	}
	p.listen()
	l.Ask = uuid.NewString()
	var (
		mu      sync.Mutex
		answers []presentLine
	)
	p.mu.Lock()
	p.waiting[l.Ask] = func(a presentLine) {
		mu.Lock()
		defer mu.Unlock()
		answers = append(answers, a)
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
	return answers
}

// ask answers for each whether they are there.
func (p *present) ask(ctx context.Context, who []store.DueNotice) []bool {
	out := make([]bool, len(who))
	var (
		l  presentLine
		at []int // of who, for each of l.Who
	)
	for i, d := range who {
		if out[i] = p.here(d.Key, d.Participant); !out[i] {
			l.Who = append(l.Who, [4]string{d.Key.Tenant, d.Key.Board, d.Key.Room, d.Participant})
			at = append(at, i)
		}
	}
	if len(at) == 0 {
		return out
	}
	for _, a := range p.question(ctx, l) {
		for _, i := range a.Here {
			if i >= 0 && i < len(at) {
				out[at[i]] = true
			}
		}
	}
	return out
}
