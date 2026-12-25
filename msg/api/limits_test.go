package api

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/ratelimit"
	"github.com/lesomnus/flux/msg/store"
)

func TestSendRates(t *testing.T) {
	e := start(t, 0)
	b, err := e.api.Directory.Board(t.Context(), "chat")
	if err != nil {
		t.Fatal(err)
	}
	b.Limits = directory.Limits{Participant: ratelimit.MustParse("2/s:3"), Room: ratelimit.MustParse("1/h:4")}

	r := roomPath("chat", "r") + "/events"
	a, c := e.anon("chat", "a"), e.anon("chat", "c")
	var last obj
	for range 3 {
		last = e.want(200, "POST", r, a, message("hi"))["event"].(obj)
	}
	status, out, h := e.call("POST", r, a, message("hi"))
	er, _ := out["error"].(obj)
	if status != 429 || er["code"] != "rate_limited" || er["retry_after"] != 1.0 || h.Get("Retry-After") != "1" {
		t.Errorf("%d %v %v", status, out, h)
	}
	time.Sleep(600 * time.Millisecond)
	// The participant recovered; it and the other share what the room has left.
	e.want(200, "POST", r, a, message("hi"))
	if _, out, h := e.call("POST", r, c, message("hi")); out["error"].(obj)["code"] != "rate_limited" {
		t.Error(out)
	} else if s, _ := strconv.Atoi(h.Get("Retry-After")); s < 3000 {
		t.Error("the hour of the room is not in", h)
	}
	// Taking back works all the same, and so do other rooms.
	time.Sleep(600 * time.Millisecond)
	e.want(200, "POST", r, a, related("m.redaction", last["id"]))
	e.want(200, "POST", roomPath("chat", "other")+"/events", c, message("hi"))

	s := e.join(c, "chat", "r")
	s.send(obj{"op": "send", "ref": 1, "board": "chat", "room": "r", "event": message("hi")})
	if er := s.next("err"); er["code"] != "rate_limited" || er["ref"] != 1.0 || er["retry_after"].(float64) < 3000 {
		t.Error(er)
	}
}

func TestAddressRates(t *testing.T) {
	e := start(t, 0)
	e.api.Limits = Limits{
		Sessions: ratelimit.MustParse("1/h:2"), Sockets: ratelimit.MustParse("1/h:1"), ClientIPHeader: "X-Forwarded-For",
	}
	open := func(from string) int {
		status, _, _ := e.call("POST", "/v1/session", "", obj{"board": "chat"}, "X-Forwarded-For", from)
		return status
	}
	// What the client claims comes before what the proxy adds.
	for i, want := range []int{200, 200, 429, 429} {
		if got := open(fmt.Sprintf("10.0.0.%d, 192.0.2.1", i)); got != want {
			t.Errorf("%d: want %d, got %d", i, want, got)
		}
	}
	if got := open("192.0.2.2"); got != 200 {
		t.Error(got)
	}

	dial := func() (*websocket.Conn, *http.Response, error) {
		return websocket.Dial(t.Context(), strings.Replace(e.url, "http", "ws", 1)+"/v1/ws", nil)
	}
	ws, _, err := dial()
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	if _, res, err := dial(); err == nil || res == nil || res.StatusCode != 429 || res.Header.Get("Retry-After") == "" {
		t.Error(res, err)
	}
}

func TestTypingRate(t *testing.T) {
	e := start(t, 0)
	e.api.Limits.Typing = ratelimit.MustParse("1/h:2")
	s, other := e.join(e.anon("chat", "a"), "chat", "r"), e.join(e.anon("chat", "b"), "chat", "r")
	for range 3 {
		s.send(obj{"op": "typing", "board": "chat", "room": "r", "on": true})
	}
	if er := s.next("err"); er["code"] != "rate_limited" {
		t.Error(er)
	}
	other.next("typing")
	other.next("typing")
}

func TestClientNet(t *testing.T) {
	for _, c := range []struct {
		remote, header, value, want string
	}{
		{"192.0.2.1:80", "", "", "192.0.2.1/32"},
		{"192.0.2.1:80", "", "198.51.100.1", "192.0.2.1/32"},
		{"192.0.2.1:80", "X-Real-Ip", "198.51.100.1", "198.51.100.1/32"},
		{"192.0.2.1:80", "X-Real-Ip", "a, 198.51.100.1:99", "198.51.100.1/32"},
		{"192.0.2.1:80", "X-Real-Ip", "junk", "192.0.2.1/32"},
		{"192.0.2.1:80", "X-Real-Ip", "", "192.0.2.1/32"},
		{"[2001:db8:1:2:3::4]:80", "", "", "2001:db8:1:2::/64"},
		{"[::ffff:192.0.2.1]:80", "", "", "192.0.2.1/32"},
		{"@", "", "", "invalid Prefix"},
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = c.remote
		if c.value != "" {
			r.Header.Set("X-Real-Ip", c.value)
		}
		if got := clientNet(r, c.header).String(); got != c.want {
			t.Errorf("%+v: %s", c, got)
		}
	}
}

