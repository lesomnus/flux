package api

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/webhook"
)

func ndjson(lines ...obj) string {
	var b strings.Builder
	for _, l := range lines {
		_ = json.NewEncoder(&b).Encode(l)
	}
	return b.String()
}

// old is an event of the year 2020, n minutes in.
func old(n int, typ string, sender obj, more ...any) obj {
	ev := obj{
		"id": uuid.NewString(), "type": typ, "sender": sender,
		"ts": time.Date(2020, 1, 1, 0, n, 0, 0, time.UTC).Format(time.RFC3339),
	}
	for i := 0; i < len(more); i += 2 {
		ev[more[i].(string)] = more[i+1]
	}
	return obj{"kind": "event", "event": ev}
}

func idOf(line obj) string { return line["event"].(obj)["id"].(string) }

func (e *adminEnv) importTo(status int, board, room, body string) obj {
	e.Helper()
	return e.want(status, "POST", adminRoom(board, room)+"/import", e.admin, body)
}

func TestImport(t *testing.T) {
	e := startAdmin(t)
	ada := obj{"kind": "user", "user": "u1", "name": "Ada"}
	grace := obj{"kind": "anon", "id": "disqus:grace", "name": "Grace"}
	root := old(1, "m.message", grace, "body", "옛날 의자")
	reply := old(2, "m.message", ada, "body", "a reply", "thread", idOf(root))
	edit := old(4, "m.edit", ada, "target", idOf(reply), "body", "a better reply")
	gone := old(5, "m.message", grace, "redacted", true)
	lines := []obj{
		root, reply,
		old(3, "m.reaction", ada, "target", idOf(root), "key", "👍"),
		edit, gone,
		old(6, "m.message", ada, "body", "below what is gone", "thread", idOf(gone)),
	}
	body := ndjson(lines...)
	out := e.importTo(200, "found", "old", body)
	if fmt.Sprint(out) != "map[dangling:0 duplicates:0 expiring:0 head_seq:6 imported:6]" {
		t.Fatal(out)
	}
	// Once more, and with one more.
	if out := e.importTo(200, "found", "old", body+ndjson(old(9, "m.message", ada, "body", "last"))); out["imported"] != 1.0 || out["duplicates"] != 6.0 || out["head_seq"] != 7.0 {
		t.Fatal(out)
	}

	page := e.want(200, "GET", roomPath("found", "old")+"/events?order=old", "", nil)
	es := page["events"].([]any)
	first := es[0].(obj)
	if len(es) != 3 || first["body"] != "옛날 의자" || first["ts"] != "2020-01-01T00:01:00Z" || first["reply_count"] != 1.0 ||
		first["score"] != 1.0 || first["reactions"].(obj)["👍"] != 1.0 || es[1].(obj)["redacted"] != true || es[1].(obj)["reply_count"] != 1.0 {
		t.Error(es)
	}
	thread := e.want(200, "GET", roomPath("found", "old")+"/events?thread="+idOf(root), "", nil)["events"].([]any)
	if r := thread[0].(obj); r["body"] != "a better reply" || r["edited_seq"] != 4.0 {
		t.Error(r)
	}
	info := e.want(200, "GET", roomPath("found", "old"), "", nil)
	if info["messages"] != 4.0 || info["last_activity"] != "2020-01-01T00:09:00Z" {
		t.Error(info)
	}

	// The user is the same who signs in, and the one who is nobody here is told by nothing.
	token := e.user("found", "u1")
	e.want(200, "POST", roomPath("found", "old")+"/events", token, related("m.edit", idOf(reply), "body", "mine still"))
	who := first["sender"].(obj)["id"].(string)
	if strings.Contains(fmt.Sprint(first), "disqus") || !participantPattern.MatchString(who) {
		t.Error(first)
	}
	if p := e.want(200, "GET", e.of(e.a, "/participants/"+who), e.mod, nil)["participant"].(obj); p["name"] != "Grace" ||
		p["first_seen"] != "2020-01-01T00:01:00Z" || p["last_seen"] != "2020-01-01T00:05:00Z" {
		t.Error(p)
	}
	if out := e.want(200, "GET", "/v1/boards/found/rooms?mine=1", token, nil)["rooms"].([]any); len(out) != 0 {
		t.Error("an import has read something", out)
	}
	if n := e.scalar(`SELECT coalesce(sum(events), 0)::bigint FROM usage_days WHERE tenant = $1 AND day < '2021-01-01'`, e.a); n != 0 {
		t.Error("counted as usage", n)
	}

	// Nothing goes before what is there.
	if out := e.importTo(409, "found", "old", ndjson(old(7, "m.message", ada, "body", "late"))); !strings.Contains(fmt.Sprint(out), "line 1") {
		t.Error(out)
	}
	if log := e.want(200, "GET", e.of(e.a, "/log?limit=1"), e.admin, nil)["log"].([]any)[0].(obj); log["action"] != "import" ||
		log["detail"].(obj)["events"] != 1.0 {
		t.Error(log)
	}
}

