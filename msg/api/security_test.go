package api

import (
	"encoding/base64"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/ratelimit"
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

func isCursor(v string) bool {
	return strings.HasPrefix(v, base64.RawURLEncoding.EncodeToString([]byte(`["`)))
}

// Whatever is in a URL or a body, it is the caller's mistake and not an outage, which
// would be an error in the log for each.
func TestNoInputIsAnOutage(t *testing.T) {
	e := startAdmin(t)
	a := e.anon("found", "s")
	e.post("found", "r", a, "x")
	b64 := func(s string) string { return base64.RawURLEncoding.EncodeToString([]byte(s)) }
	values := []string{
		"\x00", "a\x00b", "\xff", "'; DROP TABLE events; --", "%", `\`, "9223372036854775807", "-9223372036854775808",
		"99999999999999999999", "-1", "NaN", "0001-01-01", "9999-12-31", "2026-02-30", strings.Repeat("x", 5000),
		uuid.Nil.String(), "p_" + strings.Repeat("a", 26), "top", "recent", "name", "true", "all", "log", "new", "old",
	}
	for _, list := range []string{
		"held", "names", "seen", "by", "mentions", "reports", "search", "log", "b", "g", "f", "tenants", "deliveries",
		"rooms/name", "rooms/recent", "all/name", "all/recent", "members", "blocks",
	} {
		for _, key := range []string{
			`"\u0000"`, `-9223372036854775808`, `9223372036854775807`, `"9999-12-31T23:59:59Z",1`, `"0001-01-01T00:00:00Z","\u0000"`,
			`"0000-01-01T00:00:00Z",-1,-1`, `"9999-12-31T23:59:59Z","\u0000",1`, `"9999-12-31T23:59:59Z",1,1`, `"\u0000","\u0000"`, `null`, `null,null`, `null,null,null`,
		} {
			values = append(values, b64(`["`+list+`",`+key+`]`))
		}
	}
	params := []string{
		"room", "board", "cursor", "before", "after", "limit", "order", "prefix", "name", "kind", "role", "user", "participant",
		"id", "from", "to", "q", "thread", "view", "mine",
	}
	tenant, board := e.of(e.a, ""), "/v1/admin/boards/found"
	get := map[string]string{
		roomPath("found", "r"): "", roomPath("found", "r") + "/events": "", roomPath("found", "r") + "/events?order=top": "",
		roomPath("found", "r") + "/events?view=log": "", roomPath("found", "r") + "/held": a,
		"/v1/boards/found/counts": "", "/v1/boards/found/rooms": a, "/v1/boards/found/rooms?mine=all": a,
		"/v1/boards/found/rooms?mine=all&order=name": a, "/v1/boards/found/unread": a,
		"/v1/boards/found/mentions": a, "/v1/boards/found/blocks": a, board + "/rooms/r/members": e.admin, "/v1/boards/found/search?q=ab": a,
		board + "/rooms": e.admin, board + "/rooms?order=recent": e.admin, board + "/filters": e.admin, board + "/usage": e.admin,
		board + "/rooms/r/events": e.admin, tenant + "/grants": e.admin, tenant + "/bans": e.admin,
		tenant + "/participants": e.admin, tenant + "/participants?name=a": e.admin, tenant + "/participants/x/events": e.admin,
		tenant + "/usage": e.admin, tenant + "/log": e.admin, tenant + "/search?q=ab": e.admin, tenant + "/reports": e.admin,
		tenant + "/held": e.admin, tenant + "/webhooks/1/deliveries": e.admin,
		"/v1/admin/tenants": e.operator, "/v1/admin/usage": e.operator,
	}
	var (
		bad   sync.Map
		wg    sync.WaitGroup
		slots = make(chan struct{}, 16)
	)
	check := func(what, method, path, token string, body any) {
		slots <- struct{}{}
		wg.Go(func() {
			defer func() { <-slots }()
			if got, _, _ := e.call(method, path, token, body); got >= 500 {
				if _, again := bad.LoadOrStore(what, true); !again {
					t.Errorf("%d: %s %.200s %.100v", got, method, path, body)
				}
			}
		})
	}
	e.api.Limits.Searches = ratelimit.Rate{}
	for path, token := range get {
		sep := "?"
		if strings.Contains(path, "?") {
			sep = "&"
		}
		for i, p := range params {
			for j, v := range values {
				if isCursor(v) && p != "cursor" && (p != "before" || !strings.Contains(path, "/search")) {
					continue
				}
				if !isCursor(v) && (i+j+len(path))%4 != 0 {
					continue // all of them take half a minute
				}
				check(path+p, "GET", path+sep+p+"="+url.QueryEscape(v), token, nil)
			}
		}
	}
	for _, v := range values {
		if len(v) > 1000 {
			continue
		}
		v := url.PathEscape(v)
		for _, path := range []string{
			"/v1/boards/" + v + "/rooms/r", "/v1/boards/found/rooms/" + v, "/v1/boards/found/files/" + v + "/x",
			"/v1/boards/found/rooms/r/files/" + v,
		} {
			check(path, "GET", path, "", nil)
		}
		for _, path := range []string{
			"/v1/admin/tenants/" + v + "/bans", "/v1/admin/boards/" + v + "/rooms", board + "/rooms/" + v,
			tenant + "/participants/" + v, tenant + "/webhooks/" + v + "/deliveries",
		} {
			check(path, "GET", path, e.operator, nil)
		}
		for _, path := range []string{board + "/filters/", tenant + "/bans/", tenant + "/grants/", tenant + "/webhooks/"} {
			check(path, "DELETE", path+v, e.admin, nil)
		}
		for _, path := range []string{"/redact", "/pin", "/dismiss"} {
			check(path, "POST", board+"/rooms/r/events/"+v+path, e.admin, obj{})
		}
	}
	for _, v := range []string{"a\x00b", "\ufffd", strings.Repeat("x", 9000)} {
		for path, bodies := range map[string][]obj{
			tenant + "/bans":         {{"participant": v}, {"user": v}, {"user": "u", "reason": v}, {"user": "u", "board": v}, {"user": "u", "board": "found", "room": v}, {"user": "u", "kind": v}},
			tenant + "/grants":       {{"user": v, "role": "writer"}, {"user": "u", "role": v}, {"user": "u", "role": "writer", "board": v}, {"user": "u", "role": "writer", "board": "found", "room": v}},
			tenant + "/webhooks":     {{"url": "https://example.com/" + v, "kinds": []string{"message"}}, {"url": "https://example.com/", "kinds": []string{v}}, {"url": "https://example.com/", "events": []string{v}, "boards": []string{v}}},
			board + "/filters":       {{"pattern": v, "action": "reject"}, {"pattern": "x", "action": v}, {"patterns": []string{v}, "action": "hold"}, {"filters": []obj{{"pattern": v, "action": "hold"}}}},
			tenant + "/held/approve": {{"ids": []string{v}}, {"ids": []any{1e18}}},
		} {
			for _, body := range bodies {
				check(path, "POST", path, e.admin, body)
			}
		}
		for _, body := range []obj{
			{"board": "found", "seed": v}, {"board": "found", "seed": "s", "name": v}, {"board": v}, {"board": "found", "user_token": v},
		} {
			check("session", "POST", "/v1/session", "", body)
		}
		id := uuid.NewString
		for _, body := range []obj{
			{"id": id(), "type": "a." + v, "body": "x"}, {"id": id(), "type": "m.message", "body": "x", "mentions": []string{v}},
			{"id": id(), "type": "m.message", "body": "x", "mention_users": []string{v}}, {"id": id(), "type": "m.message", "body": v},
			{"id": id(), "type": "m.reaction", "target": id(), "key": v}, {"id": id(), "type": "a.b", "content": obj{v: v}},
		} {
			check("send", "POST", roomPath("found", "r")+"/events", a, body)
		}
		check("read", "PUT", roomPath("found", "r")+"/read", a, obj{"seq": int64(9223372036854775807)})
	}
	wg.Wait()
	if e.scalar(`SELECT count(*) FROM events WHERE type = 'm.message' AND body = 'x'`) == 0 {
		t.Error("no events left")
	}
}

// An id is good only in its own room, whoever guessed or was told it.
func TestIdsOfOtherRooms(t *testing.T) {
	e := startAdmin(t)
	a, there := e.anon("chat", "s"), e.anon("open", "s")
	id := e.post("open", "r", there, "of another board")
	other := e.post("chat", "other", a, "of another room")
	here := e.post("chat", "r", a, "here")
	for _, id := range []string{id, other} {
		for _, ev := range []obj{
			related("m.reaction", id, "key", "+"), related("m.edit", id, "body", "y"), related("m.redaction", id),
			{"id": uuid.NewString(), "type": "m.message", "body": "x", "thread": id},
		} {
			if got, out, _ := e.call("POST", roomPath("chat", "r")+"/events", a, ev); got != 404 && got != 400 {
				t.Error(got, ev, out)
			}
		}
		e.want(404, "POST", roomPath("chat", "r")+"/events/"+id+"/report", e.anon("chat", "x"), nil)
		for _, what := range []string{"redact", "pin", "unpin", "dismiss"} {
			if got, out, _ := e.call("POST", adminRoom("chat", "r")+"/events/"+id+"/"+what, e.admin, obj{}); got != 404 && got != 400 {
				t.Error(got, what, out)
			}
		}
		if got, out, _ := e.call("GET", roomPath("chat", "r")+"/events?thread="+id, a, nil); got == 200 && len(out["events"].([]any)) != 0 {
			t.Error(out)
		}
		// Sent again under a taken id, it does not answer what is there.
		m := message("mine")
		m["id"] = id
		if got, out, _ := e.call("POST", roomPath("chat", "r")+"/events", e.anon("chat", "x"), m); got == 200 && out["event"].(obj)["body"] != "mine" {
			t.Error(out)
		}
	}
	// Nor may somebody else have what is under their id in the same room.
	m := message("theirs")
	m["id"] = here
	if got, out, _ := e.call("POST", roomPath("chat", "r")+"/events", e.anon("chat", "x"), m); got == 200 {
		t.Error(out)
	}
}

// What a page of messages, a socket and the lists of staff say of a file, somebody else
// cannot use.
func TestFilesOfOthers(t *testing.T) {
	e := startFiles(t, "dir", time.Hour)
	a, b := e.anon("pics", "a"), e.anon("pics", "b")
	id := e.upload("pics", "r", a, "x.png", "image/png", picture())
	refused := func(room, token string) {
		t.Helper()
		if got, out, _ := e.call("POST", roomPath("pics", room)+"/events", token, carrying("x", id)); got == 200 {
			t.Error(room, out)
		}
	}
	refused("r", b)
	refused("other", a)
	e.want(404, "GET", roomPath("pics", "other")+"/files/"+id, a, nil)
	e.want(404, "GET", roomPath("pics", "r")+"/files/"+id, b, nil)
	link := urlOf(e.send("pics", "r", a, carrying("x", id)))
	for _, l := range []string{
		strings.Replace(link, "/boards/pics/", "/boards/gallery/", 1), strings.Replace(link, "/boards/pics/", "/boards/theirs/", 1),
		strings.Split(link, "?")[0], strings.Replace(link, id, uuid.NewString(), 1),
	} {
		if got, _, _ := e.get(l); got == 200 {
			t.Error(l)
		}
	}
}
