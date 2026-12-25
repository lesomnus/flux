package api

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/bus"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/push"
	"github.com/lesomnus/flux/msg/push/pushtest"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/msg/webhook"
)

// notifyEnv has notifications on every board, after 300 ms.
type notifyEnv struct {
	*adminEnv
	ps *pushtest.Service
}

const notifyWindow = 300 * time.Millisecond

func startNotify(t *testing.T, change func(n *directory.Notifications)) *notifyEnv {
	t.Helper()
	return runNotify(startAdmin(t), change, true)
}

func runNotify(a *adminEnv, change func(n *directory.Notifications), run bool, boards ...string) *notifyEnv {
	a.Helper()
	e := &notifyEnv{adminEnv: a, ps: pushtest.New()}
	e.Cleanup(e.ps.Close)
	if len(boards) == 0 {
		boards = []string{"chat", "open", "news", "found", "careful", "theirs"}
	}
	for _, id := range boards {
		b, err := e.api.Directory.Board(e.Context(), id)
		if err != nil {
			e.Fatal(err)
		}
		b.Features.Notifications = true
		b.Notifications = directory.Notifications{Level: directory.NotifyAll, Window: notifyWindow, Pause: 10 * time.Minute, Daily: 20}
		if change != nil {
			change(&b.Notifications)
		}
	}
	e.api.Push = push.New(push.Config{
		Store: e.api.Store, Directory: e.api.Directory, Log: e.api.Log, Contact: "mailto:ops@example.com",
		Hosts: []string{"*"}, Private: true, Poll: 20 * time.Millisecond, Retries: []time.Duration{time.Millisecond, time.Millisecond},
	})
	e.api.Push.Use(push.Ways{Present: e.api.present.ask, Link: e.api.roomLinks(context.Background())})
	if run {
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); e.api.Push.Run(ctx) }()
		e.Cleanup(func() { cancel(); <-done })
	}
	return e
}

func boardPath(board, rest string) string { return "/v1/boards/" + board + rest }

// subscribe gives a participant a browser.
func (e *notifyEnv) subscribe(board, token string) *pushtest.Browser {
	e.Helper()
	b := e.ps.Browser()
	if out := e.want(200, "POST", boardPath(board, "/push"), token, b.JSON()); out["subscribed"] != true {
		e.Fatal(out)
	}
	return b
}

func (e *notifyEnv) level(board, token string, level any) {
	e.Helper()
	e.want(200, "PUT", boardPath(board, "/notifications"), token, obj{"level": level})
}

func (e *notifyEnv) follow(board, room, token string, on bool) {
	e.Helper()
	e.want(200, "PUT", roomPath(board, room)+"/follow", token, obj{"following": on})
}

// next waits for the n-th message that any browser got.
func (e *notifyEnv) next(n int) pushtest.Message {
	e.Helper()
	for range 400 {
		got, wrong := e.ps.Got()
		if len(wrong) > 0 {
			e.Fatal(wrong)
		}
		if len(got) >= n {
			return got[n-1]
		}
		time.Sleep(20 * time.Millisecond)
	}
	e.Fatalf("push message %d did not come", n)
	return pushtest.Message{}
}

// quiet checks that there are n messages, and no more after a while.
func (e *notifyEnv) quiet(n int) {
	e.Helper()
	time.Sleep(notifyWindow + 700*time.Millisecond)
	if got, wrong := e.ps.Got(); len(got) != n || len(wrong) > 0 {
		e.Fatalf("%d messages and not %d: %v %v", len(got), n, got, wrong)
	}
}

func with(m obj, kv ...any) obj {
	for i := 0; i < len(kv); i += 2 {
		m[kv[i].(string)] = kv[i+1]
	}
	return m
}

