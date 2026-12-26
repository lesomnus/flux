package api

import (
	"fmt"
	"net/url"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func relationsPath(board, id, query string) string {
	return roomPath(board, "r") + "/events/" + id + "/relations?" + query
}

// related lists what relates to an event as "type sender-id key", the pages one after another.
func (e *env) related(board, token, id, query string) []string {
	e.Helper()
	out := []string{}
	for cursor, n := "", 0; n == 0 || cursor != ""; n++ {
		page := e.want(200, "GET", relationsPath(board, id, query+"&cursor="+cursor), token, nil)
		for _, v := range page["events"].([]any) {
			ev := v.(obj)
			out = append(out, fmt.Sprint(ev["type"], " ", ev["sender"].(obj)["id"], " ", ev["key"]))
		}
		cursor, _ = page["next"].(string)
	}
	return out
}

func TestRelations(t *testing.T) {
	e := startContent(t, false)
	annID, ann := e.whoami("rich", "ann")
	bobID, bob := e.whoami("rich", "bob")
	m := message("hello")
	id := m["id"].(string)
	e.sendTo(200, "rich", ann, m)
	e.sendTo(200, "rich", ann, related("m.reaction", id, "key", "👍"))
	e.sendTo(200, "rich", bob, related("m.reaction", id, "key", "👍"))
	party := related("m.reaction", id, "key", "🎉")
	e.sendTo(200, "rich", bob, party)
	e.sendTo(200, "rich", ann, related("m.edit", id, "body", "hello there"))
	e.sendTo(200, "rich", ann, related("shop.receipt", id))

	up := " " + annID + " 👍"
	want := func(token, query string, lines ...string) {
		t.Helper()
		if got := e.related("rich", token, id, query); strings.Join(got, "\n") != strings.Join(lines, "\n") {
			t.Errorf("%q: %q", query, got)
		}
	}
	receipt, edit := "shop.receipt "+annID+" <nil>", "m.edit "+annID+" <nil>"
	for _, token := range []string{ann, bob, ""} { // the board is public
		want(token, "", receipt, edit, "m.reaction "+bobID+" 🎉", "m.reaction "+bobID+" 👍", "m.reaction"+up)
		want(token, "limit=2", receipt, edit, "m.reaction "+bobID+" 🎉", "m.reaction "+bobID+" 👍", "m.reaction"+up)
	}
	thumbs := "key=" + url.QueryEscape("👍")
	want(bob, thumbs, "m.reaction "+bobID+" 👍", "m.reaction"+up)
	want(bob, "type=m.reaction&"+thumbs+"&limit=1", "m.reaction "+bobID+" 👍", "m.reaction"+up)
	want(bob, "type=m.edit", edit)
	e.sendTo(200, "rich", bob, related("m.redaction", party["id"]))
	want(bob, "type=m.reaction", "m.reaction "+bobID+" 👍", "m.reaction"+up)

	path := relationsPath("rich", id, "")
	if _, _, h := e.call("GET", path, "", nil); h.Get("Cache-Control") != "public, max-age=2" {
		t.Error(h)
	}
	if _, _, h := e.call("GET", path, ann, nil); h.Get("Cache-Control") != "private, no-store" {
		t.Error(h)
	}
	for _, q := range []string{"limit=0", "cursor=x", "type=m.vote", "type=m.pin", "type=m.redaction", "type=m.edit&key=x"} {
		e.want(400, "GET", path+q, ann, nil)
	}
	e.want(400, "GET", relationsPath("rich", "x", ""), ann, nil)
	e.want(404, "GET", relationsPath("rich", uuid.NewString(), ""), ann, nil)
	e.want(404, "GET", relationsPath("rich", party["id"].(string), ""), ann, nil)
	// It is an event of this room alone.
	e.want(404, "GET", roomPath("rich", "s")+"/events/"+id+"/relations", ann, nil)
	e.want(404, "GET", relationsPath("chat", id, ""), e.anon("chat", "ann"), nil)
	e.want(404, "GET", relationsPath("theirs", id, ""), e.anon("theirs", "ann"), nil)
	e.want(401, "GET", relationsPath("chat", id, ""), "", nil)

	// While it is hidden its edits have no text, as in the log.
	e.exec(`UPDATE events SET held = true WHERE id = $1 OR target = $1 AND type = 'm.edit'`, id)
	for token, body := range map[string]any{bob: nil, "": nil, ann: "hello there"} {
		ev := e.want(200, "GET", path+"type=m.edit", token, nil)["events"].([]any)[0].(obj)
		if ev["held"] != true || ev["body"] != body {
			t.Error(ev)
		}
	}

	e.sendTo(200, "rich", ann, related("m.redaction", id))
	e.want(404, "GET", path, ann, nil)
}

// Who voted is told by the poll, or by nobody.
func TestRelationsOfPolls(t *testing.T) {
	e := startContent(t, false)
	ann := e.anon("rich", "ann")
	bobID, bob := e.whoami("rich", "bob")
	for _, p := range []obj{poll(), poll("results", "closed"), poll("named", true)} {
		id := p["id"].(string)
		e.sendTo(200, "rich", ann, p)
		v := vote(id, 1)
		e.sendTo(200, "rich", bob, v)
		e.sendTo(200, "rich", ann, related("m.poll_close", id))
		for _, token := range []string{ann, bob, ""} {
			for _, target := range []string{id, v["id"].(string)} {
				if out := e.want(200, "GET", relationsPath("rich", target, ""), token, nil); len(out) != 1 || len(list(out, "events")) != 0 || strings.Contains(jsonOf(out), bobID) {
					t.Error(out)
				}
			}
		}
	}
}

// What a shadow banned participant sends is there for them alone.
func TestRelationsOfShadows(t *testing.T) {
	e := startContent(t, false)
	id, sly := e.whoami("rich", "sly")
	bobID, bob := e.whoami("rich", "bob")
	m := message("hello")
	on := m["id"].(string)
	e.sendTo(200, "rich", bob, m)
	e.sendTo(200, "rich", bob, related("m.reaction", on, "key", "a"))
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": id, "kind": "shadow", "board": "rich"})
	e.sendTo(200, "rich", sly, related("m.reaction", on, "key", "b"))
	e.sendTo(200, "rich", bob, related("m.reaction", on, "key", "c"))
	e.sendTo(200, "rich", bob, related("m.reaction", on, "key", "d"))
	own := message("mine")
	e.sendTo(200, "rich", sly, own)
	e.sendTo(200, "rich", sly, related("m.reaction", own["id"], "key", "e"))

	by := func(who, key string) string { return "m.reaction " + who + " " + key }
	for _, q := range []string{"", "limit=1", "limit=2", "limit=3"} {
		if got := e.related("rich", sly, on, q); fmt.Sprint(got) != fmt.Sprint([]string{by(bobID, "d"), by(bobID, "c"), by(id, "b"), by(bobID, "a")}) {
			t.Error(q, got)
		}
		for _, token := range []string{bob, ""} {
			if got := e.related("rich", token, on, q); fmt.Sprint(got) != fmt.Sprint([]string{by(bobID, "d"), by(bobID, "c"), by(bobID, "a")}) {
				t.Error(q, got)
			}
		}
	}
	if got := e.related("rich", sly, own["id"].(string), "key=e"); fmt.Sprint(got) != fmt.Sprint([]string{by(id, "e")}) {
		t.Error(got)
	}
	e.want(404, "GET", relationsPath("rich", own["id"].(string), ""), bob, nil)
}

func TestRelationsInPrivate(t *testing.T) {
	e := startPrivate(t)
	ann, bob := e.user("club", "ann"), e.user("club", "bob")
	e.want(200, "PATCH", adminRoom("club", "r"), e.admin, obj{"access": "members", "history": "since_join"})
	e.admits("club", "r", "ann")
	early := e.post("club", "r", ann, "early")
	e.admits("club", "r", "bob")
	late := e.post("club", "r", ann, "late")
	e.sendTo(200, "club", ann, related("m.reaction", early, "key", "👍"))
	e.sendTo(200, "club", bob, related("m.reaction", late, "key", "👍"))

	if got := e.related("club", ann, early, ""); len(got) != 1 {
		t.Error(got)
	}
	if got := e.related("club", bob, late, ""); len(got) != 1 {
		t.Error(got)
	}
	// To who came later it is as one that never was, whatever came since.
	e.want(404, "GET", relationsPath("club", early, ""), bob, nil)

	// Who may not read the log may not read this, and is told the same.
	path := relationsPath("club", late, "")
	for _, token := range []string{e.user("club", "eve"), ""} {
		status, out, _ := e.call("GET", path, token, nil)
		asLog, log, _ := e.call("GET", roomPath("club", "r")+"/events?view=log", token, nil)
		if status != asLog || status == 200 || codeIn(out) != codeIn(log) {
			t.Error(status, out, asLog, log)
		}
	}
	e.want(200, "GET", path, e.token("club", "eve", "r"), nil) // let in by the site's token
	e.want(403, "GET", path, e.token("club", "eve", "s"), nil)
}
