package api

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/lesomnus/flux/msg/store"
)

// A shadow banned participant votes, and only they find it counted.
func TestShadowVotes(t *testing.T) {
	e := startContent(t, false)
	id, sly := e.whoami("rich", "sly")
	bob, cat := e.anon("rich", "bob"), e.anon("rich", "cat")
	polls := map[string]obj{"always": poll(), "voted": poll("results", "voted"), "named": poll("named", true, "multiple", true)}
	for _, m := range polls {
		e.sendTo(200, "rich", bob, m)
		e.sendTo(200, "rich", cat, vote(m["id"], 0))
	}
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": id, "kind": "shadow", "board": "rich"})
	watch, own := e.join(bob, "rich", "r"), e.join(sly, "rich", "r")
	before := e.log("rich", bob)
	at := func(m obj, rest string) string {
		return roomPath("rich", "r") + "/events/" + m["id"].(string) + rest
	}

	e.sendTo(400, "rich", sly, vote(polls["always"]["id"], 7))
	votes := map[string]obj{}
	for name, m := range polls {
		v := vote(m["id"], 1)
		votes[name] = v
		ev := e.sendTo(200, "rich", sly, v)["event"].(obj)
		if ev["held"] != nil || ev["seq"] == 0.0 || fmt.Sprint(ev["options"]) != "[1]" {
			t.Error(name, ev)
		}
		got := own.next("event")["event"].(obj)
		if want := map[string]string{"always": "voter", "voted": "voter", "named": id}[name]; got["id"] != v["id"] || got["sender"].(obj)["id"] != want || (got["options"] == nil) != (name == "voted") {
			t.Error(name, "the own socket hears", got)
		}
		if er := e.sendTo(409, "rich", sly, vote(m["id"], 2))["error"].(obj); er["event_id"] != v["id"] {
			t.Error(name, er)
		}
		e.sendTo(200, "rich", sly, v) // again
	}

	// To its sender it counts, and nowhere else.
	for name, m := range polls {
		mine := e.one("rich", sly, m["id"].(string))
		if votesOf(mine) != "[1 1 0] of 2" || mine["my_vote"].(obj)["id"] != votes[name]["id"] {
			t.Error(name, mine)
		}
		if out := e.want(200, "GET", at(m, "/poll"), sly, nil); votesOf(out) != "[1 1 0] of 2" || out["my_vote"].(obj)["id"] != votes[name]["id"] {
			t.Error(name, out)
		}
		for who, token := range map[string]string{"bob": bob, "cat": cat, "nobody": ""} {
			want := "[1 0 0] of 1"
			if name == "voted" && who != "cat" {
				want = "<nil> of 1"
			}
			if got := votesOf(e.one("rich", token, m["id"].(string))); got != want {
				t.Error(name, who, got)
			}
			if got := votesOf(e.want(200, "GET", at(m, "/poll"), token, nil)); got != want {
				t.Error(name, who, "alone", got)
			}
		}
		if ev := list(e.want(200, "GET", adminRoom("rich", "r")+"/events", e.mod, nil), "events"); strings.Contains(jsonOf(ev), `"voters":2`) {
			t.Error("staff see it counted")
		}
	}
	if out := e.want(200, "GET", at(polls["named"], "/votes"), bob, nil); strings.Contains(jsonOf(out), id) {
		t.Error(out)
	}
	if after := e.log("rich", bob); jsonOf(after) != jsonOf(before) {
		t.Error("the log of others changed")
	}
	// Results that wait for the vote are not in the log, for them as for everybody.
	for _, ev := range e.log("rich", sly) {
		if ev["my_vote"] != nil || ev["id"] == polls["voted"]["id"] && ev["poll"].(obj)["votes"] != nil {
			t.Error(ev)
		}
	}
	// Nobody is told who voted for what, staff neither.
	if got := e.queue("cause=shadow"); len(got) != 0 {
		t.Error("staff are told of votes", got)
	}

	// Taken back, with the options in the answer, and given anew.
	undo := e.sendTo(200, "rich", sly, related("m.redaction", votes["always"]["id"]))["event"].(obj)
	if undo["relates_to"] != polls["always"]["id"] || fmt.Sprint(undo["options"]) != "[1]" {
		t.Error(undo)
	}
	if got := e.one("rich", sly, polls["always"]["id"].(string)); votesOf(got) != "[1 0 0] of 1" || got["my_vote"] != nil {
		t.Error(got)
	}
	e.sendTo(200, "rich", sly, vote(polls["always"]["id"], 2))

	// A poll of their own that nobody sees.
	mine := poll("closes_in", 60)
	if ev := e.sendTo(200, "rich", sly, mine)["event"].(obj); ev["poll"].(obj)["closes_at"] == nil {
		t.Error(ev)
	}
	e.sendTo(400, "rich", sly, vote(mine["id"], 0, 1))
	e.sendTo(200, "rich", sly, vote(mine["id"], 0))
	if out := e.want(200, "GET", at(mine, "/poll"), sly, nil); votesOf(out) != "[1 0 0] of 1" {
		t.Error(out)
	}
	e.want(404, "GET", at(mine, "/poll"), bob, nil)
	e.sendTo(404, "rich", bob, vote(mine["id"], 0))
	e.sendTo(200, "rich", sly, related("m.poll_close", mine["id"]))
	e.sendTo(409, "rich", sly, related("m.poll_close", mine["id"]))
	if got := e.one("rich", sly, mine["id"].(string)); got["poll"].(obj)["closed"] != true {
		t.Error(got)
	}

	// Of all that bob heard nothing: the next is what cat says.
	e.sendTo(200, "rich", cat, message("after"))
	if f := watch.next("event")["event"].(obj); f["body"] != "after" {
		t.Error(f)
	}
}