func TestNotificationSettings(t *testing.T) {
	e := startNotify(t, func(n *directory.Notifications) { n.Level = directory.NotifyMentions })
	ann := e.user("chat", "ann")
	path := boardPath("chat", "/notifications")
	out := e.want(200, "GET", path, ann, nil)
	if out["level"] != "mentions" || out["default"] != "mentions" || out["auto_follow"] != false || len(out["push"].(obj)["key"].(string)) != 87 {
		t.Error(out)
	}
	if out := e.want(200, "PUT", path, ann, obj{"level": "off"}); out["level"] != "off" || out["default"] != "mentions" {
		t.Error(out)
	}
	if out := e.want(200, "GET", path, ann, nil); out["level"] != "off" {
		t.Error(out)
	}
	for _, body := range []any{obj{"level": "loud"}, obj{}, obj{"levle": "all"}, obj{"level": ""}, `x`} {
		e.want(400, "PUT", path, ann, body)
	}
	if out := e.want(200, "PUT", path, ann, obj{"level": nil}); out["level"] != "mentions" {
		t.Error(out)
	}

	// Rooms, before and after there are any.
	r := roomPath("chat", "글/1")
	if out := e.want(200, "GET", r+"/follow", ann, nil); out["following"] != false {
		t.Error(out)
	}
	e.want(400, "PUT", r+"/follow", ann, obj{})
	for _, room := range []string{"글/1", "b", "a"} {
		e.follow("chat", room, ann, true)
	}
	e.follow("chat", "b", ann, false)
	if out := e.want(200, "GET", r+"/follow", ann, nil); out["following"] != true {
		t.Error(out)
	}
	out = e.want(200, "GET", boardPath("chat", "/follows?limit=1"), ann, nil)
	if names(out, "follows", "room") != "a" || out["next"] == nil {
		t.Error(out)
	}
	out = e.want(200, "GET", boardPath("chat", "/follows?cursor="+out["next"].(string)), ann, nil)
	if names(out, "follows", "room") != "글/1" || out["next"] != nil {
		t.Error(out)
	}
	// Nobody else's, not even those of the same user on another board.
	for _, who := range []struct{ board, token string }{{"chat", e.user("chat", "bob")}, {"open", e.user("open", "ann")}} {
		if out := e.want(200, "GET", boardPath(who.board, "/follows"), who.token, nil); len(list(out, "follows")) != 0 {
			t.Error(out)
		}
	}

	// Who may not.
	e.want(401, "GET", path, "", nil)
	e.want(401, "GET", boardPath("open", "/notifications"), "", nil) // though it is public
	reader := e.want(200, "POST", "/v1/session", "", obj{"board": "chat"})["token"].(string)
	for _, c := range [][2]string{{"GET", path}, {"PUT", path}, {"GET", boardPath("chat", "/follows")}, {"PUT", r + "/follow"}, {"POST", boardPath("chat", "/push")}} {
		e.want(403, c[0], c[1], reader, obj{"level": "all", "following": true})
	}
	e.want(401, "DELETE", boardPath("chat", "/push"), "", obj{"endpoint": "x"})
	e.want(200, "DELETE", boardPath("chat", "/push"), reader, obj{"endpoint": "x"})
	e.want(403, "GET", boardPath("rough", "/notifications"), e.anon("rough", "x"), nil) // has none
	b, _ := e.api.Directory.Board(t.Context(), "news")
	b.Anonymity = directory.AnonymitySession
	e.want(403, "GET", boardPath("news", "/notifications"), e.anon("news", "x"), nil)
	e.want(200, "GET", boardPath("news", "/notifications"), e.user("news", "x"), nil)
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"user": "ann", "kind": "ban", "board": "chat"})
	e.want(403, "POST", boardPath("chat", "/push"), ann, e.ps.Browser().JSON())
	e.want(200, "DELETE", boardPath("chat", "/push"), ann, obj{"endpoint": "x"})

	features := e.want(200, "POST", "/v1/session", "", obj{"board": "open"})["board"].(obj)["features"].(obj)
	if features["notifications"] != true {
		t.Error(features)
	}
}

