package api

import (
	"net"
	"net/url"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/lesomnus/flux/msg/store"
)

// gate is between a server and its database.
type gate struct{ sync.RWMutex }

// startBehindGate is [start] with a database that says nothing while the gate is locked. It
// has to be open at the end, or the server waits for its connections to close.
func startBehindGate(t *testing.T) (*env, *gate) {
	t.Helper()
	at, err := url.Parse(os.Getenv("FLUX_TEST_DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	if at.Host == "" {
		t.Skip("FLUX_TEST_DATABASE_URL is not set; run scripts/test.sh")
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	g, host := &gate{}, at.Host
	pass := func(to, from net.Conn) {
		defer to.Close()
		defer from.Close()
		buf := make([]byte, 32<<10)
		for {
			n, err := from.Read(buf)
			g.RLock() // waits while it is locked
			g.RUnlock()
			if _, werr := to.Write(buf[:n]); err != nil || werr != nil {
				return
			}
		}
	}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			db, err := net.Dial("tcp", host)
			if err != nil {
				c.Close()
				continue
			}
			go pass(db, c)
			go pass(c, db)
		}
	}()
	at.Host = l.Addr().String()
	t.Setenv("FLUX_TEST_DATABASE_URL", at.String())
	e := start(t, 0)
	e.api.opTimeout = time.Second // nobody has called yet
	return e, g
}

// takesTheLimit checks that f takes the time limit, and not much more.
func (e *env) takesTheLimit(what string, f func()) {
	e.Helper()
	begun := time.Now()
	f()
	if took := time.Since(begun); took < 800*time.Millisecond || took > 5*time.Second {
		e.Errorf("%s: it took %v", what, took)
	}
}

// A frame ends when its time is over, whatever it waits for, and those behind it go on.
func TestSocketHangingDatabase(t *testing.T) {
	e, g := startBehindGate(t)
	id, token := e.whoami("chat", "a")
	e.post("chat", "r", token, "makes the room")
	s := e.join(token, "chat", "r")
	unavailable := func(f obj, ref any) {
		t.Helper()
		if f["op"] != "err" || f["code"] != "unavailable" || f["ref"] != ref || f["retry_after"] == nil {
			t.Error(f)
		}
	}

	// Whether one may enter a room that nothing is remembered of.
	for _, op := range []string{"sub", "send", "typing", "read"} {
		f := obj{"op": op, "ref": op, "board": "chat", "room": "for " + op, "event": message(op), "seq": 1, "on": true}
		g.Lock()
		e.takesTheLimit(op, func() {
			s.send(f)
			s.send(obj{"op": "ping"})
			unavailable(s.next("err", op, "ack"), op)
			s.next("pong")
		})
		g.Unlock()
	}
	s.send(obj{"op": "sub", "ref": "again", "board": "chat", "room": "for sub"})
	if f := s.next("sub", "err"); f["op"] != "sub" {
		t.Error(f)
	}

	// The bans, when a session is renewed. The one from before is still good.
	e.api.Store.ForgetStanding(e.tenant, id)
	g.Lock()
	e.takesTheLimit("renewal", func() {
		s.send(obj{"op": "hello", "token": token})
		unavailable(s.next("err", "ready"), nil)
	})
	g.Unlock()
	s.send(obj{"op": "send", "ref": "1", "board": "chat", "room": "r", "event": message("still here")})
	if f := s.next("ack", "err"); f["op"] != "ack" {
		t.Error(f)
	}

	// The rooms, when it is renewed: a client takes an `unsub` for final, so none is sent.
	for _, r := range []string{"r", "for sub"} {
		e.api.Store.ForgetRoom(store.RoomKey{Tenant: e.tenant, Board: "chat", Room: r})
	}
	g.Lock()
	e.takesTheLimit("rooms", func() {
		s.send(obj{"op": "hello", "token": token})
		if f := s.next("ready", "unsub", "err"); f["op"] != "ready" {
			t.Error(f)
		}
	})
	g.Unlock()
	e.post("chat", "r", token, "heard")
	if f := s.next("event", "unsub"); f["op"] != "event" || f["event"].(obj)["body"] != "heard" {
		t.Error(f)
	}

	// The bans, when it is the first hello.
	e.api.Store.ForgetStanding(e.tenant, id)
	first := e.dial()
	g.Lock()
	e.takesTheLimit("hello", func() {
		first.send(obj{"op": "hello", "token": token})
		unavailable(first.next("err", "ready"), nil)
		first.closed()
	})
	g.Unlock()
}

// The way in is the same over HTTP.
func TestHangingDatabase(t *testing.T) {
	e, g := startBehindGate(t)
	token := e.anon("chat", "a")
	for _, c := range []struct {
		method, path, token string
		body                obj
	}{
		{"POST", "/v1/session", "", obj{"board": "chat", "seed": "b"}},
		{"POST", roomPath("chat", "r") + "/events", token, message("x")},
		{"PUT", roomPath("chat", "r") + "/read", token, obj{"seq": 1}},
	} {
		g.Lock()
		e.takesTheLimit(c.path, func() {
			status, out, _ := e.call(c.method, c.path, c.token, c.body)
			if status != 503 || codeIn(out) != "unavailable" {
				t.Error(c.path, status, out)
			}
		})
		g.Unlock()
	}
}
