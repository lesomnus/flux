package api

import (
	"os"
	"slices"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

// shows has boards show the site's own ids of its users. It edits the file of the directory
// and has it read again, as a deployment does: what the server holds of a board is shared
// with what it still does for requests that were answered, so it is replaced and never changed.
func (e *env) shows(on bool, boards ...string) {
	e.Helper()
	raw, err := os.ReadFile(e.dir)
	if err != nil {
		e.Fatal(err)
	}
	var doc obj
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		e.Fatal(err)
	}
	found := 0
	for _, b := range list(doc, "boards") {
		if b := b.(obj); slices.Contains(boards, b["id"].(string)) {
			b["user_ids"] = on
			found++
		}
	}
	if found != len(boards) {
		e.Fatalf("%d of the boards %v are in the directory", found, boards)
	}
	if raw, err = yaml.Marshal(doc); err != nil {
		e.Fatal(err)
	}
	if err := os.WriteFile(e.dir, raw, 0o600); err != nil {
		e.Fatal(err)
	}
	if _, err := e.api.Directory.(*directory.File).Reload(); err != nil {
		e.Fatal(err)
	}
}

func userOf(ev any) any { return ev.(obj)["sender"].(obj)["user"] }

func TestUserIDs(t *testing.T) {
	one := startAdmin(t)
	two := startAdminWith(t, one.run, one.bus)
	e := one
	const board = "open"
	r := roomPath(board, "r")
	ann, bob := e.user(board, "u-ann"), e.anon(board, "bob")

	// Not unless the board says so, in nothing that is answered.
	first := e.post(board, "r", ann, "before it was on")
	for _, path := range []string{r, r + "/events", r + "/events?view=log"} {
		if out := jsonOf(e.want(200, "GET", path, ann, nil)); strings.Contains(out, `"user":`) {
			t.Error(path, out)
		}
	}

	e.shows(true, board, "found", "found2", "chat")
	two.shows(true, board, "found", "found2", "chat")
	e.api.pages.drop(store.RoomKey{Tenant: e.a, Board: board, Room: "r"})
	watching := two.join(bob, board, "r")
	out := e.want(200, "POST", r+"/events", ann, message("after"))
	if userOf(out["event"]) != "u-ann" {
		t.Error("the answer", out)
	}
	if ev := watching.next("event"); userOf(ev["event"]) != "u-ann" {
		t.Error("the socket", ev)
	}
	if ev := e.want(200, "POST", r+"/events", bob, message("nobody the site knows"))["event"]; userOf(ev) != nil {
		t.Error("an anonymous sender", ev)
	}
	e.want(200, "POST", adminRoom(board, "r")+"/events/"+first+"/pin", e.mod, nil)
	e.want(200, "POST", adminRoom(board, "r")+"/messages", e.admin, message("by the site"))

	// The old ones and the new ones, of either server, whoever asks, and whatever is kept.
	for _, s := range []*adminEnv{one, two} {
		for name, token := range map[string]string{"nobody": "", "ann": ann, "bob": bob} {
			for _, q := range []string{"", "?order=old", "?order=top", "?limit=7", "?view=log"} {
				for range 2 {
					for _, ev := range list(s.want(200, "GET", r+"/events"+q, token, nil), "events") {
						want := any(nil)
						if ev.(obj)["sender"].(obj)["kind"] == "user" {
							want = "u-ann"
						}
						if userOf(ev) != want {
							t.Errorf("%s%s: %v", name, q, ev)
						}
					}
				}
			}
			if pins := list(s.want(200, "GET", r, token, nil), "pins"); len(pins) != 1 || userOf(pins[0]) != "u-ann" {
				t.Error("pins", pins)
			}
		}
	}

	// One is told of oneself what others read.
	tok := e.want(200, "POST", "/v1/session", "", obj{"board": board, "seed": "x"})
	if p := tok["participant"].(obj); p["user"] != nil {
		t.Error("the subject of somebody anonymous is not for telling", p)
	}
	s := e.dial()
	s.send(obj{"op": "hello", "token": ann})
	if p := s.next("ready")["participant"].(obj); p["user"] != "u-ann" {
		t.Error(p)
	}

	// Off again, for all there is.
	e.shows(false, board)
	e.api.pages.drop(store.RoomKey{Tenant: e.a, Board: board, Room: "r"})
	if out := jsonOf(e.want(200, "GET", r+"/events", bob, nil)); strings.Contains(out, `"user":`) {
		t.Error(out)
	}
}

