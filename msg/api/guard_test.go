package api

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/msg/webhook"
)

func guardPath(board string) string { return "/v1/admin/boards/" + board + "/guard" }

func (e *adminEnv) guard(board string, set obj) obj {
	e.Helper()
	return e.want(200, "PATCH", guardPath(board), e.admin, set)
}

// sent sends a message and returns the status and the event or the error.
func (e *env) sent(board, room, token string, m obj) (int, obj) {
	e.Helper()
	status, out, _ := e.call("POST", roomPath(board, room)+"/events", token, m)
	if status != 200 {
		return status, out["error"].(obj)
	}
	return status, out["event"].(obj)
}

func (e *adminEnv) logged(action string) (found []obj) {
	e.Helper()
	for _, v := range list(e.want(200, "GET", e.of(e.a, "/log?limit=200"), e.admin, nil), "log") {
		if v.(obj)["action"] == action {
			found = append(found, v.(obj))
		}
	}
	return found
}

func TestSlowMode(t *testing.T) {
	e := startAdmin(t)
	ann, bob := e.anon("chat", "ann"), e.anon("chat", "bob")
	r := roomPath("chat", "r")
	if out := e.want(200, "GET", r, ann, nil); out["slow_mode"] != 0.0 || out["slow_wait"] != 0.0 {
		t.Error(out)
	}
	sock := e.join(ann, "chat", "r")
	out := e.want(200, "PATCH", adminRoom("chat", "r"), e.mod, obj{"slow_mode": 600})
	if out["slow_mode"] != 600.0 || out["effective"].(obj)["slow_mode"] != 600.0 {
		t.Error(out)
	}
	if f := sock.next("room"); f["slow_mode"] != 600.0 {
		t.Error(f)
	}
	m := message("one")
	if s, _ := e.sent("chat", "r", ann, m); s != 200 {
		t.Fatal(s)
	}
	s, er := e.sent("chat", "r", ann, message("two"))
	if wait, _ := er["retry_after"].(float64); s != 429 || er["code"] != "rate_limited" || er["reason"] != "slow_mode" || wait < 590 || wait > 600 {
		t.Error(s, er)
	}
	// One that is sent again is not a second one, and reactions and edits go on.
	if out := e.want(200, "POST", r+"/events", ann, m); out["duplicate"] != true {
		t.Error(out)
	}
	e.want(200, "POST", r+"/events", ann, related("m.edit", m["id"], "body", "1"))
	e.want(200, "POST", r+"/events", ann, related("m.reaction", m["id"], "key", "a"))
	if out := e.want(200, "GET", r, ann, nil); out["slow_mode"] != 600.0 || out["slow_wait"].(float64) < 590 {
		t.Error(out)
	}
	if out := e.want(200, "GET", r, bob, nil); out["slow_wait"] != 0.0 {
		t.Error(out)
	}
	// One that is refused for another reason costs nothing.
	e.want(400, "POST", r+"/events", bob, message(""))
	if s, _ := e.sent("chat", "r", bob, message("hi")); s != 200 {
		t.Error(s)
	}
	// Not in other rooms, not for writers.
	if s, _ := e.sent("chat", "r2", ann, message("two")); s != 200 {
		t.Error(s)
	}
	w := e.user("chat", "wendy", "writer")
	for range 3 {
		if s, er := e.sent("chat", "r", w, message("news")); s != 200 {
			t.Error(er)
		}
	}
	if out := e.want(200, "GET", r, w, nil); out["slow_wait"] != 0.0 {
		t.Error(out)
	}
	// The board's, and a room that has none.
	e.guard("chat", obj{"slow_mode": 60})
	e.want(200, "PATCH", adminRoom("chat", "r"), e.mod, obj{"slow_mode": 0})
	if out := e.want(200, "GET", r, ann, nil); out["slow_mode"] != 0.0 {
		t.Error(out)
	}
	if s, _ := e.sent("chat", "r", ann, message("three")); s != 200 {
		t.Error(s)
	}
	if out := e.want(200, "PATCH", adminRoom("chat", "r"), e.mod, obj{"slow_mode": nil}); out["slow_mode"] != nil || out["effective"].(obj)["slow_mode"] != 60.0 {
		t.Error(out)
	}
	e.want(400, "PATCH", adminRoom("chat", "r"), e.mod, obj{"slow_mode": -1})
	e.want(400, "PATCH", adminRoom("chat", "r"), e.mod, obj{"slow_mode": 21601})
	e.want(404, "PATCH", adminRoom("chat", "r"), e.stranger, obj{"slow_mode": 1})
}

