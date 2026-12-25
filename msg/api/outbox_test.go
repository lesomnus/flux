package api

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lesomnus/flux/msg/bus"
	"github.com/lesomnus/flux/msg/store"
)

// However many send at once, a socket hears a room in the order of its seqs.
func TestEventsComeInOrder(t *testing.T) {
	e := start(t, 0)
	s := e.join(e.anon("chat", "listener"), "chat", "r")
	var wg sync.WaitGroup
	const senders, each = 16, 10
	for i := range senders {
		token := e.anon("chat", fmt.Sprint("s", i))
		wg.Go(func() {
			for range each {
				if got, out, _ := e.call("POST", roomPath("chat", "r")+"/events", token, message("x")); got != 200 {
					t.Error(got, out)
				}
			}
		})
	}
	for want := 1.0; want <= senders*each; want++ {
		if got := s.next("event")["event"].(obj)["seq"]; got != want {
			t.Fatalf("want seq %v, got %v", want, got)
		}
	}
	wg.Wait()
}

// stuckBus does not get rid of events until it is let.
type stuckBus struct {
	bus.Bus
	free chan struct{}
	n    atomic.Int64
}

func (b *stuckBus) Publish(ctx context.Context, subject string, p []byte) error {
	<-b.free
	b.n.Add(1)
	return b.Bus.Publish(ctx, subject, p)
}

// Whoever sends is answered when the event is stored, and not when all have heard of
// it. The end of the server waits for that.
func TestTheAnswerDoesNotWaitForTheBus(t *testing.T) {
	stuck := &stuckBus{Bus: bus.NewLocal(), free: make(chan struct{})}
	e := startWith(t, 0, "stuck-"+message("")["id"].(string), &flakyBus{Bus: stuck})
	a := e.anon("chat", "a")
	for i := range 3 {
		e.post("chat", "r", a, fmt.Sprint(i))
	}
	short, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if err := e.api.Flush(short); err == nil {
		t.Error("nothing waits to be published")
	}
	close(stuck.free)
	if err := e.api.Flush(t.Context()); err != nil {
		t.Error(err)
	}
	if n := stuck.n.Load(); n < 3 {
		t.Errorf("%d published", n)
	}
	e.api.outbox.mu.Lock()
	defer e.api.outbox.mu.Unlock()
	if n := len(e.api.outbox.rooms); n != 0 {
		t.Errorf("%d rooms are remembered", n)
	}
}

func TestOutboxIsBounded(t *testing.T) {
	free, k := make(chan struct{}), store.RoomKey{Room: "r"}
	var got []int64 // of the room, by the one goroutine that it has
	o := newOutbox(func(k store.RoomKey, e *store.Event) {
		<-free
		if k.Room == "r" {
			got = append(got, e.Seq)
		}
	})
	const n = 3 * maxUnpublished
	added := make(chan struct{})
	var in atomic.Int64
	go func() {
		defer close(added)
		for i := range int64(n) {
			o.add(k, []*store.Event{{Seq: i}})
			in.Add(1)
		}
	}()
	time.Sleep(50 * time.Millisecond)
	if v := in.Load(); v > 2*maxUnpublished {
		t.Errorf("took %d", v)
	}
	o.add(store.RoomKey{Room: "other"}, []*store.Event{{}}) // does not wait for the first
	close(free)
	<-added
	if err := o.wait(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(got) != n {
		t.Fatalf("%d published", len(got))
	}
	for i, seq := range got {
		if seq != int64(i) {
			t.Fatalf("%d came as number %d", seq, i)
		}
	}
}
