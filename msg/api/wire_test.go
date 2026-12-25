package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"testing"
	"time"

	"github.com/lesomnus/flux/msg/store"
)

// countedConn counts what reaches the kernel.
type countedConn struct {
	net.Conn
	got []string
}

func (c *countedConn) SetWriteDeadline(time.Time) error { return nil }
func (c *countedConn) Write(p []byte) (int, error) {
	c.got = append(c.got, string(p))
	return len(p), nil
}

func TestWireTakesFramesTogether(t *testing.T) {
	c := &countedConn{}
	w := &wire{Conn: c}
	w.Write([]byte("1"))
	if err := w.together(func() error {
		w.Write([]byte("2"))
		w.Write([]byte("3"))
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	gone := errors.New("gone")
	if err := w.together(func() error { w.Write([]byte("lost")); return gone }); err != gone {
		t.Error(err)
	}
	w.Write([]byte("4"))
	if got := fmt.Sprint(c.got); got != "[1 23 4]" {
		t.Error(got)
	}
}

// A burst arrives whole and in order, whatever was written together, and with frames
// among it that are larger than what goes in one call.
func TestSocketBurst(t *testing.T) {
	e := start(t, 0)
	s := e.join(e.anon("chat", "a"), "chat", "r")
	k := store.RoomKey{Tenant: e.tenant, Board: "chat", Room: "r"}
	const n = 200
	for i := range n {
		pad := make([]byte, 10)
		if i%50 == 7 {
			pad = make([]byte, maxFlush)
		}
		frame, _ := json.Marshal(obj{"op": "pad", "i": i, "p": pad})
		e.api.hub.publish(t.Context(), subject(k), signal{Kind: signalEvent}, frame)
	}
	for i := range n {
		if got := s.next("pad")["i"]; got != float64(i) {
			t.Fatalf("want %d, got %v", i, got)
		}
	}
	var c *conn
	e.api.hub.mu.Lock()
	for v := range e.api.hub.conns {
		c = v
	}
	e.api.hub.mu.Unlock()
	for end := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
		c.out.mu.Lock()
		left := len(c.out.frames) + c.out.writing
		c.out.mu.Unlock()
		if left == 0 {
			break
		}
		if time.Now().After(end) {
			t.Fatalf("%d are taken for waiting", left)
		}
	}
}

func TestQueueCountsWhatIsBeingWritten(t *testing.T) {
	q := queue{more: make(chan struct{}, 1)}
	for i := range maxWaiting {
		if !q.add(nil) {
			t.Fatal(i)
		}
	}
	if n := len(q.take()); n != maxWaiting || q.add(nil) {
		t.Fatalf("took %d, or there was room", n)
	}
	q.written(1)
	if !q.add(nil) || q.add(nil) {
		t.Error("not room for just one")
	}
}