func TestPushReasons(t *testing.T) {
	e := startNotify(t, nil)
	annID, ann := e.whoami("chat", "ann")
	bob := e.anon("chat", "bob")
	browser := e.subscribe("chat", ann)
	mine := e.post("chat", "r", ann, "a question")

	// Several become one, of the strongest reason, and what is no message is not counted.
	reply := with(message("an answer"), "reply_to", mine)
	mention := with(message("secret words"), "mentions", []string{annID})
	for _, m := range []obj{mention, reply, with(message("in thread"), "thread", mine), message("to nobody"), related("m.reaction", mine, "key", "+")} {
		e.want(200, "POST", roomPath("chat", "r")+"/events", bob, m)
	}
	e.post("chat", "r", ann, "my own")
	m := e.next(1)
	if m.Browser != browser || m.Data["room"] != "r" || m.Data["board"] != "chat" || m.Data["v"] != 1.0 ||
		m.Data["event"] != mention["id"] || m.Data["seq"] != 2.0 || m.Data["reason"] != "mention" || m.Data["count"] != 3.0 {
		t.Error(m.Data)
	}
	if raw, _ := json.Marshal(m.Data); strings.Contains(string(raw), "secret") || m.Data["from"] != nil {
		t.Error("the text is in it", string(raw))
	}
	e.quiet(1)

	// Followers hear of every message, and those who stopped do not.
	e.follow("chat", "s", ann, true)
	plain := e.post("chat", "s", bob, "hello")
	if m := e.next(2); m.Data["event"] != plain || m.Data["reason"] != "follow" {
		t.Error(m.Data)
	}
	e.follow("chat", "t", ann, true)
	e.follow("chat", "t", ann, false)
	e.post("chat", "t", bob, "hello")
	e.follow("chat", "u", ann, true)
	e.level("chat", ann, "mentions")
	e.post("chat", "u", bob, "hello")
	e.quiet(2)
	e.want(200, "POST", roomPath("chat", "u")+"/events", bob, with(message("hey"), "mentions", []string{annID}))
	if m := e.next(3); m.Data["reason"] != "mention" || m.Data["count"] != 1.0 {
		t.Error(m.Data)
	}
	e.level("chat", ann, "off")
	e.want(200, "POST", roomPath("chat", "v")+"/events", bob, with(message("hey"), "mentions", []string{annID}))
	// Turned off between the message and the notification.
	e.level("chat", ann, "all")
	e.want(200, "POST", roomPath("chat", "w")+"/events", bob, with(message("hey"), "mentions", []string{annID}))
	time.Sleep(notifyWindow / 3)
	e.level("chat", ann, "off")
	e.quiet(3)
}

func TestPushSnippetAndAutoFollow(t *testing.T) {
	e := startNotify(t, func(n *directory.Notifications) { n.Snippet, n.AutoFollow = true, true })
	ann, bob, cat := e.anon("chat", "ann"), e.user("chat", "bob"), e.anon("chat", "cat")
	e.subscribe("chat", ann)
	e.post("chat", "r", ann, "first")
	eventually(t, func() bool {
		return e.want(200, "GET", roomPath("chat", "r")+"/follow", ann, nil)["following"] == true
	})
	e.post("chat", "r", bob, strings.Repeat("가", 300))
	m := e.next(1)
	if m.Data["reason"] != "follow" || m.Data["from"] != "bob" || m.Data["text"] != strings.Repeat("가", 200)+"…" {
		t.Error(m.Data)
	}
	// Writing does not undo that somebody stopped.
	e.follow("chat", "s", ann, false)
	e.post("chat", "s", ann, "mine")
	time.Sleep(200 * time.Millisecond)
	e.post("chat", "s", cat, "theirs")
	e.quiet(1)
}

