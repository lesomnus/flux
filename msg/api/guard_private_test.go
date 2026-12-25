package api

import (
	"fmt"
	"strings"
	"testing"

	"github.com/lesomnus/flux/msg/webhook"
)

// places are a room for members and a conversation, with the users ann and bob in both.
func (e *filesEnv) places(ann string) []string {
	e.Helper()
	e.closeOff("club", "den", "ann", "bob")
	return []string{"den", e.direct(ann, "user:bob")["room"].(string)}
}

func TestSlowModeInPrivate(t *testing.T) {
	e := startPrivate(t)
	ann, bob, cat := e.user("club", "ann"), e.user("club", "bob"), e.user("club", "cat")
	for _, room := range e.places(ann) {
		s := e.join(bob, "club", room)
		e.want(200, "PATCH", adminRoom("club", room), e.mod, obj{"slow_mode": 600})
		if f := s.next("room"); f["slow_mode"] != 600.0 {
			t.Error(f)
		}
		e.post("club", room, ann, "one")
		if status, er := e.sent("club", room, ann, message("two")); status != 429 || er["reason"] != "slow_mode" {
			t.Error(status, er)
		}
		if out := e.want(200, "GET", roomPath("club", room), ann, nil); out["slow_mode"] != 600.0 || out["slow_wait"].(float64) < 500 {
			t.Error(out)
		}
		e.post("club", room, bob, "his own turn")
		// Somebody else learns nothing of it.
		if status, er := e.sent("club", room, cat, message("x")); status != 403 || er["code"] != "not_member" || er["reason"] != nil {
			t.Error(status, er)
		}
	}
	// The frame of a new title has it as well.
	own := e.want(200, "POST", "/v1/boards/club/rooms", ann, obj{"people": []string{"user:bob"}})["room"].(string)
	e.want(200, "PATCH", adminRoom("club", own), e.mod, obj{"slow_mode": 5})
	s := e.join(bob, "club", own)
	e.want(204, "PATCH", roomPath("club", own), ann, obj{"title": "Plans"})
	if f := s.next("room"); f["slow_mode"] != 5.0 {
		t.Error(f)
	}
}

func TestHookInPrivate(t *testing.T) {
	e := startPrivate(t)
	e.runWebhooks()
	const secret = "0123456789abcdef"
	j := startJudge(t, secret)
	ann, cat := e.user("club", "ann"), e.user("club", "cat")
	rooms := e.places(ann)
	e.guard("club", obj{"hook": obj{"url": j.URL, "secret": secret}})
	for i, room := range append(rooms, "aloud") {
		e.post("club", room, ann, "psst")
		data := j.got[len(j.got)-1]["data"].(obj)
		private, direct := any(nil), any(nil)
		if i < 2 {
			private = true
		}
		if i == 1 {
			direct = true
		}
		if j.asked() != i+1 || data["private"] != private || data["direct"] != direct {
			t.Error(room, data)
		}
	}
	for _, room := range rooms { // what an outsider writes goes nowhere
		if status, er := e.sent("club", room, cat, message("x")); status != 403 || er["code"] != "not_member" {
			t.Error(status, er)
		}
	}
	if j.asked() != 3 {
		t.Error("asked about an outsider")
	}
	// What it holds waits for staff, in a conversation too, as other messages that wait.
	j.says(200, `{"action":"hold"}`, 0)
	for _, room := range rooms {
		if _, ev := e.sent("club", room, ann, message("odd")); ev["held"] != true {
			t.Error(ev)
		}
		if q := e.queue("cause=hook&board=club&room=" + room); len(q) != 1 {
			t.Error(room, q)
		}
	}
}