// TestShadowBanIsSecret goes through every read of docs/protocol.md.
func TestShadowBanIsSecret(t *testing.T) {
	e := startAdmin(t)
	const secret = "zzshadowzz"
	id, sly := e.whoami("found", "sly")
	bobID, bob := e.whoami("found", "bob")
	r := roomPath("found", "r")
	root := e.post("found", "r", bob, "hello there") // 1
	own := e.post("found", "r", sly, "before all")   // 2
	watch, mine := e.join(bob, "found", "r"), e.join(sly, "found", "r")
	before := e.want(200, "GET", r, bob, nil)

	ban := e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": id, "kind": "shadow", "board": "found", "reason": "spam"})
	if ban["kind"] != "shadow" {
		t.Error(ban)
	}
	e.want(400, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": id, "kind": "shadow", "board": "found", "room": "r"})
	// Nothing tells the one it is about: not a frame, not the room, not a new session.
	if out := e.want(200, "GET", r, sly, nil); out["refused"] != nil || out["can_write"] != true {
		t.Error(out)
	}
	e.anon("found", "sly")

	// Every kind of event, with acknowledgements as ever.
	send := func(m obj) obj {
		t.Helper()
		s, ev := e.sent("found", "r", sly, m)
		if s != 200 || ev["held"] != nil || ev["seq"].(float64) < 3 || ev["id"] != m["id"] {
			t.Fatal(s, ev)
		}
		return ev
	}
	m := message(secret + " one")
	m["mentions"] = []string{bobID}
	if ev := send(m); ev["seq"] != 3.0 {
		t.Error(ev)
	}
	if f := mine.next("event")["event"].(obj); f["id"] != m["id"] || f["body"] != m["body"] {
		t.Error("the own socket is not told as usual", f)
	}
	reply := message(secret + " reply")
	reply["thread"] = root
	send(reply)
	below := message(secret + " below my own")
	below["thread"] = m["id"]
	send(below)
	like := related("m.reaction", root, "key", secret)
	send(like)
	if s, er := e.sent("found", "r", sly, related("m.reaction", root, "key", secret)); s != 409 || er["event_id"] != like["id"] {
		t.Error(s, er)
	}
	send(related("m.edit", own, "body", secret+" edit"))
	send(obj{"id": uuid.NewString(), "type": "x.custom", "body": secret})
	mine.send(obj{"op": "send", "ref": 9, "board": "found", "room": "r", "event": message(secret + " by socket")})
	if ack := mine.next("ack"); ack["event"].(obj)["held"] != nil || ack["event"].(obj)["seq"].(float64) < 3 {
		t.Error(ack)
	}
	if out := e.want(200, "POST", r+"/events", sly, m); out["duplicate"] != true || out["event"].(obj)["held"] != nil {
		t.Error(out)
	}
	mine.send(obj{"op": "typing", "board": "found", "room": "r", "on": true})
	e.want(200, "POST", r+"/events/"+root+"/report", sly, obj{"reason": secret}) // hides with one report here
	// A room whose name is the message.
	if s, _ := e.sent("found", secret, sly, message("x")); s != 200 {
		t.Error(s)
	}

	// Nobody else finds any of it.
	readers := map[string]string{"bob": bob, "nobody": ""}
	paths := []string{
		r, r + "/events?view=log", r + "/events?view=log&before=100", r + "/events", r + "/events?order=old", r + "/events?order=top",
		r + "/events?thread=" + root, r + "/events?thread=" + m["id"].(string),
		"/v1/boards/found/counts?room=r&room=" + secret, r + "/search?q=" + secret, "/v1/boards/found/search?q=" + secret,
	}
	for who, token := range readers {
		more := paths
		if token != "" {
			more = append([]string{r + "/held", "/v1/boards/found/rooms?mine=1", "/v1/boards/found/unread", "/v1/boards/found/mentions"}, paths...)
		}
		for _, p := range more {
			status, out, _ := e.call("GET", p, token, nil)
			raw, _ := json.Marshal(out)
			text := strings.ReplaceAll(string(raw), `"room":"`+secret+`"`, "") // which the caller named
			if status != 200 || strings.Contains(text, secret) || strings.Contains(text, m["id"].(string)) {
				t.Errorf("%s at %s: %d %s", who, p, status, raw)
			}
		}
	}
	after := e.want(200, "GET", r, bob, nil)
	for _, field := range []string{"head_seq", "messages", "last_activity"} {
		if after[field] != before[field] {
			t.Error(field, before[field], after[field])
		}
	}
	for _, ev := range e.events("found", "r", bob, "") {
		if ev := ev.(obj); ev["reply_count"] != 0.0 || ev["score"] != 0.0 || ev["edited_seq"] != nil || ev["held"] != nil {
			t.Error(ev)
		}
	}
	// And nothing was told: the next that bob hears is what bob says.
	e.post("found", "r", bob, "after")
	for {
		f := watch.any()
		if op := f["op"]; op == "presence" {
			continue
		} else if op != "event" || f["event"].(obj)["body"] != "after" || f["event"].(obj)["seq"] != 3.0 {
			t.Errorf("bob heard %v", f)
		}
		break
	}

	// Its sender finds all, where it belongs.
	log := e.events("found", "r", sly, "view=log")
	if len(log) != 10 {
		t.Errorf("%d events in the log: %v", len(log), log)
	}
	last := 0.0
	for _, ev := range log {
		if seq := ev.(obj)["seq"].(float64); seq < last {
			t.Error("not in order")
		} else {
			last = seq
		}
	}
	msgs := e.events("found", "r", sly, "order=old")
	if len(msgs) != 5 {
		t.Fatal(msgs)
	}
	if ev := msgs[0].(obj); ev["reply_count"] != 1.0 || ev["score"] != 1.0 || ev["my_reactions"].(obj)[secret] != like["id"] {
		t.Error(ev)
	}
	if ev := msgs[1].(obj); ev["body"] != secret+" edit" || ev["edited_seq"] == nil {
		t.Error(ev)
	}
	if ev := msgs[2].(obj); ev["id"] != m["id"] || ev["reply_count"] != 1.0 || ev["held"] != nil {
		t.Error(ev)
	}
	if got := e.events("found", "r", sly, "thread="+root); len(got) != 1 {
		t.Error(got)
	}
	if len(e.heldBy("found", "r", sly)) != 0 {
		t.Error("the sender is shown that it is held")
	}

	// Staff find it when they ask, and not among what waits.
	if len(e.queue("")) != 0 {
		t.Error("in the queue")
	}
	if got := e.queue("cause=shadow&room=r&board=found"); len(got) != 7 || got[0].(obj)["cause"] != "shadow" {
		t.Error(got)
	}
	e.want(400, "GET", e.of(e.a, "/held?cause=x"), e.mod, nil)
	if got := list(e.want(200, "GET", e.of(e.a, "/reports"), e.mod, nil), "reports"); len(got) != 0 {
		t.Error("a report was taken", got)
	}

	// Taking one back looks as ever.
	red := related("m.redaction", m["id"])
	if s, ev := e.sent("found", "r", sly, red); s != 200 || ev["seq"] == 0.0 || ev["held"] != nil {
		t.Error(s, ev)
	}
	undo := related("m.redaction", like["id"])
	if s, ev := e.sent("found", "r", sly, undo); s != 200 || ev["relates_to"] != root || ev["key"] != secret {
		t.Error(s, ev)
	}

	// Lifting it shows nothing of before, and what is sent from then on is there.
	e.want(204, "DELETE", e.of(e.a, "/bans/"+strconv.Itoa(int(ban["id"].(float64)))), e.mod, nil)
	e.post("found", "r", sly, "good again")
	raw, _ := json.Marshal(e.events("found", "r", bob, "view=log"))
	if strings.Contains(string(raw), secret) || !strings.Contains(string(raw), "good again") {
		t.Error(string(raw))
	}
	if got := e.events("found", "r", sly, ""); len(got) != 5 { // two of bob, two real of its own, one shadow
		t.Error(got)
	}
	if got := len(e.logged("shadow")) + len(e.logged("unshadow")); got != 2 {
		t.Error("staff log", got)
	}
}

func TestShadowRoomsAndTenants(t *testing.T) {
	e := startAdmin(t)
	e.runWebhooks()
	rec := receive(t, "0123456789abcdef")
	e.want(200, "POST", e.of(e.a, "/webhooks"), e.admin, obj{"url": rec.URL, "secret": "0123456789abcdef", "kinds": []string{"message.held", "message.created"}})
	id, sly := e.whoami("open", "sly") // the same on chat, whose anonymity is the tenant's
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": id, "kind": "shadow"})
	e.want(404, "GET", e.of(e.a, "/held?cause=shadow"), e.stranger, nil)
	chat := e.anon("chat", "sly")
	for _, v := range [][2]string{{"open", sly}, {"chat", chat}} {
		if _, ev := e.sent(v[0], "new room", v[1], message("psst")); ev["seq"] != 1.0 {
			t.Error(ev)
		}
		if got := e.events(v[0], "new room", e.anon(v[0], "bob"), "view=log"); len(got) != 0 {
			t.Error(got)
		}
	}
	d := rec.wait(t, 1)
	if d["kind"] != "message.held" || d["data"].(obj)["cause"] != "shadow" {
		t.Error(d)
	}
	// A room that only it wrote to is in no list of readers, until there is something in it.
	names := func() string {
		rooms, _, err := e.api.Store.ReaderRooms(t.Context(), e.a, "open", store.ReaderRoomsQuery{Which: store.RoomsAll, Order: store.RoomsByName, Limit: 10})
		if err != nil {
			t.Fatal(err)
		}
		var ns []string
		for _, r := range rooms {
			ns = append(ns, r.Name)
		}
		return strings.Join(ns, " ")
	}
	if got := names(); got != "" {
		t.Error("listed:", got)
	}
	e.post("open", "new room", e.anon("open", "bob"), "hi")
	if got := names(); got != "new room" {
		t.Error("not listed:", got)
	}
	// Staff may let one through after all.
	q := e.queue("cause=shadow&board=open")
	e.want(200, "POST", e.of(e.a, "/held/approve"), e.mod, obj{"ids": []any{q[0].(obj)["id"]}})
	if got := e.events("open", "new room", "", "view=log"); len(got) != 2 {
		t.Error(got)
	}
	// Only so many are kept.
	for i := range 105 {
		if i%15 == 0 { // the rate of a participant
			e.api.limits = newLimiters()
		}
		if s, er := e.sent("open", "many", sly, message(fmt.Sprint("n", i))); s != 200 {
			t.Fatal(er)
		}
	}
	if n := e.scalar(`SELECT count(*) FROM held WHERE tenant = $1 AND board = 'open' AND cause = 'shadow'`, e.a); n != 100 {
		t.Error(n, "shadows")
	}
}

// Every shadow is on one page exactly, however the pages fall.
func TestShadowPages(t *testing.T) {
	e := startAdmin(t)
	id, sly := e.whoami("chat", "sly")
	bob := e.user("chat", "bob", "writer")
	want := map[string]bool{}
	say := func(token, body string) { want[e.post("chat", "r", token, body)] = true }
	say(bob, "0")
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": id, "kind": "shadow"})
	for i := range 12 {
		if i%3 != 1 {
			say(bob, "real")
		}
		if i%4 != 3 {
			say(sly, "shadow")
		}
	}
	for _, order := range []string{"new", "old", "top"} {
		seen, cursor := map[string]int{}, ""
		for {
			out := e.want(200, "GET", roomPath("chat", "r")+"/events?limit=2&order="+order+"&cursor="+cursor, sly, nil)
			for _, ev := range list(out, "events") {
				seen[ev.(obj)["id"].(string)]++
			}
			next, _ := out["next"].(string)
			if cursor = next; cursor == "" {
				break
			}
		}
		if len(seen) != len(want) {
			t.Errorf("%s: %d of %d", order, len(seen), len(want))
		}
		for id, n := range seen {
			if n != 1 || !want[id] {
				t.Errorf("%s: %s is there %d times", order, id, n)
			}
		}
	}
	head := e.want(200, "GET", roomPath("chat", "r"), sly, nil)["head_seq"].(float64)
	for _, dir := range []string{"after", "before"} {
		seen, at := map[string]int{}, 0.0
		if dir == "before" {
			at = head + 1
		}
		for range 50 {
			es := e.events("chat", "r", sly, fmt.Sprintf("view=log&limit=3&%s=%d", dir, int(at)))
			if len(es) == 0 {
				break
			}
			for _, ev := range es {
				seen[ev.(obj)["id"].(string)]++
			}
			at = es[len(es)-1].(obj)["seq"].(float64)
		}
		if len(seen) != len(want) {
			t.Errorf("%s: %d of %d", dir, len(seen), len(want))
		}
	}
}

// judge is a hook that answers what it is told to.
type judge struct {
	*httptest.Server
	mu     sync.Mutex
	answer string
	status int
	sleep  time.Duration
	got    []obj
	bad    int
}

func startJudge(t *testing.T, secret string) *judge {
	j := &judge{status: 200, answer: `{}`}
	j.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var o obj
		json.Unmarshal(body, &o)
		j.mu.Lock()
		if r.Header.Get("Flux-Signature") != "v1="+webhook.Sign(secret, r.Header.Get("Flux-Timestamp"), body) ||
			r.Header.Get("Flux-Kind") != "message.check" || o["kind"] != "message.check" || r.Header.Get("Flux-Delivery") != o["id"] {
			j.bad++
		}
		j.got = append(j.got, o)
		status, answer, sleep := j.status, j.answer, j.sleep
		j.mu.Unlock()
		select {
		case <-time.After(sleep):
		case <-r.Context().Done(): // nobody waits any more
		}
		w.WriteHeader(status)
		io.WriteString(w, answer)
	}))
	t.Cleanup(j.Close)
	return j
}

