package api

import (
	"encoding/base64"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/lesomnus/flux/msg/store"
)

// keeps reports whether the server has a page of the room in memory.
func (e *env) keeps(board, room string) bool {
	p := e.api.pages
	p.mu.Lock()
	defer p.mu.Unlock()
	for k := range p.pages {
		if k.room == (store.RoomKey{Tenant: e.tenantOf(board), Board: board, Room: room}) {
			return true
		}
	}
	return false
}

func (e *env) tenantOf(board string) string {
	e.Helper()
	b, err := e.api.Directory.Board(e.Context(), board)
	if err != nil {
		e.Fatal(err)
	}
	return b.Tenant
}

// apart reads the first page by a cursor that is before all there is, for which nothing is
// kept: it is what the reader gets when nobody shares anything.
func (e *env) apart(board, room, token, order string) obj {
	e.Helper()
	from := map[string]string{"new": "new 0 1099511627776", "old": "old 0 0", "top": "top 2147483647 1099511627776"}[order]
	q := "/events?order=" + order + "&cursor=" + base64.RawURLEncoding.EncodeToString([]byte(from))
	return e.want(200, "GET", roomPath(board, room)+q, token, nil)
}

// Everybody gets what they got when each page was read for its reader, while there is a page
// in memory that was made for somebody else.
func TestSharedPageIsForItsReader(t *testing.T) {
	e := startContent(t, false)
	ann, bob, cat, eve := e.anon("rich", "ann"), e.anon("rich", "bob"), e.anon("rich", "cat"), e.anon("rich", "eve")
	dan := e.anon("rich", "dan")
	slyID, sly := e.whoami("rich", "sly")
	mod := e.user("rich", "mod", "moderator")

	liked := e.post("rich", "r", ann, "liked")
	e.sendTo(200, "rich", bob, related("m.reaction", liked, "key", "👍"))
	voted, open := poll("results", "voted"), poll()
	e.sendTo(200, "rich", ann, voted)
	e.sendTo(200, "rich", ann, open)
	e.sendTo(200, "rich", cat, vote(voted["id"], 1))
	hidden := e.post("rich", "r", dan, "zzhiddenzz")
	e.sendTo(200, "rich", bob, related("m.reaction", hidden, "key", "👎"))
	e.want(200, "POST", roomPath("rich", "r")+"/events/"+hidden+"/report", eve, obj{})
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": slyID, "kind": "shadow"})

	readers := map[string]string{"nobody": "", "ann": ann, "bob": bob, "cat": cat, "dan": dan, "eve": eve, "sly": sly, "mod": mod}
	same := func(when string) map[string]string {
		t.Helper()
		got := map[string]string{}
		for _, order := range []string{"new", "old", "top"} {
			// Whoever comes first must not matter to those after.
			for _, first := range []string{"", bob, cat, dan, sly} {
				e.api.pages.drop(store.RoomKey{Tenant: e.a, Board: "rich", Room: "r"})
				at := roomPath("rich", "r") + "/events?order=" + order
				e.want(200, "GET", at, first, nil)
				if !e.keeps("rich", "r") {
					t.Fatal("no page is kept")
				}
				for who, token := range readers {
					status, out, h := e.call("GET", at, token, nil)
					if is, want := jsonOf(out), jsonOf(e.apart("rich", "r", token, order)); status != 200 || is != want {
						t.Errorf("%s, %s, %s:\n%s\nand not\n%s", when, order, who, is, want)
					}
					if cc := h.Get("Cache-Control"); (cc == "private, no-store") != (token != "") {
						t.Error(who, cc)
					}
					got[who] = jsonOf(out)
				}
			}
		}
		return got
	}
	only := func(got map[string]string, what string, whose ...string) {
		t.Helper()
		for who, page := range got {
			want := false
			for _, w := range whose {
				want = want || w == who
			}
			if strings.Contains(page, what) != want {
				t.Errorf("%s: %s is %v", who, what, !want)
			}
		}
	}

	got := same("before")
	only(got, "my_reactions", "bob")
	only(got, "my_vote", "cat")
	only(got, "zzhiddenzz", "dan")
	if got["eve"] != got["nobody"] || got["ann"] != got["nobody"] || got["sly"] != got["nobody"] || got["mod"] != got["nobody"] {
		t.Error("those with nothing of their own do not get the same")
	}

	// What somebody writes whom nobody hears moves no head.
	e.sendTo(200, "rich", sly, message("zzslyzz"))
	got = same("a shadow")
	only(got, "zzslyzz", "sly")
	e.sendTo(200, "rich", sly, related("m.reaction", liked, "key", "zzkeyzz"))
	got = same("a reaction in the shadow")
	only(got, "zzkeyzz", "sly")

	e.sendTo(200, "rich", eve, vote(open["id"], 0))
	only(same("a vote"), "my_vote", "cat", "eve")
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": e.partOf(bob), "kind": "ban"})
	only(same("a ban"), "my_reactions", "bob", "sly")
}