func TestPushTellsNothingHidden(t *testing.T) {
	e := startNotify(t, func(n *directory.Notifications) { n.Snippet = true })
	annID, ann := e.whoami("careful", "ann")
	bob := e.anon("careful", "bob")
	e.subscribe("careful", ann)
	e.follow("careful", "r", ann, true)
	e.want(200, "POST", roomPath("careful", "r")+"/events", bob, with(message("waits"), "mentions", []string{annID}))
	e.want(200, "POST", roomPath("careful", "r")+"/events", bob, message("rejected"))
	e.quiet(0)
	q := e.queue("board=careful")
	e.want(200, "POST", e.of(e.a, "/held/reject"), e.mod, obj{"ids": []any{q[1].(obj)["id"]}})
	e.want(200, "POST", e.of(e.a, "/held/approve"), e.mod, obj{"ids": []any{q[0].(obj)["id"]}})
	if m := e.next(1); m.Data["text"] != "waits" || m.Data["count"] != 1.0 {
		t.Error(m.Data)
	}

	// Redacted, or hidden by reports, before it was told of. The rest still is.
	annID, ann = e.whoami("found", "ann")
	bob = e.anon("found", "bob")
	e.subscribe("found", ann)
	hey := func(room, body string) string {
		m := with(message(body), "mentions", []string{annID})
		e.want(200, "POST", roomPath("found", room)+"/events", bob, m)
		return m["id"].(string)
	}
	gone := hey("gone", "gone")
	e.want(200, "POST", roomPath("found", "gone")+"/events", bob, related("m.redaction", gone))
	bad := hey("bad", "bad")
	e.want(200, "POST", roomPath("found", "bad")+"/events/"+bad+"/report", e.anon("found", "cat"), nil)
	good := hey("half", "good")
	bad = hey("half", "bad")
	e.want(200, "POST", roomPath("found", "half")+"/events", bob, related("m.redaction", bad))
	if m := e.next(2); m.Data["event"] != good || m.Data["count"] != 1.0 {
		t.Error(m.Data)
	}
	// Edited: the text that is there now.
	was := hey("edited", "before")
	e.want(200, "POST", roomPath("found", "edited")+"/events", bob, related("m.edit", was, "body", "after"))
	if m := e.next(3); m.Data["text"] != "after" {
		t.Error(m.Data)
	}
	// Nor is somebody told of a room that they are banned from.
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": annID, "kind": "ban", "board": "found", "room": "no"})
	hey("no", "x")
	e.quiet(3)

	// Redacted while the push message was waiting to be sent again.
	b := e.subscribe("found", ann)
	e.ps.Answer(b, 500)
	e.api.Push.Retries = []time.Duration{time.Second, time.Second}
	late := hey("late", "late")
	n := e.ps.Attempts()
	eventually(t, func() bool { return e.ps.Attempts() >= n+2 }) // both browsers
	e.want(200, "POST", roomPath("found", "late")+"/events", bob, related("m.redaction", late))
	time.Sleep(time.Second)
	e.quiet(4)
	if e.scalar(`SELECT count(*) FROM pushes WHERE tenant = $1`, e.a) != 0 {
		t.Error("something still waits")
	}
}

func TestPushNotToWhoIsThere(t *testing.T) {
	// Two processes, of which the one that tells is not the one with the socket.
	run, b := uuid.NewString(), &flakyBus{Bus: bus.NewLocal()}
	e := runNotify(startAdminWith(t, run, b), nil, true)
	other := runNotify(startAdminWith(t, run, b), nil, false)
	annID, ann := e.whoami("chat", "ann")
	bob := e.anon("chat", "bob")
	e.subscribe("chat", ann)
	e.follow("chat", "r", ann, true)
	e.follow("chat", "s", ann, true)

	there := other.join(ann, "chat", "r")
	here := e.join(ann, "chat", "s")
	e.post("chat", "r", bob, "seen on the other")
	e.post("chat", "s", bob, "seen here")
	e.quiet(0)
	// A socket that is in another room does not count.
	there.send(obj{"op": "unsub", "board": "chat", "room": "r"})
	here.ws.CloseNow()
	time.Sleep(100 * time.Millisecond)
	e.want(200, "POST", roomPath("chat", "r")+"/events", bob, with(message("hey"), "mentions", []string{annID}))
	if m := e.next(1); m.Data["count"] != 1.0 {
		t.Error("what they saw is counted", m.Data)
	}
	// What was read elsewhere is not told.
	e.post("chat", "s", bob, "read")
	e.want(200, "PUT", roomPath("chat", "s")+"/read", ann, obj{"seq": 2})
	e.quiet(1)
}