func (j *judge) says(status int, answer string, sleep time.Duration) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.status, j.answer, j.sleep = status, answer, sleep
}

func (j *judge) asked() int {
	j.mu.Lock()
	defer j.mu.Unlock()
	return len(j.got)
}

func TestHook(t *testing.T) {
	e := startAdmin(t)
	e.want(400, "PATCH", guardPath("chat"), e.admin, obj{"hook": obj{"url": "http://127.0.0.1:1/x"}}) // not on the internet
	e.want(400, "PATCH", guardPath("chat"), e.admin, obj{"hook": obj{"url": "https://169.254.169.254/x"}})
	e.runWebhooks()
	const secret = "0123456789abcdef"
	j := startJudge(t, secret)
	out := e.guard("chat", obj{"hook": obj{"url": j.URL, "secret": secret, "timeout_ms": 3000}})
	if h := out["guard"].(obj)["hook"].(obj); h["secret"] != nil || h["has_secret"] != true || h["on_failure"] != "allow" {
		t.Error(out)
	}
	u := e.user("chat", "42")

	if s, ev := e.sent("chat", "r", u, message("fine")); s != 200 || ev["seq"] != 1.0 {
		t.Fatal(s, ev)
	}
	q := j.got[0]
	if d := q["data"].(obj); q["board"] != "chat" || q["room"] != "r" || q["tenant"] != e.a || d["user"] != "42" || d["event"].(obj)["body"] != "fine" {
		t.Error(q)
	}
	j.says(200, `{"action":"hold"}`, 0)
	if _, ev := e.sent("chat", "r", u, message("odd")); ev["held"] != true || e.queue("cause=hook")[0].(obj)["event"].(obj)["body"] != "odd" {
		t.Error(ev)
	}
	j.says(200, `{"action":"reject","reason":" be\nnice "}`, 0)
	if s, er := e.sent("chat", "r", u, message("bad")); s != 400 || er["reason"] != "rejected" || er["message"] != "be nice" {
		t.Error(s, er)
	}
	j.says(200, `{"action":"replace","body":"b*d"}`, 0)
	if _, ev := e.sent("chat", "r", u, message("bad")); ev["body"] != "b*d" {
		t.Error(ev)
	}
	n := j.asked()
	// Not asked about reactions, nor about those who are trusted.
	id := e.post("chat", "r", e.user("chat", "w", "writer"), "x")
	e.want(200, "POST", roomPath("chat", "r")+"/events", u, related("m.reaction", id, "key", "a"))
	if j.asked() != n || j.bad != 0 {
		t.Error(j.asked(), n, j.bad)
	}

	// What makes no sense, or comes late, is a failure; after five it is left alone.
	for _, bad := range []string{`nonsense`, `{"action":"dance"}`, `{"action":"replace"}`} {
		j.says(200, bad, 0)
		if s, _ := e.sent("chat", "r", u, message("a")); s != 200 {
			t.Error(bad, s)
		}
	}
	j.says(500, ``, 0)
	e.sent("chat", "r", u, message("a"))
	// The time of the send is that of the hook and of the database, which may be busy, so the
	// answer comes much later than both.
	e.guard("chat", obj{"hook": obj{"url": j.URL, "timeout_ms": 300}})
	j.says(200, `{"action":"reject"}`, 20*time.Second)
	start := time.Now()
	if s, _ := e.sent("chat", "r", u, message("late")); s != 200 || time.Since(start) > 10*time.Second {
		t.Error(s, time.Since(start))
	}
	n = j.asked()
	if s, _ := e.sent("chat", "r", u, message("free")); s != 200 || j.asked() != n {
		t.Error("asked a hook that is down")
	}
	if out := e.want(200, "GET", guardPath("chat"), e.mod, nil); out["guard"].(obj)["hook"].(obj)["down"] != true {
		t.Error(out)
	}
	if got := e.logged("hook_down"); len(got) != 1 || got[0]["by"] != "flux" || got[0]["board"] != "chat" {
		t.Error(got)
	}
	// With the other answer to a failure they wait.
	e.guard("chat", obj{"hook": obj{"url": j.URL, "on_failure": "hold", "timeout_ms": 3000}})
	if _, ev := e.sent("chat", "r", u, message("free")); ev["held"] != true {
		t.Error(ev)
	}
	// After the rest one tries, and all is well.
	j.says(200, `{}`, 0)
	k := hookKey{e.a, "chat", j.URL}
	e.api.hooks.mu.Lock()
	e.api.hooks.m[k].rests = time.Now()
	e.api.hooks.mu.Unlock()
	if _, ev := e.sent("chat", "r", u, message("back")); ev["held"] != nil {
		t.Error(ev)
	}
	if e.api.hooks.isDown(k) || len(e.logged("hook_up")) != 1 || j.bad != 0 {
		t.Error("not up again", j.bad)
	}
	// No other board asks.
	n = j.asked()
	e.post("open", "r", e.anon("open", "x"), "x")
	if j.asked() != n {
		t.Error("asked for another board")
	}
}

