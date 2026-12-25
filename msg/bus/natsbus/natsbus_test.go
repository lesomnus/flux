package natsbus

import (
	"io"
	"log/slog"
	"net"
	"testing"
	"time"

	"github.com/nats-io/nats-server/v2/server"

	"github.com/lesomnus/flux/msg/bus"
)

func serve(t *testing.T, port int) *server.Server {
	t.Helper()
	s, err := server.NewServer(&server.Options{Host: "127.0.0.1", Port: port, NoLog: true, NoSigs: true})
	if err != nil {
		t.Fatal(err)
	}
	s.Start()
	t.Cleanup(s.Shutdown)
	if !s.ReadyForConnections(10 * time.Second) {
		t.Fatal("NATS did not start")
	}
	return s
}

func connect(t *testing.T, s *server.Server) *Bus {
	t.Helper()
	b, err := Connect(Options{URL: s.ClientURL(), Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { b.Close() })
	return b
}

func listen(t *testing.T, b *Bus, subject string) (<-chan string, bus.Subscription) {
	t.Helper()
	ch := make(chan string, 100)
	sub, err := b.Subscribe(subject, func(p []byte) { ch <- string(p) })
	if err != nil {
		t.Fatal(err)
	}
	if err := b.Flush(t.Context()); err != nil {
		t.Fatal(err)
	}
	return ch, sub
}

func want(t *testing.T, ch <-chan string, v string) {
	t.Helper()
	select {
	case got := <-ch:
		if got != v {
			t.Fatalf("want %q, got %q", v, got)
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("no %q", v)
	}
}

func gaps(b *Bus) <-chan string {
	ch := make(chan string, 100)
	b.OnGap(func(s string) { ch <- s })
	return ch
}

func TestBus(t *testing.T) {
	s := serve(t, -1)
	a, b := connect(t, s), connect(t, s)
	x, y := bus.Subject("t", "b", "x"), bus.Subject("t", "b", "방 *.>")
	atA, _ := listen(t, a, x)
	atB, sub := listen(t, b, x)
	other, _ := listen(t, b, y)

	// Everybody hears it once, the publisher included.
	for _, v := range []string{"1", "2"} {
		if err := a.Publish(t.Context(), x, []byte(v)); err != nil {
			t.Fatal(err)
		}
		want(t, atA, v)
		want(t, atB, v)
	}
	if err := a.Publish(t.Context(), y, []byte("3")); err != nil {
		t.Fatal(err)
	}
	want(t, other, "3")

	if err := sub.Unsubscribe(); err != nil {
		t.Fatal(err)
	}
	if err := b.Flush(t.Context()); err != nil {
		t.Fatal(err)
	}
	a.Publish(t.Context(), x, []byte("4"))
	a.Publish(t.Context(), y, []byte("5"))
	want(t, other, "5")
	want(t, atA, "4")
	if len(atA)+len(atB) != 0 {
		t.Error("heard more than once, or after it unsubscribed")
	}
}

// One process loses its connection; the other has to know, too, for it did not
// hear what the first one published meanwhile.
func TestGapIsToldToAll(t *testing.T) {
	s := serve(t, -1)
	a, b := connect(t, s), connect(t, s)
	x := bus.Subject("t", "b", "x")
	atA, _ := listen(t, a, x)
	atB, _ := listen(t, b, x)
	gapA, gapB := gaps(a), gaps(b)

	id, err := a.nc.GetClientID()
	if err != nil {
		t.Fatal(err)
	}
	if err := s.DisconnectClientByID(id); err != nil {
		t.Fatal(err)
	}
	want(t, gapA, "")
	want(t, gapB, "")
	b.Publish(t.Context(), x, []byte("again"))
	want(t, atA, "again")
	want(t, atB, "again")
}

func TestServerRestart(t *testing.T) {
	s := serve(t, -1)
	port := s.Addr().(*net.TCPAddr).Port
	a, b := connect(t, s), connect(t, s)
	x := bus.Subject("t", "b", "x")
	atA, _ := listen(t, a, x)
	atB, _ := listen(t, b, x)
	gapA, gapB := gaps(a), gaps(b)

	s.Shutdown()
	for a.nc.IsConnected() || b.nc.IsConnected() {
		time.Sleep(time.Millisecond)
	}
	if err := a.Publish(t.Context(), x, []byte("alone")); err == nil {
		t.Error("published to nobody and nothing is wrong")
	}
	want(t, atA, "alone")
	// Neither waits for NATS.
	late, _ := listen(t, b, bus.Subject("t", "b", "late"))

	serve(t, port)
	want(t, gapA, "")
	want(t, gapB, "")
	if err := a.Publish(t.Context(), bus.Subject("t", "b", "late"), []byte("back")); err != nil {
		t.Fatal(err)
	}
	want(t, late, "back")
	if len(atB) != 0 {
		t.Error("what was lost came after all")
	}
}

// A handler that is stuck costs its own room only.
func TestSlowSubscriber(t *testing.T) {
	s := serve(t, -1)
	a, b := connect(t, s), connect(t, s)
	x, y := bus.Subject("t", "b", "x"), bus.Subject("t", "b", "y")
	stuck := make(chan struct{})
	if _, err := b.Subscribe(x, func([]byte) { <-stuck }); err != nil {
		t.Fatal(err)
	}
	defer close(stuck)
	atY, _ := listen(t, b, y)
	gap := gaps(b)

	for range maxWaitingMsgs + 10 {
		if err := a.Publish(t.Context(), x, []byte("x")); err != nil {
			t.Fatal(err)
		}
	}
	want(t, gap, x)
	a.Publish(t.Context(), y, []byte("y"))
	want(t, atY, "y")
}

// A process that begins while NATS is away works alone, and joins the others when NATS is
// there: they learn that they missed what it said.
func TestStartWithoutNATS(t *testing.T) {
	s := serve(t, -1)
	port := s.Addr().(*net.TCPAddr).Port
	b := connect(t, s)
	gapB := gaps(b)
	s.Shutdown()
	for b.nc.IsConnected() {
		time.Sleep(time.Millisecond)
	}

	a := connect(t, s)
	gapA := gaps(a)
	x := bus.Subject("t", "b", "x")
	atA, _ := listen(t, a, x)
	atB, _ := listen(t, b, x)
	if a.Connected() {
		t.Error("connected to nothing")
	}
	if err := a.Publish(t.Context(), x, []byte("alone")); err == nil {
		t.Error("published to nobody and nothing is wrong")
	}
	want(t, atA, "alone")

	serve(t, port)
	want(t, gapA, "")
	want(t, gapB, "")
	if !a.Connected() {
		t.Error("not connected")
	}
	b.Publish(t.Context(), x, []byte("over"))
	want(t, atA, "over")
	want(t, atB, "over")
}

// Nobody has to read all heads anew because a server is started.
func TestStartIsNoGap(t *testing.T) {
	s := serve(t, -1)
	a := connect(t, s)
	gapA := gaps(a)
	b := connect(t, s)
	gapB := gaps(b)
	x := bus.Subject("t", "b", "x")
	atA, _ := listen(t, a, x)
	b.Publish(t.Context(), x, []byte("1"))
	want(t, atA, "1")
	if len(gapA)+len(gapB) != 0 {
		t.Error("told of a gap")
	}
}