func TestImportOfFiles(t *testing.T) {
	e := startAdmin(t)
	a := obj{"kind": "anon", "id": "a", "name": "A"}
	e.importTo(200, "open", "files", ndjson(old(1, "m.message", a, "body", nil, "files", []obj{{"id": "x", "name": "a.png", "size": 1, "type": "image/png"}, {"name": "b.pdf"}})))
	if ev := e.events("open", "files", "", "")[0].(obj); ev["body"] != "a.png, b.pdf" || ev["files"] != nil {
		t.Error(ev)
	}
}

func TestImportIsSearched(t *testing.T) {
	e := startAdmin(t)
	who := e.anon("found", "x")
	e.post("found", "r", who, "turns the search on")
	e.search("/v1/boards/found/search", "", "turns")
	a := obj{"kind": "anon", "id": "a", "name": "A"}
	first, gone := old(1, "m.message", a, "body", "회의실의자를"), old(2, "m.message", a, "body", "버린 의자")
	hidden := old(3, "m.message", a, "body", "숨은 의자")
	e.importTo(200, "found", "old", ndjson(first, gone, hidden,
		old(4, "m.edit", a, "target", idOf(first), "body", "새 의자"),
		old(5, "m.redaction", a, "target", idOf(gone)),
		old(6, "m.hold", obj{"kind": "staff"}, "target", idOf(hidden)),
	))
	if got := bodies(e.search("/v1/boards/found/search", "", "의자")); got != "새 의자" {
		t.Error(got)
	}
	if n := e.want(200, "GET", roomPath("found", "old"), "", nil)["messages"]; n != 1.0 {
		t.Error(n)
	}
}

func TestImportTellsNobody(t *testing.T) {
	e := startAdmin(t)
	me, token := e.whoami("found", "me")
	s := e.join(token, "found", "old")
	e.want(200, "POST", e.of(e.a, "/webhooks"), e.admin, obj{"url": "https://hooks.example/x", "kinds": []string{webhook.MessageCreated, webhook.MentionCreated}})
	e.want(200, "POST", "/v1/admin/boards/found/filters", e.admin, obj{"patterns": []string{"darn"}, "action": "reject"})
	e.want(200, "PATCH", adminRoom("found", "old"), e.admin, obj{"closed": true, "moderation": "hold_all"})
	s.next("room")
	e.importTo(200, "found", "old", ndjson(old(1, "m.message", obj{"kind": "anon", "id": "a", "name": "A"}, "body", "darn", "mentions", []string{me})))
	e.want(200, "PATCH", adminRoom("found", "old"), e.admin, obj{"closed": false})
	s.next("room") // and nothing was before it
	if n := e.scalar(`SELECT count(*) FROM deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE w.tenant = $1`, e.a); n != 0 {
		t.Error("told a webhook", n)
	}
	if out := e.want(200, "GET", "/v1/boards/found/mentions", token, nil)["mentions"].([]any); len(out) != 0 {
		t.Error(out)
	}
	if out := e.want(200, "GET", e.of(e.a, "/held"), e.mod, nil)["held"].([]any); len(out) != 0 {
		t.Error(out)
	}
	ev := e.want(200, "GET", roomPath("found", "old")+"/events", "", nil)["events"].([]any)[0].(obj)
	if ev["mentions"].([]any)[0] != me {
		t.Error(ev)
	}
}

// Mentions, answers and followed rooms: none of it is news when it is history.
func TestImportNotifiesNobody(t *testing.T) {
	e := startNotify(t, func(n *directory.Notifications) { n.AutoFollow = true })
	e.want(200, "POST", e.of(e.a, "/webhooks"), e.admin, obj{"url": "https://hooks.example/x", "kinds": []string{webhook.Notify, webhook.NotifyDigest}})
	me, ann := e.whoami("chat", "ann")
	e.subscribe("chat", ann)
	mine := e.post("chat", "old", ann, "from before")
	e.follow("chat", "old", ann, true)
	a := obj{"kind": "anon", "id": "a", "name": "A"}
	e.importTo(200, "chat", "new", ndjson(
		old(1, "m.message", a, "body", "you there", "mentions", []string{me}),
	))
	answer := old(2, "m.message", a, "body", "an answer", "reply_to", mine, "mentions", []string{me})
	answer["event"].(obj)["ts"] = time.Now() // what is before the room's last would be refused
	e.importTo(200, "chat", "old", ndjson(answer))
	e.quiet(0)
	if n := e.scalar(`SELECT (SELECT count(*) FROM notices) + (SELECT count(*) FROM digests) + (SELECT count(*) FROM deliveries)
		+ (SELECT count(*) FROM follows WHERE participant_id <> $1)`, me); n != 0 {
		t.Error("something is to be told", n)
	}
	// And somebody who writes there is news.
	e.post("chat", "old", e.user("chat", "ben"), "hello")
	if got := e.next(1); got.Data["reason"] != "follow" {
		t.Error(got)
	}
}