func TestHookBreaker(t *testing.T) {
	var h hooks
	k, now := hookKey{url: "x"}, time.Now()
	var under []*hook
	for range maxAsking {
		v, _ := h.begin(k, now)
		under = append(under, v)
	}
	if v, why := h.begin(k, now); v != nil || why != "busy" {
		t.Error("no bound", why)
	}
	if v, _ := h.begin(hookKey{url: "y"}, now); v == nil {
		t.Error("another hook waits for it")
	}
	news := 0
	for _, v := range under {
		if h.end(v, false, now) != "" {
			news++
		}
	}
	if news != 1 || !h.isDown(k) {
		t.Error(news)
	}
	if _, why := h.begin(k, now); why != "skipped" {
		t.Error(why)
	}
	now = now.Add(hookRest)
	v, _ := h.begin(k, now)
	if _, why := h.begin(k, now); v == nil || why != "skipped" {
		t.Error("more than one tries")
	}
	h.end(v, false, now)
	if _, why := h.begin(k, now.Add(time.Second)); why != "skipped" {
		t.Error("the try failed, and it goes on")
	}
	v, _ = h.begin(k, now.Add(hookRest))
	if h.end(v, true, now) != "hook_up" || h.isDown(k) {
		t.Error("not up")
	}
}

func solve(puzzle string, difficulty int) string {
	for i := 0; ; i++ {
		sum := sha256.Sum256([]byte(puzzle + "." + strconv.Itoa(i)))
		if strings.HasPrefix(bitsOf(sum), strings.Repeat("0", difficulty)) {
			return strconv.Itoa(i)
		}
	}
}

