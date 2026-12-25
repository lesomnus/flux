// Package bus carries what happens in a room to the processes that have sockets
// for it.
//
// Delivery is at most once and unordered: a payload may be lost, and nothing asks
// for it again. The log in the store is the record, and clients fill gaps from it.
package bus

import (
	"context"
	"encoding/base64"
	"strings"
	"sync"
)

// Bus publishes payloads to subjects. A subject is made by [Subject].
type Bus interface {
	// Publish hands the payload to every subscription of the subject, those of the
	// publishing process included. An error means it may not have been sent. The
	// payload must not be modified afterwards.
	Publish(ctx context.Context, subject string, payload []byte) error
	// Subscribe calls h for each payload of the subject until it is unsubscribed.
	// Calls may come from any goroutine, the publisher's included, so h must not
	// block, and must not call the bus. h must not modify the payload.
	Subscribe(subject string, h func(payload []byte)) (Subscription, error)
	// Flush waits until the subscriptions made before it are in effect. It returns at
	// once when the bus is down, since the OnGap handler is called when it is back.
	Flush(ctx context.Context) error
	// OnGap sets what is called when payloads may have been lost, once they would be
	// heard again. The subject is empty when it may be any. h must not block.
	OnGap(h func(subject string))
	Close() error
}

type Subscription interface {
	// Unsubscribe stops the calls. One already under way may still finish.
	Unsubscribe() error
}

// Subject names the subject of a room. Parts are encoded, so that a room may be
// called anything while the subject stays a valid one for NATS.
func Subject(tenant, board, room string) string {
	enc := base64.RawURLEncoding.EncodeToString
	return strings.Join([]string{"flux", enc([]byte(tenant)), board, enc([]byte(room))}, ".")
}

// Local is a [Bus] within one process.
type Local struct {
	mu   sync.RWMutex
	subs map[string]map[*localSub]struct{}
}

func NewLocal() *Local {
	return &Local{subs: map[string]map[*localSub]struct{}{}}
}

type localSub struct {
	bus     *Local
	subject string
	h       func([]byte)
}

func (b *Local) Publish(_ context.Context, subject string, payload []byte) error {
	b.mu.RLock()
	hs := make([]func([]byte), 0, len(b.subs[subject]))
	for s := range b.subs[subject] {
		hs = append(hs, s.h)
	}
	b.mu.RUnlock()

	for _, h := range hs {
		h(payload)
	}
	return nil
}

func (b *Local) Subscribe(subject string, h func([]byte)) (Subscription, error) {
	s := &localSub{bus: b, subject: subject, h: h}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.subs[subject] == nil {
		b.subs[subject] = map[*localSub]struct{}{}
	}
	b.subs[subject][s] = struct{}{}
	return s, nil
}

func (b *Local) Flush(context.Context) error { return nil }

// OnGap does nothing, since nothing is lost within a process.
func (b *Local) OnGap(func(string)) {}

// Kind names the bus in the stats.
func (b *Local) Kind() string { return "local" }

func (b *Local) Close() error { return nil }

func (s *localSub) Unsubscribe() error {
	s.bus.mu.Lock()
	defer s.bus.mu.Unlock()
	delete(s.bus.subs[s.subject], s)
	if len(s.bus.subs[s.subject]) == 0 {
		delete(s.bus.subs, s.subject)
	}
	return nil
}
