package api

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/webhook"
)

// TestNothingStoppedIsNotified has somebody who would be told of anything, and messages to
// them that were shown to nobody: by push, by webhooks and in the digest.
func TestNothingStoppedIsNotified(t *testing.T) {
	e := startNotify(t, func(n *directory.Notifications) { n.Snippet, n.AutoFollow = true, true })
	e.runWebhooks()
	const secret, hidden = "0123456789abcdef", "zzhiddenzz"
	told, digests := receive(t, secret), receive(t, secret)
	add := func(url, kind string) {
		e.want(200, "POST", e.of(e.a, "/webhooks"), e.admin, obj{"url": url, "secret": secret, "kinds": []string{kind}})
	}
	add(told.URL, webhook.Notify)
	add(digests.URL, webhook.NotifyDigest)

	ann := e.user("chat", "ann-of-the-site", "writer") // webhooks tell only of users, and hooks are not asked of writers
	annID := e.partOf(ann)
	e.subscribe("chat", ann)

	// try sends one for each reason that ann could be told for. The room is hers, and she
	// follows it.
	try := func(room, token string, want func(what string, status int, ev obj)) {
		t.Helper()
		mine := e.post("chat", room, ann, "a question")
		e.follow("chat", room, ann, true)
		for what, m := range map[string]obj{
			"mention": with(message(hidden), "mentions", []string{annID}),
			"user":    with(message(hidden), "mention_users", []string{"ann-of-the-site"}),
			"reply":   with(message(hidden), "reply_to", mine),
			"thread":  with(message(hidden), "thread", mine),
			"follow":  message(hidden),
		} {
			status, ev := e.sent("chat", room, token, m)
			want(what, status, ev)
		}
	}
	held := func(what string, status int, ev obj) {
		t.Helper()
		if status != 200 || ev["held"] != true {
			t.Error(what, status, ev)
		}
	}
	refused := func(status int, reason string) func(string, int, obj) {
		return func(what string, got int, er obj) {
			t.Helper()
			if got != status || er["reason"] != reason {
				t.Error(what, got, er)
			}
		}
	}

	slyID, sly := e.whoami("chat", "sly")
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": slyID, "kind": "shadow"})
	try("shadow", sly, func(what string, status int, ev obj) {
		t.Helper()
		if status != 200 || ev["held"] != nil || ev["seq"] == 0.0 {
			t.Error(what, status, ev)
		}
	})
	if n := e.scalar(`SELECT count(*) FROM held WHERE tenant = $1 AND cause = 'shadow'`, e.a); n != 5 {
		t.Error(n, "shadows")
	}

	slow := e.anon("chat", "slow")
	e.want(200, "PATCH", adminRoom("chat", "slow"), e.mod, obj{"slow_mode": 600})
	e.post("chat", "slow", slow, "the one that is let through, before ann is there")
	eventually(t, func() bool { // it was looked at, which makes its writer a follower
		return e.scalar(`SELECT count(*) FROM follows WHERE tenant = $1 AND participant_id = $2`, e.a, e.partOf(slow)) == 1
	})
	try("slow", slow, refused(429, "slow_mode"))

	j := startJudge(t, secret)
	set := func(on string) {
		e.guard("chat", obj{"hook": obj{"url": j.URL, "secret": secret, "on_failure": on}})
	}
	set("hold")
	j.says(200, `{"action":"hold"}`, 0)
	try("hook-hold", e.anon("chat", "h1"), held)
	j.says(200, `{"action":"reject"}`, 0)
	try("hook-reject", e.anon("chat", "h2"), refused(400, "rejected"))
	j.says(500, ``, 0)
	try("hook-down", e.anon("chat", "h3"), held)
	e.guard("chat", obj{"hook": nil, "challenge": obj{"kind": "pow", "difficulty": 8}})
	try("challenge", e.anon("chat", "robot"), refused(403, "challenge"))
	e.guard("chat", obj{"challenge": nil})

	e.quiet(0)
	if n := e.scalar(`SELECT count(*) FROM notices n JOIN rooms r ON r.id = n.room_id WHERE n.tenant = $1 AND r.key = 'shadow'`, e.a); n != 0 {
		t.Error(n, "notices of the shadow banned")
	}
	for _, table := range []string{"notices", "pushes", "digests", "notify_days"} {
		if n := e.scalar(`SELECT count(*) FROM `+table+` WHERE tenant = $1`, e.a); n != 0 {
			t.Error(n, "rows in", table)
		}
	}
	if n := e.scalar(`SELECT count(*) FROM deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE w.tenant = $1`, e.a); n != 0 {
		t.Error(n, "deliveries")
	}
	// Writing makes a follower of whoever does, but not of who was not heard.
	if n := e.scalar(`SELECT count(*) FROM follows WHERE tenant = $1 AND participant_id <> $2 AND room <> 'slow'`, e.a, annID); n != 0 {
		t.Error(n, "followers")
	}

	// All of it works: a message that gets through is told of, without the others.
	ok := with(message("heard"), "mentions", []string{annID})
	if status, er := e.sent("chat", "shadow", e.anon("chat", "bob"), ok); status != 200 {
		t.Fatal(er)
	}
	if m := e.next(1); m.Data["event"] != ok["id"] || m.Data["count"] != 1.0 || m.Data["text"] != "heard" {
		t.Error(m.Data)
	}
	if d := told.wait(t, 1); d["data"].(obj)["count"] != 1.0 || strings.Contains(jsonOf(d), hidden) {
		t.Error(d)
	}
	e.exec(`UPDATE digests SET created_at = now() - interval '25 hours' WHERE tenant = $1`, e.a)
	if d := digests.wait(t, 1); d["data"].(obj)["count"] != 1.0 || strings.Contains(jsonOf(d), hidden) {
		t.Error(d)
	}
	// One that staff let through is told of then, once it is in the log.
	q := e.queue("cause=hook&room=hook-hold&board=chat")
	if len(q) != 5 {
		t.Fatal(q)
	}
	e.want(200, "POST", e.of(e.a, "/held/approve"), e.mod, obj{"ids": []any{q[0].(obj)["id"]}})
	if m := e.next(2); m.Data["room"] != "hook-hold" || m.Data["count"] != 1.0 {
		t.Error(m.Data)
	}
	e.quiet(2)
}

func jsonOf(v any) string {
	raw, _ := json.Marshal(v)
	return string(raw)
}