func bitsOf(sum [32]byte) string {
	var b strings.Builder
	for _, v := range sum[:4] {
		fmt.Fprintf(&b, "%08b", v)
	}
	return b.String()
}

func TestPuzzle(t *testing.T) {
	e := startAdmin(t)
	old := e.anon("chat", "old") // from before it was asked for
	e.guard("chat", obj{"challenge": obj{"kind": "pow", "difficulty": 8}})
	open := func(seed string, more ...any) obj {
		t.Helper()
		body := obj{"board": "chat", "seed": seed}
		if len(more) > 0 {
			body["session"] = more[0]
		}
		return e.want(200, "POST", "/v1/session", "", body)
	}
	out := open("ann")
	token, ch := out["token"].(string), out["challenge"].(obj)
	if ch["kind"] != "pow" || ch["difficulty"] != 8.0 || out["can_write"] != true {
		t.Fatal(out)
	}
	for _, tok := range []string{token, old} {
		if s, er := e.sent("chat", "r", tok, message("x")); s != 403 || er["code"] != "forbidden" || er["reason"] != "challenge" {
			t.Error(s, er)
		}
	}
	puzzle := ch["puzzle"].(string)
	proof := obj{"puzzle": puzzle, "solution": solve(puzzle, 8)}
	wrong := func(tok string, p obj) {
		t.Helper()
		if er := e.want(400, "POST", "/v1/session/proof", tok, p)["error"].(obj); er["reason"] != "proof" {
			t.Error(er)
		}
	}
	bad := "no"
	for i := 0; strings.HasPrefix(bitsOf(sha256.Sum256([]byte(puzzle+"."+bad))), "00000000"); i++ {
		bad = "no" + strconv.Itoa(i)
	}
	wrong(token, obj{"puzzle": puzzle, "solution": bad})
	wrong(token, obj{})
	easier := strings.Replace(puzzle, ".8.", ".1.", 1)
	wrong(token, obj{"puzzle": easier, "solution": solve(easier, 1)})
	wrong(open("bob")["token"].(string), proof) // made for somebody else
	e.want(401, "POST", "/v1/session/proof", "", proof)

	proven := e.want(200, "POST", "/v1/session/proof", token, proof)
	if proven["challenge"] != nil || proven["participant"].(obj)["id"] != out["participant"].(obj)["id"] || proven["board"] == nil {
		t.Error(proven)
	}
	good := proven["token"].(string)
	if s, er := e.sent("chat", "r", good, message("x")); s != 200 {
		t.Error(er)
	}
	// It goes over to the next session of the same participant, and to no other.
	if next := open("ann", good); next["challenge"] != nil {
		t.Error(next)
	}
	if next := open("bob", good); next["challenge"] == nil {
		t.Error("bob has what ann proved")
	}
	// A session from before asks for one. Users of the site are not asked.
	got := e.want(200, "POST", "/v1/session/challenge", old, nil)["challenge"].(obj)
	e.want(200, "POST", "/v1/session/proof", old, obj{"puzzle": got["puzzle"], "solution": solve(got["puzzle"].(string), 8)})
	if s, er := e.sent("chat", "r", e.user("chat", "u"), message("x")); s != 200 {
		t.Error(er)
	}
	// Reading takes no proof. Typing and reports do.
	e.want(200, "GET", roomPath("chat", "r")+"/events", old, nil)
	id := e.post("chat", "r", good, "y")
	e.want(403, "POST", roomPath("chat", "r")+"/events/"+id+"/report", old, nil)
	e.guard("chat", obj{"challenge": nil})
	if s, _ := e.sent("chat", "r", old, message("x")); s != 200 {
		t.Error(s)
	}
}