// What a poll says is looked at like a text, votes are no messages, and the site itself is
// not looked at.
func TestGuardAndPolls(t *testing.T) {
	e := startContent(t, false)
	e.runWebhooks()
	j := startJudge(t, "0123456789abcdef")
	hook := obj{"url": j.URL, "secret": "0123456789abcdef"}
	e.guard("rich", obj{"hook": hook})
	a, b := e.anon("rich", "a"), e.anon("rich", "b")
	m := poll("closes_in", 60)
	e.sendTo(200, "rich", a, m)
	asked := j.got[0]["data"].(obj)["event"].(obj)
	if fmt.Sprint(asked["poll"].(obj)["options"]) != "[yes no maybe]" || asked["poll"].(obj)["closes_at"] == nil {
		t.Error(asked)
	}
	e.sendTo(200, "rich", a, vote(m["id"], 0))
	if j.asked() != 1 {
		t.Error("asked about a vote")
	}
	j.says(200, `{"action":"replace","body":" "}`, 0) // a poll has a question
	if ev := e.sendTo(200, "rich", a, poll())["event"].(obj); ev["body"] != "Shall we?" {
		t.Error(ev)
	}

	e.guard("rich", obj{"hook": nil, "newcomers": obj{"anonymous": true}})
	if er := e.sendTo(400, "rich", a, poll("options", []string{"yes", "https://x.example"}))["error"].(obj); er["reason"] != "newcomer_link" {
		t.Error(er)
	}
	e.guard("rich", obj{"newcomers": nil, "flood": obj{"writers": 2}})
	e.sendTo(200, "rich", a, poll("options", []string{"apples", "pears"}))
	if ev := e.sendTo(200, "rich", b, poll("options", []string{"apples", "plums"}))["event"].(obj); ev["held"] != nil {
		t.Error("another poll", ev)
	}
	if ev := e.sendTo(200, "rich", b, poll("options", []string{"apples", "pears"}))["event"].(obj); ev["held"] != true {
		t.Error("the same poll", ev)
	}

	// Neither waits for the other: a vote takes no turn, and needs none.
	e.guard("rich", obj{"flood": nil, "slow_mode": 600, "daily_messages": 100})
	c := e.anon("rich", "c")
	e.sendTo(200, "rich", c, vote(m["id"], 1))
	e.sendTo(200, "rich", c, message("one"))
	e.sendTo(429, "rich", c, message("two"))
	e.sendTo(200, "rich", c, related("m.redaction", e.one("rich", c, m["id"].(string))["my_vote"].(obj)["id"]))
	e.sendTo(200, "rich", c, vote(m["id"], 2))

	// The site says what it wants, as often as it wants.
	j.says(200, `{"action":"reject"}`, 0)
	n := j.asked()
	e.guard("rich", obj{"hook": hook, "challenge": obj{"kind": "pow"}, "newcomers": obj{"minutes": 60, "anonymous": true, "messages": "hold"}, "flood": obj{"writers": 2}})
	for range 3 {
		if ev := e.want(200, "POST", adminRoom("rich", "r")+"/messages", e.admin, message("see https://x.example"))["event"].(obj); ev["held"] != nil {
			t.Error(ev)
		}
	}
	if j.asked() != n {
		t.Error("the hook was asked about the site itself")
	}
	e.sendTo(403, "rich", c, vote(m["id"], 1)) // but a robot does not vote
}

func TestShadowMessagesEnd(t *testing.T) {
	e := startContent(t, false)
	id, sly := e.whoami("rich", "sly")
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": id, "kind": "shadow"})
	m := message("soon gone")
	m["expires_in"] = 10
	if ev := e.sendTo(200, "rich", sly, m)["event"].(obj); ev["expires_at"] == nil {
		t.Error(ev)
	}
	if e.one("rich", sly, m["id"].(string))["expires_at"] == nil {
		t.Error("does not say when it ends")
	}
	e.exec(`UPDATE held SET created_at = $2 WHERE tenant = $1`, e.a, time.Now().Add(-11*time.Second))
	mine, err := e.api.Store.Shadows(t.Context(), store.RoomKey{Tenant: e.a, Board: "rich", Room: "r"}, id)
	if err != nil || len(mine) != 0 {
		t.Error(mine, err)
	}
}