func TestPushPauseAndCap(t *testing.T) {
	e := startNotify(t, func(n *directory.Notifications) { n.Daily = 3 })
	ann, bob := e.anon("chat", "ann"), e.anon("chat", "bob")
	e.subscribe("chat", ann)
	for _, r := range []string{"r", "s", "t", "u"} {
		e.follow("chat", r, ann, true)
	}
	e.post("chat", "r", bob, "1")
	e.next(1)
	e.post("chat", "r", bob, "2")
	e.quiet(1) // not again so soon
	e.exec(`UPDATE notices SET due_at = now() WHERE tenant = $1`, e.a)
	if m := e.next(2); m.Data["count"] != 1.0 || m.Data["seq"] != 2.0 {
		t.Error("the first is told again", m.Data)
	}
	// Whoever read it is told of the next at once.
	e.want(200, "PUT", roomPath("chat", "r")+"/read", ann, obj{"seq": 2})
	e.post("chat", "r", bob, "3")
	if m := e.next(3); m.Data["count"] != 1.0 || m.Data["seq"] != 3.0 {
		t.Error(m.Data)
	}
	// That was all for today, on this board.
	e.post("chat", "s", bob, "4")
	e.quiet(3)
	open := e.anon("open", "ann")
	e.subscribe("open", open)
	e.follow("open", "r", open, true)
	e.post("open", "r", e.anon("open", "bob"), "5")
	e.next(4)
	e.exec(`UPDATE notify_days SET day = day - 1 WHERE tenant = $1`, e.a)
	e.post("chat", "t", bob, "6")
	e.next(5)
}

func TestPushSubscriptions(t *testing.T) {
	e := startNotify(t, nil)
	ann, bob := e.anon("chat", "ann"), e.anon("chat", "bob")
	count := func(want int64) {
		t.Helper()
		if n := e.scalar(`SELECT count(*) FROM push_subscriptions WHERE tenant = $1`, e.a); n != want {
			t.Errorf("%d subscriptions and not %d", n, want)
		}
	}
	gone, flaky, refused := e.subscribe("chat", ann), e.subscribe("chat", ann), e.subscribe("chat", ann)
	e.want(200, "POST", boardPath("chat", "/push"), ann, gone.JSON()) // no second one
	count(3)
	e.ps.Answer(gone, 410)
	e.ps.Answer(flaky, 500, 429)
	e.ps.Answer(refused, 403)
	e.follow("chat", "r", ann, true)
	e.post("chat", "r", bob, "1")
	if m := e.next(1); m.Browser != flaky {
		t.Error("the wrong one")
	}
	e.quiet(1)
	count(2)
	if n := e.scalar(`SELECT count(*) FROM push_subscriptions WHERE tenant = $1 AND failing_since IS NOT NULL`, e.a); n != 1 {
		t.Error(n)
	}
	if n := e.scalar(`SELECT count(*) FROM pushes WHERE tenant = $1`, e.a); n != 0 {
		t.Error("still waiting", n)
	}

	// The next one to use the browser gets nothing of the one before.
	e.want(200, "POST", boardPath("chat", "/push"), bob, flaky.JSON())
	count(2)
	e.want(200, "DELETE", boardPath("chat", "/push"), bob, flaky.JSON())
	if out := e.want(200, "DELETE", boardPath("chat", "/push"), bob, flaky.JSON()); out["subscribed"] != false {
		t.Error(out)
	}
	count(1)

	// The newest ten of one participant.
	for range 11 {
		e.subscribe("chat", ann)
	}
	count(10)
	if e.scalar(`SELECT count(*) FROM push_subscriptions WHERE endpoint = $1`, refused.Endpoint) != 0 {
		t.Error("the oldest is still there")
	}
	for _, body := range []any{obj{}, obj{"endpoint": gone.Endpoint}, with(gone.JSON(), "endpoint", "ftp://x")} {
		e.want(400, "POST", boardPath("chat", "/push"), ann, body)
	}

	// What is dead is removed.
	e.exec(`UPDATE push_subscriptions SET failing_since = now() - interval '15 days' WHERE id = (SELECT max(id) FROM push_subscriptions WHERE tenant = $1)`, e.a)
	e.exec(`UPDATE push_subscriptions SET seen_at = now() - interval '181 days' WHERE id = (SELECT min(id) FROM push_subscriptions WHERE tenant = $1)`, e.a)
	if err := e.api.Store.Tidy(t.Context()); err != nil {
		t.Fatal(err)
	}
	count(8)
}