func TestCaptcha(t *testing.T) {
	e := startAdmin(t)
	e.runWebhooks()
	var away atomic.Bool
	service := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if away.Load() {
			w.WriteHeader(502)
			return
		}
		ok := r.FormValue("secret") == "captcha-secret" && r.FormValue("response") == "good"
		reply(w, obj{"success": ok, "error-codes": []string{}})
	}))
	defer service.Close()
	e.want(400, "PATCH", guardPath("chat"), e.admin, obj{"challenge": obj{"kind": "captcha", "provider": "turnstile"}})
	out := e.guard("chat", obj{"challenge": obj{
		"kind": "captcha", "provider": "turnstile", "site_key": "site", "secret": "captcha-secret", "verify_url": service.URL,
	}})
	if raw, _ := json.Marshal(out); strings.Contains(string(raw), "captcha-secret") {
		t.Error("the secret is shown")
	}
	// The secret stays for the same service, and is not sent to another.
	e.guard("chat", obj{"challenge": obj{"kind": "captcha", "provider": "turnstile", "site_key": "site", "verify_url": service.URL}})
	e.want(400, "PATCH", guardPath("chat"), e.admin, obj{"challenge": obj{"kind": "captcha", "site_key": "site", "verify_url": service.URL + "/other"}})
	s := e.want(200, "POST", "/v1/session", "", obj{"board": "chat", "seed": "ann"})
	token := s["token"].(string)
	if ch := s["challenge"].(obj); ch["kind"] != "captcha" || ch["site_key"] != "site" || ch["provider"] != "turnstile" || len(ch) != 3 {
		t.Error(ch)
	}
	e.want(400, "POST", "/v1/session/proof", token, obj{"captcha": "bad"})
	e.want(400, "POST", "/v1/session/proof", token, obj{})
	away.Store(true)
	e.want(503, "POST", "/v1/session/proof", token, obj{"captcha": "good"})
	away.Store(false)
	good := e.want(200, "POST", "/v1/session/proof", token, obj{"captcha": "good"})["token"].(string)
	if s, er := e.sent("chat", "r", good, message("x")); s != 200 {
		t.Error(er)
	}
	if raw, _ := json.Marshal(e.logged("set_guard")); strings.Contains(string(raw), "captcha-secret") {
		t.Error("the secret is in the staff log")
	}
}