func TestChallengeInPrivate(t *testing.T) {
	e := startPrivate(t)
	// The only board where visitors without a name have conversations.
	e.guard("shared", obj{"challenge": obj{"kind": "pow", "difficulty": 8}})
	xID, x := e.whoami("shared", "x")
	yID, _ := e.whoami("shared", "y")
	e.want(200, "PATCH", adminRoom("shared", "den"), e.admin, obj{"access": "members"})
	e.want(200, "POST", adminRoom("shared", "den")+"/members", e.admin, obj{"add": []string{xID, yID}})
	dm := e.want(200, "POST", "/v1/admin/boards/shared/direct", e.admin, obj{"people": []string{xID, yID}})["room"].(string)
	z := e.anon("shared", "z")
	for _, room := range []string{"den", dm} {
		if status, er := e.sent("shared", room, x, message("a")); status != 403 || er["reason"] != "challenge" {
			t.Error(status, er)
		}
		if status, er := e.sent("shared", room, z, message("a")); er["code"] != "not_member" {
			t.Error(status, er)
		}
	}
	prove := func(token string) string {
		t.Helper()
		p := e.want(200, "POST", "/v1/session/challenge", token, nil)
		puzzle := p["challenge"].(obj)["puzzle"].(string)
		return e.want(200, "POST", "/v1/session/proof", token, obj{"puzzle": puzzle, "solution": solve(puzzle, 8)})["token"].(string)
	}
	x, z = prove(x), prove(z)
	for _, room := range []string{"den", dm} {
		e.post("shared", room, x, "a")
		if status, er := e.sent("shared", room, z, message("a")); er["code"] != "not_member" { // it proves nothing else
			t.Error(status, er)
		}
	}
	// A proof keeps the rooms that the site let a participant in to.
	e.want(200, "PATCH", adminRoom("shared", "ticket"), e.admin, obj{"access": "members"})
	if s, err := e.api.Sessions.Verify(e.token("shared", "ann", "ticket")); err != nil {
		t.Error(err)
	} else if tok, _, err := e.api.Sessions.Prove(s); err != nil {
		t.Error(err)
	} else {
		e.want(200, "GET", roomPath("shared", "ticket"), tok, nil)
	}
}

func TestShadowInPrivate(t *testing.T) {
	f := startPrivate(t)
	f.runWebhooks()
	e := runNotify(f.adminEnv, nil, true, "club")
	const secret, hidden = "0123456789abcdef", "zzhiddenzz"
	hook := receive(t, secret)
	e.want(200, "POST", e.of(e.a, "/webhooks"), e.admin, obj{"url": hook.URL, "secret": secret, "kinds": []string{webhook.MessageHeld}})
	ann, bob, cat := e.user("club", "ann"), e.user("club", "bob"), e.user("club", "cat")
	rooms := f.places(ann)
	e.subscribe("club", bob)
	for _, room := range rooms {
		e.follow("club", room, bob, true)
	}
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": e.id("ann"), "kind": "shadow"})
	for i, room := range rooms {
		r := roomPath("club", room)
		mine, his := e.join(ann, "club", room), e.join(bob, "club", room)
		file := f.upload("club", room, ann, hidden+".txt", "text/plain", hidden)
		m := carrying(hidden, file)
		m["mention_users"] = []string{"bob"}
		sent := f.send("club", room, ann, m)
		if sent["seq"] != 1.0 || sent["held"] != nil {
			t.Error(sent)
		}
		id := sent["id"].(string)
		if ev := mine.next("event")["event"].(obj); ev["id"] != id {
			t.Error(ev)
		}
		for _, q := range []string{"", "view=log", "view=log&before=9", "order=top", "order=old"} {
			if es := e.events("club", room, ann, q); len(es) != 1 || es[0].(obj)["id"] != id {
				t.Error(q, es)
			}
			if es := e.events("club", room, bob, q); len(es) != 0 {
				t.Error(q, es)
			}
			if status, out, _ := e.call("GET", r+"/events?"+q, cat, nil); status != 403 || codeIn(out) != "not_member" {
				t.Error(q, status, out)
			}
		}
		// Its file is for its sender alone, among members as well.
		got := e.want(200, "GET", r+"/files/"+file, ann, nil)["file"].(obj)
		if status, body, _ := f.get(got["url"].(string)); status != 200 || body != hidden {
			t.Error(status, body)
		}
		e.want(404, "GET", r+"/files/"+file, bob, nil)
		e.want(403, "GET", r+"/files/"+file, cat, nil)
		for _, path := range []string{
			r, r + "/held", r + "/members", "/v1/boards/club/rooms?mine=1", "/v1/boards/club/rooms?mine=1&direct=1", "/v1/boards/club/unread",
			"/v1/boards/club/mentions", "/v1/boards/club/follows", "/v1/boards/club/search?q=" + hidden,
		} {
			if out := fmt.Sprint(e.want(200, "GET", path, bob, nil)); strings.Contains(out, hidden) || strings.Contains(out, id) {
				t.Error(path, out)
			}
		}
		if out := e.want(200, "GET", r, bob, nil); out["head_seq"] != 0.0 {
			t.Error(out)
		}
		// Webhooks have it, and are told what sort of a room it is. Staff see it where they read.
		d := hook.wait(t, i+1)["data"].(obj)
		if d["cause"] != "shadow" || d["private"] != true || d["direct"] != map[bool]any{true: true}[i == 1] {
			t.Error(d)
		}
		held := e.queue("cause=shadow&room=" + room + "&board=club")
		if len(held) != 1-i {
			t.Error(room, held)
		}
		// The first that he hears of is what comes after, with the seq that hers took.
		next := e.post("club", room, bob, "anybody?")
		if ev := his.next("event")["event"].(obj); ev["id"] != next || ev["seq"] != 1.0 {
			t.Error(ev)
		}
		if es := e.events("club", room, ann, ""); len(es) != 2 {
			t.Error(es)
		}
	}
	e.quiet(0)
	if n := e.scalar(`SELECT (SELECT count(*) FROM notices WHERE tenant = $1) + (SELECT count(*) FROM pushes WHERE tenant = $1)`, e.a); n != 0 {
		t.Error(n, "notices")
	}
	// Nor can staff decide on one of a conversation that they do not read.
	var n int64
	e.query(&n, `SELECT h.id FROM held h JOIN rooms r ON r.id = h.room_id WHERE h.tenant = $1 AND r.direct > 0`, e.a)
	out := e.want(200, "POST", e.of(e.a, "/held/reject"), e.admin, obj{"ids": []int64{n}})
	if er, _ := out["results"].([]any)[0].(obj)["error"].(obj); er["code"] != "not_found" {
		t.Error(out)
	}

	// Taken out of the room she has nothing of it any more, not even her own.
	s := e.join(ann, "club", "den")
	e.want(200, "POST", adminRoom("club", "den")+"/members", e.admin, obj{"remove": []string{"user:ann"}})
	s.next("unsub")
	if status, er := e.sent("club", "den", ann, message(hidden)); status != 403 || er["code"] != "not_member" {
		t.Error(status, er)
	}
	e.want(403, "GET", roomPath("club", "den")+"/events", ann, nil)
}