func TestImportRefuses(t *testing.T) {
	e := startAdmin(t)
	a, staff := obj{"kind": "anon", "id": "a", "name": "A"}, obj{"kind": "staff"}
	ok := old(1, "m.message", a, "body", "x")
	reply := old(2, "m.message", a, "body", "y", "thread", idOf(ok))
	future := old(1, "m.message", a, "body", "x")
	future["event"].(obj)["ts"] = time.Now().Add(time.Hour)
	noTime := old(1, "m.message", a, "body", "x")
	delete(noTime["event"].(obj), "ts")
	elsewhere := old(2, "m.message", a, "body", "x")
	elsewhere["room"] = "another"
	badID := old(2, "m.message", a, "body", "x")
	badID["event"].(obj)["id"] = "42"
	for name, c := range map[string]struct {
		status int
		body   string
	}{
		"back in time":        {400, ndjson(old(5, "m.message", a, "body", "x"), ok)},
		"the future":          {400, ndjson(future)},
		"no time":             {400, ndjson(noTime)},
		"no text":             {400, ndjson(old(1, "m.message", a))},
		"long":                {413, ndjson(old(1, "m.message", a, "body", strings.Repeat("x", maxBody+1)))},
		"two rooms":           {400, ndjson(ok, elsewhere)},
		"nested":              {400, ndjson(ok, reply, old(3, "m.message", a, "body", "z", "thread", idOf(reply)))},
		"an edit of another":  {400, ndjson(ok, old(3, "m.edit", obj{"kind": "anon", "id": "b"}, "target", idOf(ok), "body", "z"))},
		"a hold by a visitor": {400, ndjson(ok, old(3, "m.hold", a, "target", idOf(ok)))},
		"nobody":              {400, ndjson(old(1, "m.message", obj{"kind": "anon", "name": "A"}, "body", "x"))},
		"an unknown user":     {400, ndjson(old(1, "m.message", obj{"kind": "user", "id": session.ParticipantID("x", "user", "u")}, "body", "x"))},
		"another kind": {400, ndjson(ok, old(2, "m.message", obj{"kind": "user", "user": "u7"}, "body", "x"),
			old(3, "m.message", obj{"kind": "anon", "id": session.ParticipantID(e.a, "user", "u7")}, "body", "x"))},
		"no id":         {400, ndjson(badID)},
		"a kind":        {400, `{"kind":"evnt"}`},
		"no JSON":       {400, "x"},
		"twice":         {409, ndjson(ok, old(2, "m.reaction", a, "target", idOf(ok), "key", "+"), old(3, "m.reaction", a, "target", idOf(ok), "key", "+"))},
		"many lines":    {413, strings.Repeat(`{"kind":"end"}`+"\n", maxImportLines+1)},
		"much":          {413, strings.Repeat(" ", maxImport+1)},
		"many mentions": {413, ndjson(old(1, "m.message", staff, "body", "x", "mentions", make([]string, 21)))},
	} {
		if st, out, _ := e.call("POST", adminRoom("open", "r")+"/import", e.admin, c.body); st != c.status {
			t.Errorf("%s: %d %v", name, st, out)
		}
	}
	// Nothing is left of what was refused, the room neither.
	e.want(404, "GET", adminRoom("open", "r"), e.admin, nil)

	path := adminRoom("open", "r") + "/import"
	e.want(403, "POST", path, e.mod, ndjson(ok))
	e.want(404, "POST", path, e.stranger, ndjson(ok))
	e.want(401, "POST", path, "", ndjson(ok))
}

// moved is an event as it should be in another tenant: who users are goes by the site's ids.
func moved(line obj, people map[string]string) obj {
	raw, _ := json.Marshal(line["event"])
	text := string(raw)
	for id, name := range people {
		text = strings.ReplaceAll(text, id, name)
	}
	var ev obj
	_ = json.Unmarshal([]byte(text), &ev)
	return ev
}