func TestNewcomers(t *testing.T) {
	e := startAdmin(t)
	link := func(token string) (int, obj) { return e.sent("chat", "r", token, message("see https://x.example")) }
	e.guard("chat", obj{"newcomers": obj{"minutes": 10}})
	u := e.user("chat", "u")
	if s, er := link(u); s != 400 || er["reason"] != "newcomer_link" {
		t.Error(s, er)
	}
	id := e.post("chat", "r", u, "hello")
	e.want(400, "POST", roomPath("chat", "r")+"/events", u, related("m.edit", id, "body", "https://x.example"))
	e.exec(`UPDATE participants SET first_seen = now() - interval '11 minutes' WHERE tenant = $1`, e.a)
	e.api.Store.ForgetParticipant(e.a, e.id("u"))
	if s, er := link(u); s != 200 {
		t.Error(er)
	}
	if s, er := link(e.user("chat", "w", "writer")); s != 200 {
		t.Error(er)
	}
	e.guard("chat", obj{"newcomers": obj{"anonymous": true, "links": "hold", "messages": "allow"}})
	a := e.anon("chat", "a")
	if _, ev := link(a); ev["held"] != true {
		t.Error(ev)
	}
	if _, ev := e.sent("chat", "r", a, message("plain")); ev["held"] != nil {
		t.Error(ev)
	}
	e.guard("chat", obj{"newcomers": obj{"minutes": 10, "messages": "hold"}})
	if _, ev := e.sent("chat", "r", e.anon("chat", "b"), message("plain")); ev["held"] != true {
		t.Error(ev)
	}
	if got := e.queue("cause=newcomer"); len(got) != 2 {
		t.Error(got)
	}
}

func TestDailyMessages(t *testing.T) {
	e := startAdmin(t)
	e.guard("chat", obj{"daily_messages": 2})
	a := e.anon("chat", "a")
	id := e.post("chat", "r", a, "1")
	e.post("chat", "r2", a, "2")
	s, er := e.sent("chat", "r", a, message("3"))
	if wait, _ := er["retry_after"].(float64); s != 429 || er["reason"] != "daily" || wait < 1 || wait > 86400 {
		t.Error(s, er)
	}
	e.want(200, "POST", roomPath("chat", "r")+"/events", a, related("m.redaction", id))
	e.post("chat", "r", e.anon("chat", "b"), "1")

	var d dailyCount
	k, now := participantKey{id: "x"}, time.Date(2026, 1, 1, 23, 0, 0, 0, time.UTC)
	if d.take(k, 1, now) != 0 || d.wait(k, 1, now) != time.Hour || d.take(k, 1, now) != time.Hour || d.wait(k, 1, now.Add(time.Hour)) != 0 {
		t.Error("the day is wrong")
	}
}

func TestFlood(t *testing.T) {
	e := startAdmin(t)
	e.guard("chat", obj{"flood": obj{"writers": 3}})
	for i, body := range []string{"Buy cheap pills now", "buy  CHEAP pills, now!!", "BUY cheap pills now", "buy cheap pills now"} {
		if _, ev := e.sent("chat", "r", e.anon("chat", fmt.Sprint(i)), message(body)); (ev["held"] == true) != (i >= 2) {
			t.Error(i, ev)
		}
	}
	for i := range 5 {
		if _, ev := e.sent("chat", "r", e.anon("chat", fmt.Sprint(i)), message("thanks!")); ev["held"] != nil {
			t.Error("short", ev)
		}
	}
	if _, ev := e.sent("chat", "other", e.anon("chat", "9"), message("buy cheap pills now")); ev["held"] != nil {
		t.Error("another room", ev)
	}
	if got := e.queue("cause=flood"); len(got) != 2 {
		t.Error(got)
	}

	var f floods
	rule, now := directory.Flood{Writers: 2, Seconds: 10}, time.Now()
	room := store.RoomKey{Room: "r"}
	f.add(room, "a", "the same long text", rule, now)
	if f.add(room, "a", "the same long text", rule, now) || f.add(room, "b", "the same long text", rule, now.Add(11*time.Second)) {
		t.Error("one writer, or too late")
	}
	for i := range maxFloods * 2 {
		f.add(room, "a", fmt.Sprintf("some other text %d", i), rule, now)
	}
	if len(f.m) > maxFloods {
		t.Error(len(f.m), "texts are remembered")
	}
}

