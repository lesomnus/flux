package api

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/lesomnus/flux/msg/ratelimit"
)

// quietUntil reads up to the message and fails if anybody was said to type before it.
func (s *socket) quietUntil(body string) {
	s.Helper()
	ctx, cancel := context.WithTimeout(s.Context(), 10*time.Second)
	defer cancel()
	for {
		_, raw, err := s.ws.Read(ctx)
		if err != nil {
			s.Fatal(err)
		}
		var f obj
		if err := json.Unmarshal(raw, &f); err != nil {
			s.Fatal(err)
		}
		if f["op"] == "typing" {
			s.Fatalf("told of typing: %s", raw)
		}
		if e, ok := f["event"].(obj); ok && f["op"] == "event" && e["body"] == body {
			return
		}
	}
}

func TestTypingNotWanted(t *testing.T) {
	e := start(t, 0)
	e.api.Limits.Typing = ratelimit.Rate{}
	a, b := e.join(e.anon("chat", "a"), "chat", "r"), e.join(e.anon("chat", "b"), "chat", "r")
	c := e.dial()
	c.send(obj{"op": "hello", "token": e.anon("chat", "c")})
	c.next("ready")
	sub := func(more obj) {
		t.Helper()
		f := obj{"op": "sub", "ref": "x", "board": "chat", "room": "r"}
		for k, v := range more {
			f[k] = v
		}
		c.send(f)
		if got := c.next("sub"); got["ref"] != "x" {
			t.Fatal(got)
		}
	}
	types := func() {
		a.send(obj{"op": "typing", "board": "chat", "room": "r", "on": true})
		b.next("typing")
	}

	sub(obj{"typing": false})
	types()
	a.say("1")
	c.quietUntil("1") // and it has the events

	// Another sub for the room says it anew; one that does not say wants them.
	sub(obj{"typing": true})
	types()
	c.next("typing")
	sub(obj{"typing": false})
	types()
	a.say("2")
	c.quietUntil("2")
	sub(nil)
	types()
	c.next("typing")

	// Who is not told may still tell.
	sub(obj{"typing": false})
	c.send(obj{"op": "typing", "board": "chat", "room": "r", "on": true})
	b.next("typing")
}

func TestTypingInALargeRoom(t *testing.T) {
	r := &room{conns: map[*conn]*sock{}}
	frames := func() (n int) {
		r.deliver("", []byte(`{"k":"typing","from":"p"}`+"\n{}"))
		for c := range r.conns {
			n += len(c.out.take())
		}
		return n
	}
	var last *conn
	for range maxTypingSockets {
		last = &conn{out: queue{more: make(chan struct{}, 1)}}
		r.conns[last] = &sock{}
		r.hear(last, true)
	}
	if n := frames(); n != maxTypingSockets {
		t.Error("at the limit:", n)
	}

	more := &conn{out: queue{more: make(chan struct{}, 1)}}
	r.conns[more] = &sock{}
	if n := frames(); n != maxTypingSockets {
		t.Error("one more that does not want them:", n)
	}
	r.hear(more, true)
	if n := frames(); n != 0 {
		t.Error("past the limit:", n)
	}
	r.deliver("", []byte(`{"k":"event"}`+"\n{}"))
	if len(more.out.take()) != 1 {
		t.Error("no event past the limit")
	}
	for c := range r.conns {
		c.out.take()
	}

	h := &hub{}
	h.leave(last, r)
	h.leave(last, r) // twice counts once
	if n := frames(); r.typing != maxTypingSockets || n != maxTypingSockets {
		t.Error("after one left:", r.typing, n)
	}
	r.hear(last, true) // it is not in the room any more
	if r.typing != maxTypingSockets || r.has(last) {
		t.Error("back in the room")
	}
}