// TestShadowSinceJoin has a member come back who does not read what was before.
func TestShadowSinceJoin(t *testing.T) {
	e := startPrivate(t)
	ann, bob := e.user("club", "ann"), e.user("club", "bob")
	e.closeOff("club", "den", "ann", "bob")
	e.want(200, "PATCH", adminRoom("club", "den"), e.admin, obj{"history": "since_join"})
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": e.id("ann"), "kind": "shadow"})
	e.post("club", "den", ann, "early")
	e.post("club", "den", bob, "one")
	e.post("club", "den", bob, "two")
	e.want(200, "POST", adminRoom("club", "den")+"/members", e.admin, obj{"remove": []string{"user:ann"}})
	e.admits("club", "den", "ann")
	e.post("club", "den", ann, "late")
	for _, q := range []string{"", "order=old", "order=top", "view=log", "view=log&before=9"} {
		if es := e.events("club", "den", ann, q); len(es) != 1 || es[0].(obj)["body"] != "late" {
			t.Error(q, es)
		}
	}
	if es := e.events("club", "den", bob, ""); len(es) != 2 {
		t.Error(es)
	}
}

// TestPurgeInPrivate removes what somebody sent where staff do not read, and tells them no
// more than how much.
func TestPurgeInPrivate(t *testing.T) {
	e := startPrivate(t)
	ann, bob := e.user("club", "ann"), e.user("club", "bob")
	rooms := e.places(ann)
	for _, room := range rooms {
		e.post("club", room, ann, "buy this")
		e.post("club", room, bob, "no thanks")
	}
	s := e.join(bob, "club", rooms[1])
	// One that only she sees goes as well.
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": e.id("ann"), "kind": "shadow"})
	e.post("club", rooms[1], ann, "buy that")

	out := e.want(200, "POST", e.of(e.a, "/participants/user:ann/purge"), e.mod, obj{"reason": "ads"})
	if out["events"] != 2.0 || out["done"] != true || len(out) != 4 {
		t.Error(out)
	}
	if f := s.next("event")["event"].(obj); f["type"] != "m.redaction" {
		t.Error(f)
	}
	for _, room := range rooms {
		for _, token := range []string{ann, bob} {
			if es := fmt.Sprint(e.events("club", room, token, "view=log")); strings.Contains(es, "buy") || !strings.Contains(es, "no thanks") {
				t.Error(room, es)
			}
		}
	}
	for _, v := range list(e.want(200, "GET", e.of(e.a, "/log?limit=200"), e.admin, nil), "log") {
		if v := v.(obj); (v["action"] == "purge" || v["action"] == "read_direct") && strings.Contains(fmt.Sprint(v), rooms[1]) {
			t.Error("the log names the conversation:", v)
		}
	}
	person := fmt.Sprint(e.want(200, "GET", e.of(e.a, "/participants/"+e.id("ann")+"/events"), e.mod, nil))
	if strings.Contains(person, rooms[1]) || !strings.Contains(person, "den") {
		t.Error(person)
	}
}