func TestPurgeBy(t *testing.T) {
	e := startAdmin(t)
	id, spam := e.whoami("chat", "spam")
	bob := e.anon("chat", "bob")
	kept := e.post("chat", "r", bob, "hello")
	for i := range 4 {
		m := e.post("chat", fmt.Sprint("r", i), spam, "buy")
		e.want(200, "POST", roomPath("chat", fmt.Sprint("r", i))+"/events", spam, related("m.edit", m, "body", "buy!"))
	}
	e.want(200, "POST", roomPath("chat", "r")+"/events", spam, related("m.reaction", kept, "key", "buy"))
	e.post("open", "r", e.anon("open", "spam"), "buy") // the same participant
	path := e.of(e.a, "/participants/"+id+"/purge")
	e.want(404, "POST", path, e.stranger, nil)
	e.want(404, "POST", path, e.mod, obj{"board": "theirs"})
	e.want(400, "POST", path, e.mod, obj{"ban": obj{"kind": "x"}})

	out := e.want(200, "POST", path, e.mod, obj{"board": "open", "since": time.Now().Add(-time.Hour)})
	if out["events"] != 1.0 || out["done"] != true || out["ban"] != nil {
		t.Error(out)
	}
	out = e.want(200, "POST", path, e.mod, obj{"reason": "ads", "ban": obj{"kind": "ban", "reason": "ads"}})
	if out["events"] != 5.0 || out["done"] != true || out["ban"].(obj)["kind"] != "ban" {
		t.Error(out)
	}
	for i := range 4 {
		for _, ev := range e.events("chat", fmt.Sprint("r", i), bob, "view=log") {
			if ev := ev.(obj); ev["type"] != "m.redaction" && (ev["redacted"] != true || ev["body"] != nil) {
				t.Error(ev)
			}
		}
	}
	if ev := e.events("chat", "r", bob, "")[0].(obj); ev["score"] != 0.0 || ev["body"] != "hello" {
		t.Error(ev)
	}
	e.refused("banned", "chat", "r", spam)
	if out := e.want(200, "POST", path, e.mod, nil); out["events"] != 0.0 {
		t.Error(out)
	}
	if got := e.logged("purge"); len(got) != 3 || got[1]["detail"].(obj)["reason"] != "ads" {
		t.Error(got)
	}
	// Nobody of another tenant is touched, though the id could be guessed.
	if _, _, err := e.api.Store.PurgeBy(t.Context(), e.b, store.PurgeQuery{Participant: e.partOf(bob)}, time.Time{}); err != nil {
		t.Error(err)
	}
	if ev := e.events("chat", "r", bob, "")[0].(obj); ev["redacted"] != false {
		t.Error(ev)
	}
}

func (e *env) partOf(token string) string {
	s, err := e.api.Sessions.Verify(token)
	if err != nil {
		e.Fatal(err)
	}
	return s.Participant.ID
}

func TestGuardAdmin(t *testing.T) {
	e := startAdmin(t)
	p := guardPath("chat")
	out := e.want(200, "GET", p, e.mod, nil)
	if len(list(out, "set")) != 0 || out["guard"].(obj)["slow_mode"] != 0.0 {
		t.Error(out)
	}
	e.want(403, "PATCH", p, e.mod, obj{"slow_mode": 5})
	for _, m := range []string{"GET", "PATCH"} {
		e.want(404, m, p, e.stranger, obj{"slow_mode": 5})
	}
	for _, bad := range []obj{
		{}, {"x": 1}, {"slow_mode": -1}, {"slow_mode": "1"}, {"daily_messages": -1}, {"flood": obj{"writers": 1}},
		{"newcomers": obj{"links": "x"}}, {"challenge": obj{"kind": "x"}}, {"challenge": obj{"kind": "pow", "difficulty": 60}},
		{"hook": obj{"url": "https://example.com", "timeout_ms": 9000}}, {"hook": obj{"url": "https://example.com", "secret": "short"}},
	} {
		if s, out, _ := e.call("PATCH", p, e.admin, bad); s != 400 {
			t.Error(bad, s, out)
		}
	}
	out = e.guard("chat", obj{"slow_mode": 5, "hook": obj{"url": "https://example.com/x"}})
	secret, _ := out["guard"].(obj)["hook"].(obj)["secret"].(string)
	if len(secret) < 20 || fmt.Sprint(out["set"]) != "[hook slow_mode]" {
		t.Error(out)
	}
	// It is shown once, and stays when it is not given.
	out = e.guard("chat", obj{"hook": obj{"url": "https://example.com/y"}})
	if raw, _ := json.Marshal(out); strings.Contains(string(raw), secret) {
		t.Error(string(raw))
	}
	g, err := e.api.guardOf(t.Context(), &directory.Board{ID: "chat", Tenant: e.a})
	if err != nil || g.Hook.Secret != secret || g.Hook.URL != "https://example.com/y" {
		t.Error(g, err)
	}
	// Another tenant's board of any name has nothing of it.
	if raw, err := e.api.Store.BoardGuard(t.Context(), e.b, "chat"); raw != nil || err != nil {
		t.Error(string(raw), err)
	}
	if out := e.guard("chat", obj{"slow_mode": nil, "hook": nil}); len(list(out, "set")) != 0 {
		t.Error(out)
	}
	if got := e.logged("set_guard"); len(got) != 3 {
		t.Error(got)
	}
}

func TestShadowFiles(t *testing.T) {
	e := startFiles(t, "dir", time.Hour)
	id, sly := e.whoami("gallery", "sly")
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": id, "kind": "shadow"})
	f := e.upload("gallery", "r", sly, "zz.png", "image/png", picture())
	ev := e.send("gallery", "r", sly, carrying("look", f))
	if status, _, _ := e.get(urlOf(ev)); status != 200 {
		t.Error("its sender does not see the picture:", status)
	}
	path := roomPath("gallery", "r") + "/files/" + f
	e.want(200, "GET", path, sly, nil)
	e.want(404, "GET", path, e.anon("gallery", "bob"), nil)
}