func TestPushKeepsTenantsApart(t *testing.T) {
	e := startNotify(t, nil)
	// The same visitor, by the same seed, with the same browser at two tenants, and rooms of
	// the same name.
	ann, theirs := e.anon("chat", "ann"), e.anon("theirs", "ann")
	key := func(board, token string) string {
		return e.want(200, "GET", boardPath(board, "/notifications"), token, nil)["push"].(obj)["key"].(string)
	}
	ours, other := key("chat", ann), key("theirs", theirs)
	if ours == other || ours != key("open", e.anon("open", "x")) || ours != key("chat", ann) {
		t.Error("the keys are not one for each tenant")
	}
	b := e.subscribe("chat", ann)
	e.want(200, "POST", boardPath("theirs", "/push"), theirs, b.JSON())
	e.follow("chat", "r", ann, true)
	e.follow("theirs", "r", theirs, true)
	e.want(403, "GET", boardPath("chat", "/notifications"), theirs, nil)
	e.want(403, "POST", boardPath("chat", "/push"), theirs, b.JSON())

	e.post("theirs", "r", e.anon("theirs", "bob"), "of b")
	if m := e.next(1); m.Data["board"] != "theirs" || m.Key != other {
		t.Error(m.Data, m.Key)
	}
	e.quiet(1)
	// Mentioning the id that somebody has at another tenant tells nobody.
	id, _ := e.whoami("theirs", "ann")
	e.want(200, "POST", roomPath("chat", "q")+"/events", e.anon("chat", "bob"), with(message("x"), "mentions", []string{id}))
	e.quiet(1)
	e.want(200, "DELETE", boardPath("theirs", "/push"), theirs, b.JSON())
	e.post("chat", "r", e.anon("chat", "bob"), "of a")
	if m := e.next(2); m.Data["board"] != "chat" || m.Key != ours {
		t.Error(m.Data)
	}

	// Everything of one goes, and nothing of the other.
	for _, tenant := range []string{e.a, e.b} {
		if e.scalar(`SELECT count(*) FROM follows WHERE tenant = $1`, tenant) != 1 {
			t.Error("no follow of", tenant)
		}
	}
	e.want(200, "DELETE", "/v1/admin/tenants/"+e.a+"/data", e.operator, obj{"tenant": e.a})
	for _, table := range []string{"follows", "push_subscriptions", "vapid_keys", "notices", "notify_days", "pushes"} {
		if e.scalar(`SELECT count(*) FROM `+table+` WHERE tenant = $1`, e.a) != 0 {
			t.Error("left in", table)
		}
	}
	if e.scalar(`SELECT count(*) FROM follows WHERE tenant = $1`, e.b) != 1 {
		t.Error("the other tenant lost something")
	}
	if key("theirs", theirs) != other {
		t.Error("the other tenant has another key")
	}
}