func TestExportImportRoundTrip(t *testing.T) {
	e := startAdmin(t)
	l := e.live()
	r := roomPath("chat", "r")
	mod := e.user("chat", "m1", "moderator")
	other := e.anon("chat", "other")
	say := func(token string, ev obj) string {
		e.Helper()
		e.want(200, "POST", r+"/events", token, ev)
		return ev["id"].(string)
	}
	// Edited, reacted to and then redacted; pinned; hidden; and somebody who was erased.
	gone := e.post("chat", "r", other, "to be gone")
	say(other, related("m.edit", gone, "body", "still to be gone"))
	say(l.token, related("m.reaction", gone, "key", "+"))
	say(mod, related("m.redaction", gone))
	pinned := e.post("chat", "r", other, "pinned")
	say(mod, related("m.pin", pinned))
	m := message("rich")
	m["content"] = obj{"b": []int{1, 2}, "a": nil}
	say(l.token, m)
	left := e.anon("chat", "leaves")
	leaver, _ := e.whoami("chat", "leaves")
	say(left, related("m.reaction", pinned, "key", "+"))
	byLeaver := e.post("chat", "r", left, "by who leaves")
	reply := message("to who leaves")
	reply["thread"] = byLeaver
	say(l.token, reply)
	e.want(200, "POST", e.of(e.a, "/participants/"+leaver+"/erase"), e.admin, nil)
	// Retention took a message, and what is left names it.
	lost := e.post("chat", "r", other, "lost")
	orphan := message("an orphan")
	orphan["thread"] = lost
	say(l.token, orphan)
	e.exec(`DELETE FROM events WHERE id = $1`, lost)
	e.exec(`UPDATE rooms SET messages = messages - 1, bytes = bytes - 4 WHERE tenant = $1 AND key = 'r' AND board = 'chat'`, e.a)

	export := e.lines(e.of(e.a, "/export"), e.admin)
	var lines []obj
	for _, x := range export {
		if x["kind"] == "participant" || x["kind"] == "event" && x["board"] == "chat" && x["room"] == "r" {
			lines = append(lines, x)
		}
	}
	// To another tenant, in two calls.
	path := adminRoom("theirs", "moved") + "/import"
	var people []obj
	people = append(people, ofKind(lines, "participant")...)
	events := ofKind(lines, "event")
	half := len(events) / 2
	for _, part := range [][]obj{events[:half], events[half:], events} {
		e.want(200, "POST", path, e.stranger, ndjson(append(people[:len(people):len(people)], part...)...))
	}

	again := e.lines(e.of(e.b, "/export"), e.stranger)
	names := map[string]string{}
	for _, all := range [][]obj{export, again} {
		for _, p := range ofKind(all, "participant") {
			if p := p["participant"].(obj); p["user"] != nil {
				names[p["id"].(string)] = "user " + p["user"].(string)
			}
		}
	}
	var got []obj
	for _, x := range ofKind(again, "event") {
		if x["room"] == "moved" {
			got = append(got, x)
		}
	}
	if len(got) != len(events) {
		t.Fatalf("%d events, want %d", len(got), len(events))
	}
	// One seq was lost with its message, so those after it are one less.
	hole := 0.0
	for i := range events {
		want, have := moved(events[i], names), moved(got[i], names)
		if want["seq"].(float64) > have["seq"].(float64) {
			hole = 1
		}
		want["seq"] = want["seq"].(float64) - hole
		if !reflect.DeepEqual(want, have) || !reflect.DeepEqual(events[i]["original"], got[i]["original"]) {
			t.Errorf("event %d:\n%v\nbecame\n%v", i, want, have)
		}
	}
	room := func(all []obj, name string) obj {
		for _, x := range ofKind(all, "room") {
			if x["room"] == name && (x["board"] == "chat" || x["board"] == "theirs") {
				return x
			}
		}
		t.Fatal("no room", name)
		return nil
	}
	was, is := room(export, "r"), room(again, "moved")
	if was["messages"] != is["messages"] {
		t.Error(was, is)
	}
	for tenant, who := range map[string]string{e.admin: adminRoom("chat", "r"), e.stranger: adminRoom("theirs", "moved")} {
		if pins := e.want(200, "GET", who, tenant, nil)["pins"].([]any); len(pins) != 1 || pins[0].(obj)["id"] != pinned {
			t.Error(who, pins)
		}
	}
	// And both go on.
	e.want(200, "POST", adminRoom("theirs", "moved")+"/events/"+pinned+"/redact", e.stranger, nil)
}
