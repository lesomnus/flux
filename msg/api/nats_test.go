package api

import (
	"net"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/nats-io/nats-server/v2/server"

	"github.com/lesomnus/flux/msg/bus/natsbus"

	"github.com/lesomnus/flux/msg/store"
)

func serveNATS(t *testing.T, port int) *server.Server {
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

func startOnNATS(t *testing.T, tenant string, s *server.Server) *env {
	t.Helper()
	b, err := natsbus.Connect(natsbus.Options{URL: s.ClientURL()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { b.Close() })
	return startWith(t, 0, tenant, &flakyBus{Bus: b})
}

// say sends a message and waits for the ack and for the event itself, which the sender hears
// as well. Either may come first.
func (s *socket) say(body string) {
	s.Helper()
	m := message(body)
	s.send(obj{"op": "send", "board": "chat", "room": "r", "event": m})
	for acked, heard := false, false; !acked || !heard; {
		f := s.next("ack", "event")
		if f["event"].(obj)["id"] != m["id"] {
			continue
		}
		if f["op"] == "ack" {
			acked = true
		} else {
			heard = true
		}
	}
}

func (s *socket) hears(body string) {
	s.Helper()
	if ev := s.next("event")["event"].(obj); ev["body"] != body {
		s.Fatalf("want %q, got %v", body, ev)
	}
}

func (s *socket) counts(n float64) {
	s.Helper()
	for s.next("presence")["count"] != n {
	}
}

func TestNATS(t *testing.T) {
	ns := serveNATS(t, -1)
	tenant := "nats-" + uuid.NewString()
	one, two := startOnNATS(t, tenant, ns), startOnNATS(t, tenant, ns)
	a := one.join(one.anon("chat", "a"), "chat", "r")
	// The first event after the answer to a subscription is heard, whoever took it in.
	b := two.join(two.anon("chat", "b"), "chat", "r")
	a.say("over")
	b.hears("over")
	b.say("and back")
	a.hears("and back")

	a.send(obj{"op": "typing", "board": "chat", "room": "r", "on": true})
	b.next("typing")
	// A server none of whose sockets want them drops what the others say.
	b.send(obj{"op": "sub", "board": "chat", "room": "r", "typing": false})
	b.next("sub")
	a.send(obj{"op": "typing", "board": "chat", "room": "r", "on": true})
	a.say("after typing")
	b.quietUntil("after typing")

	// So is what is for a participant, on whatever server the socket is.
	m := message("hey")
	m["mention_users"] = []string{"u"}
	u := two.join(two.user("chat", "u"), "chat", "elsewhere")
	one.say(one.anon("chat", "a"), "chat", "r", m)
	if f := u.next("mention"); f["room"] != "r" || f["event"].(obj)["body"] != "hey" {
		t.Error(f)
	}

	c := two.join(two.anon("chat", "c"), "chat", "r")
	a.counts(3)
	b.counts(3)
	c.send(obj{"op": "unsub", "board": "chat", "room": "r"})
	a.counts(2)
	// A process that dies says nothing, and is forgotten after three intervals.
	two.bus.Close()
	a.counts(1)
}

func TestNATSReconnect(t *testing.T) {
	ns := serveNATS(t, -1)
	tenant := "nats-" + uuid.NewString()
	one, two := startOnNATS(t, tenant, ns), startOnNATS(t, tenant, ns)
	a := one.join(one.anon("chat", "a"), "chat", "r")
	near := one.join(one.anon("chat", "n"), "chat", "r")
	b := two.join(two.anon("chat", "b"), "chat", "r")

	port := ns.Addr().(*net.TCPAddr).Port
	ns.Shutdown()
	ns.WaitForShutdown()
	a.say("into the void")
	near.hears("into the void") // the same process needs no NATS

	// The room stays quiet, and still b learns that it is behind.
	serveNATS(t, port)
	if at := b.next("sub"); at["head_seq"] != 1.0 || at["room"] != "r" || at["ref"] != nil {
		t.Errorf("%v", at)
	}
	a.say("again")
	b.hears("again")
}

// A server that starts while NATS is away serves, and says that it is alone. Once NATS is
// there its sockets learn what they missed.
func TestStartWithoutNATS(t *testing.T) {
	ns := serveNATS(t, -1)
	tenant := "nats-" + uuid.NewString()
	one := startOnNATS(t, tenant, ns)
	a := one.join(one.anon("chat", "a"), "chat", "r")
	port := ns.Addr().(*net.TCPAddr).Port
	ns.Shutdown()
	ns.WaitForShutdown()

	b, err := natsbus.Connect(natsbus.Options{URL: ns.ClientURL()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { b.Close() })
	two := startWith(t, 0, tenant, &flakyBus{Bus: b})
	if h := two.want(200, "GET", "/healthz", "", nil); h["status"] != "ok" || h["bus"] != "away" {
		t.Errorf("%v", h)
	}
	near, late := two.join(two.anon("chat", "n"), "chat", "r"), two.join(two.anon("chat", "l"), "chat", "r")
	near.say("alone")
	late.hears("alone")

	serveNATS(t, port)
	if at := a.next("sub"); at["head_seq"] != 1.0 || at["ref"] != nil {
		t.Errorf("%v", at)
	}
	a.say("together")
	late.hears("together")
	if h := two.want(200, "GET", "/healthz", "", nil); h["bus"] != nil {
		t.Errorf("%v", h)
	}
}

// What a shadow banned participant sends reaches its own sockets on every server, and no
// others.
func TestShadowOverNATS(t *testing.T) {
	ns := serveNATS(t, -1)
	tenant := "nats-" + uuid.NewString()
	one, two := startOnNATS(t, tenant, ns), startOnNATS(t, tenant, ns)
	sly := one.anon("chat", "sly")
	if _, err := one.api.Store.PutSanction(t.Context(), tenant, store.Sanction{
		Participant: one.partOf(sly), Kind: store.Shadow, CreatedBy: "staff/x",
	}); err != nil {
		t.Fatal(err)
	}
	b, mine := two.join(two.anon("chat", "b"), "chat", "r"), two.join(two.anon("chat", "sly"), "chat", "r")
	one.post("chat", "r", sly, "psst")
	mine.hears("psst")
	one.post("chat", "r", one.anon("chat", "a"), "hello")
	b.hears("hello") // and nothing before it
}