func TestNotifyWebhooks(t *testing.T) {
	e := startNotify(t, nil)
	e.runWebhooks()
	const secret = "0123456789abcdef"
	rec, digests, stranger := receive(t, secret), receive(t, secret), receive(t, secret)
	add := func(tenant, token, url string, kinds ...string) {
		t.Helper()
		e.want(200, "POST", e.of(tenant, "/webhooks"), token, obj{"url": url, "secret": secret, "kinds": kinds})
	}
	add(e.a, e.admin, rec.URL, webhook.Notify)
	add(e.a, e.admin, digests.URL, webhook.NotifyDigest)
	add(e.b, e.stranger, stranger.URL, webhook.Notify, webhook.NotifyDigest)

	ann, bob := e.user("chat", "ann"), e.anon("chat", "bob")
	mine := e.post("chat", "r", ann, "a question")
	bobs := e.post("chat", "r", bob, "another")
	for i := range 2 {
		e.want(200, "POST", roomPath("chat", "r")+"/events", bob, with(message(fmt.Sprint("answer ", i)), "reply_to", mine))
	}
	// A visitor has no id at the site, and one who was only mentioned has none that is known.
	e.want(200, "POST", roomPath("chat", "r")+"/events", ann, with(message("to bob"), "reply_to", bobs, "mention_users", []string{"nobody"}))
	d := rec.wait(t, 1)
	data := d["data"].(obj)
	annID := session.ParticipantID(e.a, session.KindUser, "ann")
	if d["kind"] != "notify" || d["board"] != "chat" || d["room"] != "r" || data["reason"] != "reply" || data["count"] != 2.0 ||
		fmt.Sprint(data["participant"]) != fmt.Sprint(obj{"id": annID, "user": "ann", "name": "ann"}) ||
		data["event"].(obj)["body"] != "answer 1" {
		t.Error(d)
	}

	// The digest of the day before: what was said to ann and she did not read.
	e.post("chat", "s", ann, "x")
	e.want(200, "POST", roomPath("chat", "s")+"/events", bob, with(message("read"), "mention_users", []string{"ann"}))
	e.want(200, "PUT", roomPath("chat", "s")+"/read", ann, obj{"seq": 2})
	e.want(200, "POST", roomPath("chat", "s")+"/events", bob, with(message("unread"), "mention_users", []string{"ann"}))
	e.post("chat", "s", bob, "to nobody")
	eventually(t, func() bool { return e.scalar(`SELECT count(*) FROM digests WHERE tenant = $1`, e.a) == 2 })
	e.exec(`UPDATE digests SET created_at = now() - interval '25 hours' WHERE tenant = $1`, e.a)
	d = digests.wait(t, 1)
	data = d["data"].(obj)
	items := data["items"].([]any)
	if d["kind"] != "notify.digest" || d["room"] != nil || data["count"] != 3.0 || len(items) != 3 ||
		items[0].(obj)["room"] != "s" || items[0].(obj)["reason"] != "mention" || items[0].(obj)["event"].(obj)["body"] != "unread" ||
		items[2].(obj)["event"].(obj)["body"] != "answer 0" || data["participant"].(obj)["user"] != "ann" {
		t.Error(d)
	}
	time.Sleep(1500 * time.Millisecond)
	digests.mu.Lock()
	defer digests.mu.Unlock()
	if len(digests.got) != 1 || e.scalar(`SELECT count(*) FROM digests WHERE tenant = $1`, e.a) != 0 {
		t.Error("a digest came twice", digests.got)
	}
	stranger.mu.Lock()
	defer stranger.mu.Unlock()
	if len(stranger.got) != 0 {
		t.Error("another tenant heard", stranger.got)
	}
}

func TestNotifyWebhooksOfAPlanWithoutThem(t *testing.T) {
	e := startNotify(t, nil)
	e.runWebhooks()
	rec := receive(t, "0123456789abcdef")
	e.want(200, "POST", e.of(e.a, "/webhooks"), e.admin, obj{"url": rec.URL, "secret": "0123456789abcdef", "kinds": []string{webhook.Notify, webhook.NotifyDigest}})
	tenant, err := e.api.Directory.Tenant(t.Context(), e.a)
	if err != nil {
		t.Fatal(err)
	}
	tenant.NoWebhooks = true
	ann := e.user("chat", "ann")
	e.subscribe("chat", ann)
	mine := e.post("chat", "r", ann, "a question")
	e.want(200, "POST", roomPath("chat", "r")+"/events", e.anon("chat", "bob"), with(message("answer"), "reply_to", mine))
	e.next(1) // browsers still are told
	e.quiet(1)
	rec.mu.Lock()
	defer rec.mu.Unlock()
	if len(rec.got) != 0 || e.scalar(`SELECT count(*) FROM digests WHERE tenant = $1`, e.a) != 0 {
		t.Error("the plan has no webhooks", rec.got)
	}
}

