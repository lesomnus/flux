package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

func roomNames(rooms any) string {
	var out []string
	for _, r := range rooms.([]any) {
		out = append(out, r.(obj)["room"].(string))
	}
	return strings.Join(out, " ")
}

func (e *env) say(token, board, room string, ev obj) obj {
	e.Helper()
	return e.want(200, "POST", roomPath(board, room)+"/events", token, ev)["event"].(obj)
}

func (e *env) id(sub string) string {
	return session.ParticipantID(e.tenant, session.KindUser, sub)
}

// any reads the next frame, whatever it is.
func (s *socket) any() obj {
	s.Helper()
	ctx, cancel := context.WithTimeout(s.Context(), 10*time.Second)
	defer cancel()
	_, raw, err := s.ws.Read(ctx)
	if err != nil {
		s.Fatal(err)
	}
	var o obj
	if err := json.Unmarshal(raw, &o); err != nil {
		s.Fatal(err)
	}
	return o
}

func eventually(t *testing.T, ok func() bool) {
	t.Helper()
	for range 500 {
		if ok() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("it did not happen")
}

func TestCounts(t *testing.T) {
	e := start(t, 0)
	a := e.anon("open", "a")
	m := e.say(a, "open", "글/1", message("1"))
	e.say(a, "open", "글/1", message("2"))
	e.say(a, "open", "글/1", related("m.reaction", m["id"], "key", "+"))
	e.say(a, "open", "글/1", related("m.redaction", m["id"]))

	q := "/v1/boards/open/counts?room=" + url.QueryEscape("글/1") + "&room=x&room=x"
	status, out, h := e.call("GET", q, "", nil)
	rooms := out["rooms"].([]any)
	if status != 200 || h.Get("Cache-Control") != "public, max-age=2" || roomNames(rooms) != "글/1 x" {
		t.Fatal(status, out, h)
	}
	if r := rooms[0].(obj); r["messages"] != 1.0 || r["head_seq"] != 4.0 || r["last_activity"] == nil {
		t.Error(r)
	}
	if r := rooms[1].(obj); r["messages"] != 0.0 || r["last_activity"] != nil {
		t.Error(r)
	}
	if _, _, h := e.call("GET", q, a, nil); h.Get("Cache-Control") != "private, no-store" {
		t.Error(h)
	}
	if r := e.want(200, "GET", roomPath("open", "글/1"), "", nil); r["messages"] != 1.0 || r["last_activity"] == nil {
		t.Error(r)
	}

	e.want(400, "GET", "/v1/boards/open/counts", "", nil)
	e.want(400, "GET", "/v1/boards/open/counts?room=", "", nil)
	e.want(413, "GET", "/v1/boards/open/counts?"+strings.Repeat("room=x&", maxCounts+1), "", nil)
	e.want(401, "GET", "/v1/boards/chat/counts?room=x", "", nil)
	e.want(403, "GET", "/v1/boards/chat/counts?room=x", a, nil)
	e.want(404, "GET", "/v1/boards/nope/counts?room=x", "", nil)

	// Another tenant has a board of the same id, and rooms of the same names.
	other := start(t, 0)
	if r := other.want(200, "GET", q, "", nil)["rooms"].([]any)[0].(obj); r["head_seq"] != 0.0 {
		t.Error(r)
	}
}

func TestRoomLists(t *testing.T) {
	e := start(t, 0)
	a, b := e.user("lobby", "a"), e.user("lobby", "b")
	e.say(a, "lobby", "one", message("1"))
	e.say(b, "lobby", "one", message("2"))
	e.say(b, "lobby", "two", message("1"))
	closed := store.RoomKey{Tenant: e.tenant, Board: "lobby", Room: "shut"}
	yes := true
	if _, err := e.api.Store.SetRoom(t.Context(), closed, store.RoomPatch{Closed: &yes}, "x"); err != nil {
		t.Fatal(err)
	}

	const rooms = "/v1/boards/lobby/rooms"
	status, out, h := e.call("GET", rooms+"?order=name", "", nil)
	if status != 200 || roomNames(out["rooms"]) != "one shut two" || h.Get("Cache-Control") != "public, max-age=2" {
		t.Fatal(status, out, h)
	}
	if r := out["rooms"].([]any)[0].(obj); r["can_write"] != false || r["unread"] != nil || r["read_seq"] != nil {
		t.Error(r)
	}
	out = e.want(200, "GET", rooms+"?order=name", a, nil)
	one, shut := out["rooms"].([]any)[0].(obj), out["rooms"].([]any)[1].(obj)
	if one["can_write"] != true || one["read_seq"] != 1.0 || one["unread"] != 1.0 || one["messages"] != 2.0 {
		t.Error(one)
	}
	if shut["closed"] != true || shut["can_write"] != false || shut["can_react"] != false || shut["last_activity"] != nil {
		t.Error(shut)
	}

	page := e.want(200, "GET", rooms+"?limit=2", "", nil)
	if roomNames(page["rooms"]) != "shut two" {
		t.Error(page)
	}
	next := page["next"].(string)
	if last := e.want(200, "GET", rooms+"?limit=2&cursor="+next, "", nil); roomNames(last["rooms"]) != "one" || last["next"] != nil {
		t.Error(last)
	}
	e.want(400, "GET", rooms+"?order=name&cursor="+next, "", nil)
	e.want(400, "GET", rooms+"?order=x", "", nil)
	e.want(400, "GET", rooms+"?mine=x", "", nil)
	e.want(400, "GET", rooms+"?limit=0", "", nil)

	if out := e.want(200, "GET", rooms+"?mine=1", a, nil); roomNames(out["rooms"]) != "one" {
		t.Error(out)
	}
	if out := e.want(200, "GET", "/v1/boards/lobby/unread", a, nil); roomNames(out["rooms"]) != "one" {
		t.Error(out)
	}
	e.want(200, "PUT", roomPath("lobby", "one")+"/read", a, obj{"seq": 2})
	if out := e.want(200, "GET", "/v1/boards/lobby/unread", a, nil); len(out["rooms"].([]any)) != 0 {
		t.Error(out)
	}

	// Who may not: nobody in particular, boards that did not ask for a list.
	reader := e.want(200, "POST", "/v1/session", "", obj{"board": "lobby"})["token"].(string)
	for _, path := range []string{rooms + "?mine=1", "/v1/boards/lobby/unread", "/v1/boards/lobby/mentions"} {
		e.want(401, "GET", path, "", nil)
		e.want(403, "GET", path, reader, nil)
		e.want(403, "GET", path, e.user("chat", "a"), nil)
	}
	e.want(403, "GET", "/v1/boards/open/rooms", "", nil)
	e.want(403, "GET", "/v1/boards/chat/rooms", e.user("chat", "a"), nil)
	if out := e.want(200, "GET", "/v1/boards/chat/rooms?mine=1", e.user("chat", "a"), nil); len(out["rooms"].([]any)) != 0 {
		t.Error("rooms of another board:", out)
	}

	other := start(t, 0)
	if out := other.want(200, "GET", rooms, "", nil); len(out["rooms"].([]any)) != 0 {
		t.Error("rooms of another tenant:", out)
	}
	if out := other.want(200, "GET", rooms+"?mine=1", other.user("lobby", "a"), nil); len(out["rooms"].([]any)) != 0 {
		t.Error("rooms of another tenant:", out)
	}

	policy := directory.AccessWriters
	if _, err := e.api.Store.SetRoom(t.Context(), store.RoomKey{Tenant: e.tenant, Board: "lobby", Room: "one"}, store.RoomPatch{Write: &policy}, "x"); err != nil {
		t.Fatal(err)
	}
	if r := e.want(200, "GET", rooms+"?mine=1", a, nil)["rooms"].([]any)[0].(obj); r["write"] != "writers" || r["can_write"] != false || r["can_react"] != true {
		t.Error(r)
	}
}

func TestPinningByModerators(t *testing.T) {
	e := start(t, 0)
	w, mod := e.user("staffed", "w", "writer"), e.user("staffed", "m", "moderator")
	path := roomPath("staffed", "r")
	id := e.say(w, "staffed", "r", message("hello"))["id"]
	may := func(token string) any { return e.want(200, "GET", path, token, nil)["can_pin"] }
	if may(w) != false || may(mod) != true {
		t.Error("can_pin")
	}
	e.want(403, "POST", path+"/events", w, related("m.pin", id))
	s := e.join(w, "staffed", "r")
	s.send(obj{"op": "send", "ref": "1", "board": "staffed", "room": "r", "event": related("m.pin", id)})
	if f := s.next("err"); f["code"] != "forbidden" {
		t.Error(f)
	}
	e.say(mod, "staffed", "r", related("m.pin", id))
	e.want(403, "POST", path+"/events", w, related("m.unpin", id))

	// The role may be granted for the room alone.
	who, room := session.ParticipantID(e.tenant, session.KindUser, "w"), "r"
	if _, err := e.api.Store.PutGrant(t.Context(), e.tenant, store.Grant{Participant: who, Role: "moderator", Board: "staffed", Room: &room, CreatedBy: "x"}); err != nil {
		t.Fatal(err)
	}
	e.api.Store.ForgetStanding(e.tenant, who)
	if may(w) != true {
		t.Error("a role of the room does not count")
	}
	e.say(w, "staffed", "r", related("m.unpin", id))

	for board, want := range map[string]string{"staffed": "moderators", "chat": "writers"} {
		if b := e.want(200, "POST", "/v1/session", "", obj{"board": board})["board"].(obj); b["pin"] != want {
			t.Errorf("%s: %v", board, b["pin"])
		}
	}
}

func TestPinning(t *testing.T) {
	e := start(t, 0)
	w, a := e.user("open", "w", "writer"), e.anon("open", "a")
	m := e.say(a, "open", "r", message("hello"))
	path := roomPath("open", "r")
	e.want(403, "POST", path+"/events", a, related("m.pin", m["id"]))
	e.want(400, "POST", path+"/events", w, obj{"id": uuid.NewString(), "type": "m.pin"})
	if ev := e.say(w, "open", "r", related("m.pin", m["id"], "body", "dropped")); ev["target"] != m["id"] || ev["body"] != nil {
		t.Error(ev)
	}
	room := e.want(200, "GET", path, "", nil)
	if pins := room["pins"].([]any); len(pins) != 1 || pins[0].(obj)["body"] != "hello" || room["can_pin"] != false {
		t.Error(room)
	}
	if room := e.want(200, "GET", path, w, nil); room["can_pin"] != true {
		t.Error(room)
	}
	if room := e.want(200, "GET", path, a, nil); room["can_pin"] != false || room["can_write"] != true {
		t.Error(room)
	}
	e.want(403, "POST", path+"/events", a, related("m.unpin", m["id"]))
	e.want(409, "POST", path+"/events", w, related("m.pin", m["id"]))
	e.say(w, "open", "r", related("m.unpin", m["id"]))
	if room := e.want(200, "GET", path, "", nil); len(room["pins"].([]any)) != 0 {
		t.Error(room)
	}
}

func TestMentionsAndReads(t *testing.T) {
	one := start(t, 0)
	two := startWith(t, 0, one.tenant, one.bus)
	u := one.user("chat", "u")
	// Two sockets on two processes, neither subscribed to where it happens.
	near, far := one.join(u, "chat", "elsewhere"), two.join(u, "chat", "elsewhere")
	other := two.join(two.user("chat", "v"), "chat", "elsewhere")
	board := two.join(two.user("lobby", "u"), "lobby", "elsewhere")

	a := one.anon("chat", "a")
	uid := one.id("u")
	m := message("hey")
	m["mentions"] = []string{uid}
	m["mention_users"] = []string{"u", "u"}
	if ev := one.say(a, "chat", "r", m); fmt.Sprint(ev["mentions"]) != "["+uid+"]" {
		t.Error(ev)
	}
	for _, s := range []*socket{near, far} {
		if f := s.next("mention"); f["room"] != "r" || f["event"].(obj)["body"] != "hey" {
			t.Error(f)
		}
	}
	if out := one.want(200, "GET", "/v1/boards/chat/mentions", u, nil); len(out["mentions"].([]any)) != 1 ||
		out["mentions"].([]any)[0].(obj)["read"] != false {
		t.Error(out)
	}
	near.send(obj{"op": "read", "board": "chat", "room": "r", "seq": 1})
	for _, s := range []*socket{near, far} {
		if f := s.next("read"); f["room"] != "r" || f["read_seq"] != 1.0 {
			t.Error(f)
		}
	}
	if out := one.want(200, "GET", "/v1/boards/chat/mentions", u, nil); out["mentions"].([]any)[0].(obj)["read"] != true {
		t.Error(out)
	}
	if out := one.want(200, "GET", "/v1/boards/lobby/mentions", one.user("lobby", "u"), nil); len(out["mentions"].([]any)) != 0 {
		t.Error("mentions of another board:", out)
	}

	// Nothing of it went to anybody else, or to another board.
	for _, s := range []*socket{other, board} {
		s.send(obj{"op": "ping"})
		for op := ""; op != "pong"; {
			var f obj
			if f = s.any(); f["op"] == "mention" || f["op"] == "read" {
				t.Error(f)
			}
			op = f["op"].(string)
		}
	}

	// Who a socket is may change, and mentioning oneself is nothing.
	near.send(obj{"op": "hello", "token": one.user("chat", "w")})
	near.next("ready")
	m = message("w")
	m["mention_users"] = []string{"w"}
	one.say(a, "chat", "r", m)
	near.next("mention")
	if ev := one.say(one.user("chat", "w"), "chat", "r", obj{"id": uuid.NewString(), "type": "m.message", "body": "me", "mention_users": []string{"w"}}); len(ev["mentions"].([]any)) != 0 {
		t.Error(ev)
	}

	bad := message("x")
	bad["mentions"] = []string{"u"}
	one.want(400, "POST", roomPath("chat", "r")+"/events", a, bad)
	many := make([]string, maxMentions+1)
	for i := range many {
		many[i] = fmt.Sprint(i)
	}
	bad = message("x")
	bad["mention_users"] = many
	one.want(413, "POST", roomPath("chat", "r")+"/events", a, bad)

	near.ws.CloseNow()
	far.ws.CloseNow()
	other.ws.CloseNow()
	for _, e := range []*env{one, two} {
		eventually(t, func() bool { return len(e.api.hub.people.of(participantKey{one.tenant, "chat", uid})) == 0 })
	}
}

func TestMetrics(t *testing.T) {
	e := start(t, 0)
	a := e.anon("chat", "a")
	s := e.join(a, "chat", "r")
	s.say("over the socket")
	m := message("over http")
	e.say(a, "chat", "r", m)
	e.say(a, "chat", "r", m)
	e.want(400, "POST", roomPath("chat", "r")+"/events", a, obj{"id": "x"})
	e.want(403, "POST", roomPath("chat", "r")+"/events", e.user("chat", "u"), related("m.pin", m["id"]))
	e.call("GET", "/nowhere", "", nil)

	rec := httptest.NewRecorder()
	e.api.Metrics.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	got := rec.Body.String()
	for _, line := range []string{
		`flux_http_requests_total{route="POST /v1/boards/{board}/rooms/{room}/events",code="200"} 2`,
		`flux_http_requests_total{route="none",code="404"} 1`,
		`flux_sends_total{result="stored"} 2`,
		`flux_sends_total{result="duplicate"} 1`,
		`flux_sends_total{result="invalid"} 1`,
		`flux_sends_total{result="forbidden"} 1`,
		`flux_send_seconds_count 2`,
		`flux_bus_publishes_total{kind="event"} 2`,
		`flux_sockets 1`,
		`flux_subscriptions 1`,
		`flux_db_connections_max 20`,
	} {
		if !strings.Contains(got, line+"\n") {
			t.Errorf("no %s", line)
		}
	}
	if strings.Contains(got, e.tenant) {
		t.Error("a tenant is in the metrics")
	}
	// They are not on the port of the public.
	if st, _, _ := e.call("GET", "/metrics", "", nil); st != 404 {
		t.Error(st)
	}
}