func TestUserIDsElsewhere(t *testing.T) {
	e := startAdmin(t)
	e.runWebhooks()
	hook := receive(t, "0123456789abcdef")
	e.want(200, "POST", e.of(e.a, "/webhooks"), e.admin,
		obj{"url": hook.URL, "secret": "0123456789abcdef", "kinds": []string{"message.created"}})
	e.shows(true, "chat", "found", "found2")
	ann, bob := e.user("found", "u-ann"), e.user("found", "u-bob")

	m := message("회의실 의자")
	m["mention_users"] = []string{"u-bob"}
	e.want(200, "POST", roomPath("found", "r")+"/events", ann, m)
	if got := list(e.want(200, "GET", "/v1/boards/found/mentions", bob, nil), "mentions"); len(got) != 1 || userOf(got[0].(obj)["event"]) != "u-ann" {
		t.Error("mentions", got)
	}
	if got := list(e.search("/v1/boards/found/search", "", "의자"), "results"); len(got) != 1 || userOf(got[0].(obj)["event"]) != "u-ann" {
		t.Error("search", got)
	}
	if got := hook.wait(t, 1)["data"].(obj)["event"]; userOf(got) != "u-ann" {
		t.Error("a webhook", got)
	}
	if got := list(e.want(200, "GET", e.of(e.a, "/participants/user:u-ann/events"), e.mod, nil), "events"); len(got) != 1 || userOf(got[0].(obj)["event"]) != "u-ann" {
		t.Error("staff", got)
	}

	// What waits.
	writer := e.user("found2", "u-ann")
	ev := e.want(200, "POST", roomPath("found2", "r")+"/events", writer, message("waits"))["event"]
	mine, queue := e.heldBy("found2", "r", writer), e.queue("board=found2")
	if len(mine) != 1 || len(queue) != 1 || userOf(ev) != "u-ann" || userOf(mine[0]) != "u-ann" || userOf(queue[0].(obj)["event"]) != "u-ann" {
		t.Error(ev, mine, queue)
	}
	done := e.want(200, "POST", e.of(e.a, "/held/approve"), e.mod, obj{"ids": []any{queue[0].(obj)["id"]}})
	if got := list(done, "results"); userOf(got[0].(obj)["event"]) != "u-ann" {
		t.Error(got)
	}

	// Who came with an import is known, though they were never here.
	e.importTo(200, "chat", "old", ndjson(
		old(1, "m.message", obj{"kind": "user", "user": "u-old", "name": "Old"}, "body", "x"),
		old(2, "m.message", obj{"kind": "anon", "id": "disqus:grace", "name": "Grace"}, "body", "y")))
	if got := e.events("chat", "old", e.anon("chat", "reader"), "order=old"); userOf(got[0]) != "u-old" || userOf(got[1]) != nil {
		t.Error("imported", got)
	}

	// Whoever is erased is nobody.
	e.want(200, "POST", e.of(e.a, "/participants/user:u-ann/erase"), e.admin, nil)
	if got := jsonOf(e.want(200, "GET", roomPath("found", "r")+"/events", bob, nil)); strings.Contains(got, "u-ann") || !strings.Contains(got, `"erased"`) {
		t.Error("erased", got)
	}
}

func TestUserIDsOfMembers(t *testing.T) {
	e := startPrivate(t)
	ann := e.user("club", "u-ann")
	e.user("club", "u-bob")
	e.post("club", "r", e.user("club", "u-bob"), "x") // so that he is known
	dm := e.direct(ann, "user:u-bob")
	room := dm["room"].(string)
	if strings.Contains(jsonOf(dm), `"user":`) {
		t.Error("shown without being asked to", dm)
	}
	e.shows(true, "club")
	bob := session.ParticipantID(e.a, session.KindUser, "u-bob")
	shown := func(what string, people []any) {
		t.Helper()
		n := 0
		for _, p := range people {
			if p := p.(obj); p["id"] == bob && p["user"] == "u-bob" {
				n++
			}
		}
		if n != 1 {
			t.Error(what, people)
		}
	}
	shown("the conversation", list(e.direct(ann, "user:u-bob"), "people"))
	shown("members", list(e.want(200, "GET", roomPath("club", room)+"/members", ann, nil), "members"))
	shown("the room", list(e.want(200, "GET", roomPath("club", room), ann, nil)["direct"].(obj), "people"))
	rooms := list(e.want(200, "GET", "/v1/boards/club/rooms?mine=1&direct=1", ann, nil), "rooms")
	shown("the list", list(rooms[0].(obj)["direct"].(obj), "people"))
}

// Nobody learns from a secret poll who voted, and from a named one everybody does.
func TestUserIDsOfVoters(t *testing.T) {
	e := startContent(t, false)
	e.shows(true, "rich")
	ann, bob := e.user("rich", "u-ann"), e.user("rich", "u-bob")
	secret, named := poll(), poll("named", true)
	e.sendTo(200, "rich", ann, secret)
	e.sendTo(200, "rich", ann, named)
	if mine := e.sendTo(200, "rich", bob, vote(secret["id"], 0))["event"]; userOf(mine) != "u-bob" {
		t.Error(mine)
	}
	if out := jsonOf(e.want(200, "GET", roomPath("rich", "r")+"/events?view=log", ann, nil)); strings.Contains(out, "u-bob") {
		t.Error("a secret vote", out)
	}
	e.sendTo(200, "rich", bob, vote(named["id"], 0))
	votes := list(e.want(200, "GET", roomPath("rich", "r")+"/events/"+named["id"].(string)+"/votes", ann, nil), "votes")
	if len(votes) != 1 || votes[0].(obj)["participant"].(obj)["user"] != "u-bob" {
		t.Error(votes)
	}
}