func TestNotificationsErasedAndExported(t *testing.T) {
	e := startNotify(t, nil)
	ann, bob := e.user("chat", "ann"), e.anon("chat", "bob")
	other := e.user("chat", "other")
	for _, token := range []string{ann, other} {
		e.subscribe("chat", token)
		e.follow("chat", "r", token, true)
		e.follow("chat", "q", token, false)
		e.level("chat", token, "all")
	}
	e.post("chat", "r", bob, "hello")
	e.next(2)
	lines := e.lines(e.of(e.a, "/participants/user:ann/export"), e.admin)
	if got := ofKind(lines, "notifications"); len(got) != 1 || got[0]["level"] != "all" || got[0]["board"] != "chat" {
		t.Error(got)
	}
	if got := ofKind(lines, "follow"); len(got) != 2 || got[0]["room"] != "q" || got[0]["following"] != false || got[1]["following"] != true {
		t.Error(got)
	}
	if got := ofKind(lines, "push"); len(got) != 1 || "http://"+got[0]["service"].(string) != e.ps.URL {
		t.Error(got)
	}
	if len(ofKind(lines, "participant")) != 1 || len(ofKind(lines, "end")) != 1 {
		t.Error(lines)
	}

	if out := e.want(200, "POST", e.of(e.a, "/participants/user:ann/erase"), e.admin, nil); out["done"] != true {
		t.Error(out)
	}
	for _, table := range []string{"follows", "push_subscriptions", "notify_prefs", "notices", "notify_days"} {
		n := e.scalar(`SELECT count(*) FROM `+table+` WHERE tenant = $1 AND participant_id = $2`, e.a, session.ParticipantID(e.a, session.KindUser, "ann"))
		left := e.scalar(`SELECT count(*) FROM `+table+` WHERE tenant = $1 AND participant_id = $2`, e.a, session.ParticipantID(e.a, session.KindUser, "other"))
		if n != 0 || left == 0 {
			t.Error(table, n, left)
		}
	}
	e.post("chat", "s", bob, "x")
	e.quiet(2)
}

func TestManyFollowers(t *testing.T) {
	e := startNotify(t, nil)
	const n = 300
	e.exec(`INSERT INTO follows (tenant, participant_id, board, room, following) SELECT $1, 'p_' || i, 'chat', 'r', true FROM generate_series(1, $2::int) i`, e.a, n)
	e.exec(`INSERT INTO push_subscriptions (tenant, board, participant_id, endpoint, p256dh, auth) SELECT $1, 'chat', 'p_' || i, $3 || '/none/' || i, '\x00', '\x00' FROM generate_series(1, $2::int) i`, e.a, n, e.ps.URL)
	bob := e.anon("chat", "bob")
	for i := range 20 {
		e.post("chat", "r", bob, fmt.Sprint(i))
	}
	eventually(t, func() bool {
		return e.scalar(`SELECT count(*) FROM notify_days WHERE tenant = $1`, e.a) == n
	})
	if m := e.scalar(`SELECT max(sent) FROM notify_days WHERE tenant = $1`, e.a); m != 1 {
		t.Error("told more than once", m)
	}
}

func TestFollowLimit(t *testing.T) {
	e := startNotify(t, nil)
	id, ann := e.whoami("chat", "ann")
	e.exec(`INSERT INTO follows (tenant, participant_id, board, room, following) SELECT $1, $2, 'chat', 'x' || i, true FROM generate_series(1, $3::int) i`, e.a, id, store.MaxFollows)
	e.want(413, "PUT", roomPath("chat", "one more")+"/follow", ann, obj{"following": true})
	e.want(200, "PUT", roomPath("chat", "x1")+"/follow", ann, obj{"following": true})
	e.want(200, "PUT", roomPath("chat", "x1")+"/follow", ann, obj{"following": false})
	e.want(200, "PUT", roomPath("chat", "one more")+"/follow", ann, obj{"following": true})
}