// The page is that of the moment for whoever has a session, also when another server took
// what was written.
func TestSharedPageIsFresh(t *testing.T) {
	one := start(t, 0)
	two := startWith(t, 0, one.tenant, one.bus)
	a, b := one.anon("open", "a"), one.anon("open", "b")
	at := roomPath("open", "r") + "/events"
	page := func(token string) string { return jsonOf(one.want(200, "GET", at, token, nil)) }
	id := one.post("open", "r", a, "first")
	for i := range 5 {
		page("")
		before := page(b)
		body := fmt.Sprintf("zz%dzz", i)
		two.post("open", "r", a, body)
		if strings.Contains(before, body) || !strings.Contains(page(a), body) || !strings.Contains(page(b), body) {
			t.Error("not there at once:", body)
		}
	}
	page(b)
	two.want(200, "POST", at, b, related("m.reaction", id, "key", "zzkeyzz"))
	if got := page(b); !strings.Contains(got, "my_reactions") {
		t.Error(got)
	}
	if got := page(a); !strings.Contains(got, "zzkeyzz") || strings.Contains(got, "my_reactions") {
		t.Error(got)
	}
	page(b)
	two.want(200, "POST", at, a, related("m.redaction", id))
	if got := page(b); strings.Contains(got, `"first"`) {
		t.Error("redacted, and still there:", got)
	}

	// A room that is written again after it was deleted may have the same head.
	c := one.anon("open", "c") // who has nothing there, and so gets what is kept
	old := one.want(200, "GET", at, c, nil)
	one.exec(`DELETE FROM rooms WHERE tenant = $1`, one.tenant)
	one.exec(`INSERT INTO rooms (tenant, board, key, head_seq) VALUES ($1, 'open', 'r', $2)`, one.tenant, int64(old["head_seq"].(float64)))
	if got := one.want(200, "GET", at, c, nil); len(got["events"].([]any)) != 0 || got["generation"] == old["generation"] {
		t.Error(got)
	}
}

func TestSharedPageAmongWriters(t *testing.T) {
	e := start(t, 0)
	at := roomPath("open", "r") + "/events?limit=200"
	var wg sync.WaitGroup
	for w := range 8 {
		token := e.anon("open", fmt.Sprint(w))
		wg.Go(func() {
			for i := range 20 {
				m := message("x")
				if status, out, _ := e.call("POST", roomPath("open", "r")+"/events", token, m); status != 200 {
					t.Error(out)
					return
				}
				_, out, _ := e.call("GET", at, token, nil)
				if !strings.Contains(jsonOf(out), m["id"].(string)) {
					t.Errorf("writer %d does not find its message %d", w, i)
				}
			}
		})
	}
	wg.Wait()
}

// A page of a room for members is never kept, and one of before it became that is given to
// nobody who may not be there.
func TestSharedPageAndMembers(t *testing.T) {
	e := startPrivate(t)
	ann, cat := e.user("club", "ann"), e.user("club", "cat")
	rooms := append(e.places(ann), "hall")
	for _, room := range rooms {
		at := roomPath("club", room) + "/events"
		e.post("club", room, ann, "psst")
		e.want(200, "GET", at, ann, nil)
		if e.keeps("club", room) != (room == "hall") {
			t.Error(room, "is kept, or is not")
		}
	}
	e.want(200, "GET", roomPath("club", "hall")+"/events", cat, nil)
	e.closeOff("club", "hall", "ann")
	for _, room := range rooms {
		at := roomPath("club", room) + "/events"
		e.want(403, "GET", at, cat, nil)
		e.want(401, "GET", at, "", nil)
		if got := e.want(200, "GET", at, ann, nil); len(got["events"].([]any)) != 1 {
			t.Error(room, got)
		}
	}
	// Who comes later and reads from there does not get what was before.
	e.want(200, "PATCH", adminRoom("club", "den"), e.admin, obj{"history": "since_join"})
	e.admits("club", "den", "cat")
	if got := e.want(200, "GET", roomPath("club", "den")+"/events", cat, nil); len(got["events"].([]any)) != 0 {
		t.Error(got)
	}
}

// What is kept of a board that is not public is for those with a session, who may have no
// participant.
func TestSharedPageNeedsASession(t *testing.T) {
	e := start(t, 0)
	at := roomPath("members", "r") + "/events"
	e.post("members", "r", e.user("members", "ann"), "x")
	reader := e.anon("members", "s")
	for range 2 {
		if got := e.want(200, "GET", at, reader, nil); len(got["events"].([]any)) != 1 {
			t.Error(got)
		}
		if !e.keeps("members", "r") {
			t.Error("not kept")
		}
		e.want(401, "GET", at, "", nil)
		e.want(403, "GET", at, e.anon("open", "s"), nil)
	}
}
