package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/lesomnus/flux/msg/directory"
)

func TestSessionTellsWhatIsLeft(t *testing.T) {
	e := start(t, 0)
	out := e.want(200, "POST", "/v1/session", "", obj{"board": "chat", "seed": "a"})
	if left := out["expires_in"].(float64); left < 3590 || left > 3600 {
		t.Error(left)
	}
	s := e.dial()
	s.send(obj{"op": "hello", "token": out["token"]})
	if left := s.next("ready")["expires_in"].(float64); left < 3590 || left > 3600 {
		t.Error(left)
	}
}

func TestPageTellsItsHead(t *testing.T) {
	e := start(t, 0)
	a, r := e.anon("chat", "a"), roomPath("chat", "r")
	head := func(query string, want float64) {
		t.Helper()
		if out := e.want(200, "GET", r+"/events"+query, a, nil); out["head_seq"] != want {
			t.Errorf("%q: %v", query, out)
		}
	}
	head("", 0)
	id := e.post("chat", "r", a, "one")
	head("", 1)
	e.want(200, "POST", r+"/events", a, related("m.reaction", id, "key", "+"))
	head("", 2)
	head("?order=top", 2)
	head("?thread="+id, 2) // a page with nothing on it
}

func TestGeneration(t *testing.T) {
	e := startAdmin(t)
	a, r := e.anon("chat", "a"), roomPath("chat", "r")
	s := e.dial()
	s.send(obj{"op": "hello", "token": a})
	s.next("ready")
	// told checks that the four places agree, and returns what they say.
	told := func() any {
		t.Helper()
		of := e.want(200, "GET", r, a, nil)
		log := e.want(200, "GET", r+"/events?view=log", a, nil)
		page := e.want(200, "GET", r+"/events", a, nil)
		s.send(obj{"op": "sub", "board": "chat", "room": "r"})
		sub := s.next("sub")
		for _, o := range []obj{of, log, page, sub} {
			if g, ok := o["generation"]; !ok || g != of["generation"] {
				t.Errorf("%v is not %v", o, of["generation"])
			}
		}
		return of["generation"]
	}
	if g := told(); g != nil {
		t.Error(g)
	}
	e.post("chat", "r", a, "one")
	first := told()
	e.post("chat", "r", a, "two")
	if g := told(); first == nil || g != first {
		t.Error(first, g)
	}
	e.want(200, "PATCH", adminRoom("chat", "r"), e.admin, obj{"closed": false})
	if g := told(); g != first {
		t.Error(first, g)
	}
	e.want(204, "DELETE", adminRoom("chat", "r"), e.admin, nil)
	if g := told(); g != nil {
		t.Error(g)
	}
	e.post("chat", "r", a, "again")
	if g := told(); g == nil || g == first {
		t.Error(first, g)
	}
}

func TestOnlyPublicReadsAreCached(t *testing.T) {
	e := start(t, 0)
	r := roomPath("open", "r")
	for _, path := range []string{r, r + "/events", r + "/events?view=log"} {
		if _, _, h := e.call("GET", path, "", nil); h.Get("Cache-Control") != "public, max-age=2" || !varies(h) {
			t.Error(path, h)
		}
		if _, _, h := e.call("GET", path, e.anon("open", "a"), nil); h.Get("Cache-Control") != "private, no-store" || !varies(h) {
			t.Error(path, h)
		}
		if st, _, h := e.call("GET", path, "junk", nil); st != 401 || h.Get("Cache-Control") != "no-store" {
			t.Error(path, st, h)
		}
	}
}

func varies(h http.Header) bool {
	return strings.Contains(strings.Join(h.Values("Vary"), ","), "Authorization")
}

func TestUnavailable(t *testing.T) {
	e := startAdmin(t)
	a := e.anon("open", "a")
	e.api.Directory = away{}
	for _, path := range []string{roomPath("open", "r"), "/v1/admin/boards/open/rooms"} {
		token := a
		if strings.HasPrefix(path, "/v1/admin") {
			token = e.admin
		}
		st, out, h := e.call("GET", path, token, nil, "Origin", "https://any.example")
		after := out["error"].(obj)["retry_after"].(float64)
		if st != 503 || h.Get("Retry-After") == "" || after < 1 || after > 3 || h.Get("Access-Control-Expose-Headers") != "Retry-After" {
			t.Error(path, st, out, h)
		}
	}
	e.want(200, "GET", "/livez", "", nil)
	e.api.Store.Close()
	e.want(200, "GET", "/livez", "", nil)
	e.want(503, "GET", "/healthz", "", nil)
}

// away is a directory that does not answer.
type away struct{ directory.Directory }

func (away) Board(_ context.Context, _ string) (*directory.Board, error) {
	return nil, errors.Join(directory.ErrUnavailable, errors.New("away"))
}

