package api

import (
	"encoding/base64"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// Tests in this file attack the server. docs/security.md has what they are about.

func nested(n int) string { return strings.Repeat("[", n) + "1" + strings.Repeat("]", n) }

// One such event made every answer it was in an empty one.
func TestDeepContentIsRefused(t *testing.T) {
	e := start(t, 0)
	a := e.anon("open", "s")
	r := roomPath("open", "r")
	send := func(status int, content string) {
		t.Helper()
		e.want(status, "POST", r+"/events", a, `{"id":"`+uuid.NewString()+`","type":"a.b","content":`+content+`}`)
	}
	send(400, nested(9998))
	send(400, nested(101))
	send(200, nested(100))
	send(200, `"\"`+strings.Repeat("[", 200)+`"`)
	send(200, `[`+strings.Repeat("[],", 200)+`{}]`)
	if out := e.want(200, "GET", r+"/events?view=log", "", nil); len(out["events"].([]any)) != 3 {
		t.Error(out)
	}
}

func TestAnswersAreNotSniffed(t *testing.T) {
	e := startAdmin(t)
	for _, to := range [][2]string{{roomPath("open", "r"), ""}, {roomPath("nope", "r"), ""}, {e.of(e.a, "/export"), e.admin}} {
		if _, _, h := e.call("GET", to[0], to[1], nil); h.Get("X-Content-Type-Options") != "nosniff" {
			t.Error(to[0], h)
		}
	}
}

// A client that does not read holds up the goodbye. It could go on writing meanwhile.
func TestNothingIsTakenAfterTheGoodbye(t *testing.T) {
	e := start(t, 0)
	s := e.join(e.anon("chat", "a"), "chat", "r")
	var c *conn
	e.api.hub.mu.Lock()
	for v := range e.api.hub.conns {
		c = v
	}
	e.api.hub.mu.Unlock()
	pad := []byte(`{"op":"pad","p":"` + strings.Repeat("x", 100<<10) + `"}`)
	for range 200 { // more than the kernel's buffers have room for
		c.enqueue(pad)
	}
	c.expireNow()

	m := message("too late")
	s.send(obj{"op": "send", "ref": "x", "board": "chat", "room": "r", "event": m})
	time.Sleep(300 * time.Millisecond)
	if n := e.scalar(`SELECT count(*) FROM events WHERE id = $1`, m["id"]); n != 0 {
		t.Error("the event was stored")
	}
}

func (c *conn) expireNow() {
	s := *c.sess.Load()
	s.ExpiresAt = time.Now()
	c.sess.Store(&s)
	c.expire()
}

// It was an outage to the client, and an error in the log for each such request.
func TestAMadeUpCursorIsInvalid(t *testing.T) {
	e := start(t, 0)
	a := e.anon("open", "s")
	e.post("open", "r", a, "x")
	for _, c := range []string{"top 99999999999 1", "top -99999999999 1", "top 1 99999999999999999999", "top 1", "top a b"} {
		cursor := base64.RawURLEncoding.EncodeToString([]byte(c))
		if got, out, _ := e.call("GET", roomPath("open", "r")+"/events?order=top&cursor="+cursor, "", nil); got != 400 {
			t.Error(c, got, out)
		}
	}
}