func TestSizes(t *testing.T) {
	e := start(t, 0)
	a := e.anon("chat", "a")
	r := roomPath("chat", "r") + "/events"
	m := message(strings.Repeat("x", maxBody))
	m["content"] = strings.Repeat("x", maxContent-2)
	e.want(200, "POST", r, a, m)

	content := message("x")
	content["content"] = strings.Repeat("x", maxContent-1)
	typ := message("x")
	typ["type"] = "a." + strings.Repeat("x", maxType-1)
	for name, c := range map[string]struct {
		status int
		path   string
		body   obj
	}{
		"body":    {413, r, message(strings.Repeat("x", maxBody+1))},
		"content": {413, r, content},
		"key":     {413, r, related("m.reaction", m["id"], "key", strings.Repeat("x", maxKey+1))},
		"type":    {400, r, typ},
		"room":    {400, roomPath("chat", strings.Repeat("x", maxRoom+1)) + "/events", message("x")},
		"request": {413, r, message(strings.Repeat("x", maxEventRequest))},
	} {
		if got, out, _ := e.call("POST", c.path, a, c.body); got != c.status {
			t.Errorf("%s: %d %v", name, got, out)
		}
	}
	e.want(413, "POST", "/v1/session", "", obj{"board": "chat", "seed": strings.Repeat("x", maxSessionRequest)})

	s := e.join(a, "chat", "r")
	s.send(obj{"op": "send", "ref": 1, "board": "chat", "room": "r", "event": content})
	if er := s.next("err"); er["code"] != "too_large" {
		t.Error(er)
	}
	s.send(obj{"op": "send", "ref": strings.Repeat("x", maxRef), "board": "chat", "room": "r", "event": message("x")})
	if er := s.next("err"); er["code"] != "invalid" || er["ref"] != nil {
		t.Error(er)
	}
	s.send(obj{"op": "send", "ref": strings.Repeat("x", maxEventRequest)})
	s.closed()
}

func TestReadingBelowTheFloor(t *testing.T) {
	e := start(t, 0)
	a := e.anon("chat", "a")
	room := roomPath("chat", "r")
	root := e.want(200, "POST", room+"/events", a, message("root"))["event"].(obj)["id"].(string)
	reply := message("reply")
	reply["thread"] = root
	e.want(200, "POST", room+"/events", a, reply)
	e.want(200, "POST", room+"/events", a, message("two"))
	e.want(200, "POST", room+"/events", a, related("m.reaction", root, "key", "+"))
	page := e.want(200, "GET", room+"/events?limit=1", a, nil)

	k := store.RoomKey{Tenant: e.tenant, Board: "chat", Room: "r"}
	if got, err := e.api.Store.SweepRoom(t.Context(), k, directory.Retention{MaxEvents: 3}, 100); err != nil || got.Events != 2 {
		t.Fatal(got, err)
	}

	if out := e.want(200, "GET", room, a, nil); out["head_seq"] != 4.0 || out["floor_seq"] != 2.0 {
		t.Error(out)
	}
	seqs := func(query string) string {
		t.Helper()
		var out []any
		for _, ev := range e.want(200, "GET", room+"/events?"+query, a, nil)["events"].([]any) {
			out = append(out, ev.(obj)["seq"])
		}
		return fmt.Sprint(out...)
	}
	for query, want := range map[string]string{
		"view=log":                        "2 3", // the head is a hole, too
		"view=log&after=0":                "2 3",
		"view=log&after=3":                "",
		"view=log&before=2":               "",
		"view=log&before=9":               "3 2",
		"":                                "3",
		"thread=" + root:                  "2",
		"cursor=" + page["next"].(string): "",
		"order=top":                       "3",
	} {
		if got := seqs(query); got != want {
			t.Errorf("%q: want %q, got %q", query, want, got)
		}
	}
	reply = message("late")
	reply["thread"] = root
	e.want(404, "POST", room+"/events", a, reply)

	s := e.dial()
	s.send(obj{"op": "hello", "token": a})
	s.next("ready")
	s.send(obj{"op": "sub", "board": "chat", "room": "r"})
	if out := s.next("sub"); out["head_seq"] != 4.0 || out["floor_seq"] != 2.0 {
		t.Error(out)
	}
}