func TestStandingIsTold(t *testing.T) {
	one := startAdmin(t)
	two := startAdminWith(t, one.run, one.bus)
	e := one
	who, token := e.whoami("chat", "s")
	e.post("chat", "r", token, "x")
	here, there := e.join(token, "chat", "r"), two.join(token, "chat", "lounge")
	bystander := two.join(two.anon("chat", "other"), "chat", "r")
	elsewhere := one.join(one.anon("open", "s"), "open", "r") // the same participant

	refused := func(want string, until any) {
		t.Helper()
		for _, p := range []*adminEnv{one, two} {
			out := p.want(200, "GET", roomPath("chat", "r"), token, nil)
			got, _ := out["refused"].(obj)
			if _, there := out["refused"]; !there || (got == nil) != (want == "") || got != nil && (got["code"] != want || got["until"] != until) {
				t.Errorf("want %q until %v: %v", want, until, out)
			}
		}
	}
	told := func(room any, by ...*socket) {
		t.Helper()
		for _, s := range by {
			if f := s.other(); f["op"] != "standing" || f["board"] == nil || f["room"] != room {
				t.Errorf("want standing of %v: %v", room, f)
			}
		}
	}
	bans := e.of(e.a, "/bans")
	lift := func(b obj) { e.want(204, "DELETE", fmt.Sprintf("%s/%.0f", bans, b["id"]), e.mod, nil) }

	refused("", nil)
	const until = "2099-01-01T00:00:00Z"
	mute := e.want(200, "POST", bans, e.mod, obj{"participant": who, "kind": "mute", "board": "chat", "room": "r", "expires_at": until})
	told("r", here, there)
	refused("muted", until)
	lift(mute)
	told("r", here, there)
	refused("", nil)

	g := e.want(200, "POST", e.of(e.a, "/grants"), e.admin, obj{"participant": who, "role": "writer", "board": "chat"})
	told(nil, here, there)
	e.want(204, "DELETE", e.of(e.a, fmt.Sprintf("/grants/%.0f", g["id"])), e.admin, nil)
	told(nil, here, there)
	lift(e.want(200, "POST", bans, e.mod, obj{"participant": who, "kind": "mute"})) // of the tenant
	told(nil, here, there, elsewhere, here, there, elsewhere)

	// A ban from a room: those in it are closed, and the rest are told.
	e.want(200, "POST", bans, e.mod, obj{"participant": who, "kind": "ban", "board": "chat", "room": "r", "expires_at": until})
	if f := here.next("bye"); f["code"] != "banned" || f["room"] != "r" || f["until"] != until {
		t.Error(f)
	}
	told("r", there)
	refused("banned", until)
	e.want(200, "POST", bans, e.mod, obj{"participant": who, "kind": "ban", "board": "chat"})
	f := there.next("bye")
	if room, ok := f["room"]; !ok || room != nil || f["until"] != nil {
		t.Error(f)
	}
	late := two.dial()
	late.send(obj{"op": "hello", "token": token})
	if f := late.next("bye"); f["code"] != "banned" {
		t.Error(f)
	} else if room, ok := f["room"]; !ok || room != nil {
		t.Error(f)
	}

	// Nobody else hears of any of it.
	bystander.send(obj{"op": "ping"})
	if f := bystander.other(); f["op"] != "pong" {
		t.Error(f)
	}
}

func TestPinsByStaff(t *testing.T) {
	e := startAdmin(t)
	token := e.anon("chat", "s")
	id := e.post("chat", "r", token, "x")
	s := e.join(token, "chat", "r")
	path := adminRoom("chat", "r") + "/events/" + id
	pins := func() int { return len(e.want(200, "GET", roomPath("chat", "r"), token, nil)["pins"].([]any)) }

	e.want(200, "PATCH", adminRoom("chat", "r"), e.mod, obj{"closed": true})
	ev := e.want(200, "POST", path+"/pin", e.mod, nil)["event"].(obj)
	if ev["type"] != "m.pin" || ev["target"] != id || ev["sender"].(obj)["id"] != "staff" || pins() != 1 {
		t.Error(ev)
	}
	if got := s.next("event")["event"].(obj); got["id"] != ev["id"] {
		t.Error(got)
	}
	e.want(409, "POST", path+"/pin", e.mod, nil)
	e.want(404, "POST", path+"/pin", e.stranger, nil)
	e.want(404, "POST", path+"/unpin", e.stranger, nil)
	e.want(400, "POST", adminRoom("chat", "r")+"/events/x/pin", e.mod, nil)
	e.want(200, "POST", path+"/unpin", e.mod, nil)
	e.want(409, "POST", path+"/unpin", e.mod, nil)
	if pins() != 0 {
		t.Error("still pinned")
	}
	if out := e.want(200, "GET", e.of(e.a, "/log"), e.admin, nil); names(out, "log", "action") != "unpin pin set_room" {
		t.Error(out)
	}
}

// other reads the next frame that is not about presence.
func (s *socket) other() obj {
	s.Helper()
	for {
		if f := s.any(); f["op"] != "presence" {
			return f
		}
	}
}

func TestStaffSeePins(t *testing.T) {
	e := startAdmin(t)
	a := e.anon("chat", "a")
	one, two := e.post("chat", "r", a, "one"), e.post("chat", "r", a, "two")
	path := adminRoom("chat", "r")
	if out := e.want(200, "GET", path, e.mod, nil); len(out["pins"].([]any)) != 0 || out["effective"] == nil || out["head_seq"] != 2.0 {
		t.Error(out)
	}
	for _, id := range []string{one, two} {
		e.want(200, "POST", path+"/events/"+id+"/pin", e.mod, nil)
	}
	if out := e.want(200, "GET", path, e.mod, nil); names(out, "pins", "body") != "two one" {
		t.Error(out["pins"])
	}
	if out := e.want(200, "GET", e.of(e.a, "/log"), e.admin, nil); names(out, "log", "by_name") != "moe moe" || names(out, "log", "by") != "staff/moe staff/moe" {
		t.Error(out)
	}
}
