package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/bus"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/files"
	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/tools/importer"
)

// startPrivate serves boards that have rooms for members.
func startPrivate(t *testing.T) *filesEnv {
	t.Helper()
	return startPrivateWith(t, uuid.NewString(), &flakyBus{Bus: bus.NewLocal()})
}

func startPrivateWith(t *testing.T, run string, b *flakyBus) *filesEnv {
	t.Helper()
	e := &filesEnv{adminEnv: startAdminWith(t, run, b)}
	path := filepath.Join(t.TempDir(), "directory.yaml")
	doc := fmt.Sprintf(`
operators: [{name: op, token: %[4]s}]
tenants:
  - id: %[1]s
    secret: 0123456789abcdef
    keys: [{kid: k1, alg: HS256, secret: "%[5]s"}]
    staff: [{name: ann, role: admin, token: %[2]s}, {name: moe, role: moderator, token: %[3]s}]
boards:
  - id: club
    tenant: %[1]s
    public_read: true
    anonymity: tenant
    features: {search: true, files: true, room_list: true, typing: true, presence: true}
    files: {upload: anyone}
    limits: {participant: "off"}
    member_rooms: {create: users, max: 2}
    direct: {from: users, max_people: 4}
  - {id: vault, tenant: %[1]s, public_read: true, access: members, features: {room_list: true}}
  - {id: shared, tenant: %[1]s, anonymity: tenant, member_rooms: {create: anyone}, direct: {from: shared, anonymous: true}}
  - {id: desk, tenant: %[1]s, features: {search: true}, direct: {from: staff, staff: all}}
  - {id: plain, tenant: %[1]s, preset: chat}
`, e.a, e.admin, e.mod, e.operator, userSecret)
	if err := os.WriteFile(path, []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}
	dir, err := directory.OpenFile(path)
	if err != nil {
		t.Fatal(err)
	}
	e.dir = path
	e.api.Directory, e.api.hub.boards = dir, dir
	backend, err := files.NewDir(t.TempDir())
	if err == nil {
		err = backend.Check(t.Context())
	}
	if err != nil {
		t.Fatal(err)
	}
	e.api.Files, err = files.New(files.Config{Backend: backend, URL: e.url, Secrets: [][]byte{[]byte("secret")}})
	if err != nil {
		t.Fatal(err)
	}
	return e
}

func (e *filesEnv) admits(board, room string, users ...string) {
	e.Helper()
	add := []string{}
	for _, u := range users {
		add = append(add, "user:"+u)
	}
	e.want(200, "POST", adminRoom(board, room)+"/members", e.admin, obj{"add": add})
}

// closeOff makes a member-only room of the board with these users in it.
func (e *filesEnv) closeOff(board, room string, users ...string) {
	e.Helper()
	e.want(200, "PATCH", adminRoom(board, room), e.admin, obj{"access": "members"})
	if len(users) > 0 {
		e.admits(board, room, users...)
	}
}

// token opens a session with a rooms claim.
func (e *env) token(board, sub string, rooms ...string) string {
	e.Helper()
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub": sub, "name": sub, "rooms": rooms, "exp": time.Now().Add(time.Minute).Unix(),
	})
	tok.Header["kid"] = "k1"
	s, err := tok.SignedString([]byte(userSecret))
	if err != nil {
		e.Fatal(err)
	}
	return e.want(200, "POST", "/v1/session", "", obj{"board": board, "user_token": s})["token"].(string)
}

func codeIn(out obj) any {
	er, _ := out["error"].(obj)
	return er["code"]
}

// TestOutsiders has one case for each way to read. The secret is in a room that one
// user is in, and nobody else is to find it, nor the name of the room, by any of them.
func TestOutsiders(t *testing.T) {
	e := startPrivate(t)
	const board, room, secret = "club", "hidden-room", "whisper"
	ann, bob := e.user(board, "ann"), e.user(board, "bob")
	e.closeOff(board, room, "ann")
	file := e.upload(board, room, ann, "plans.txt", "text/plain", secret)
	m := carrying(secret, file)
	m["mention_users"] = []string{"bob"}
	sent := e.send(board, room, ann, m)
	id := sent["id"].(string)
	e.want(200, "POST", roomPath(board, room)+"/events", ann, related("m.reaction", id, "key", "+"))
	e.want(200, "POST", adminRoom(board, room)+"/events/"+id+"/pin", e.admin, nil)
	// He was here before the room was closed off, so there is a marker of his.
	e.exec(`INSERT INTO read_markers (room_id, participant_id, seq) SELECT id, $2, 0 FROM rooms WHERE tenant = $1 AND key = 'hidden-room'`, e.a, e.id("bob"))
	bobs := e.token(board, "bob", "another-room")

	r := roomPath(board, room)
	b := "/v1/boards/" + board
	mod := e.user(board, "moe", "moderator") // a role is not membership
	for name, token := range map[string]string{"nobody": "", "a stranger": bob, "with another room": bobs, "a moderator": mod, "anonymous": e.anon(board, "x")} {
		refused, code := 403, any("not_member")
		if token == "" {
			refused, code = 401, "unauthenticated"
		}
		for _, path := range []string{
			r, r + "/events", r + "/events?order=old&limit=10", r + "/events?order=top", r + "/events?thread=" + id,
			r + "/events?view=log", r + "/events?view=log&before=100", r + "/held", r + "/files/" + file, r + "/members",
		} {
			st, out, h := e.call("GET", path, token, nil)
			if st != refused || codeIn(out) != code || h.Get("Cache-Control") != "no-store" {
				t.Errorf("%s: GET %s: %d %v %v", name, path, st, out, h)
			}
		}
		for path, body := range map[string]any{
			"POST " + r + "/events": message("x"), "PUT " + r + "/read": obj{"seq": 1},
			"POST " + r + "/events/" + id + "/report": obj{}, "POST " + r + "/files": obj{"name": "a", "size": 1, "type": "text/plain"},
			"POST " + r + "/members": obj{"people": []string{"user:bob"}}, "DELETE " + r + "/members/user:ann": nil, "PATCH " + r: obj{"title": "x"},
		} {
			method, path, _ := strings.Cut(path, " ")
			if st, out, _ := e.call(method, path, token, body); st != refused || codeIn(out) != code {
				t.Errorf("%s: %s: %d %v", name, method+" "+path, st, out)
			}
		}
		lists := []string{
			b + "/rooms?mine=0", b + "/rooms?order=name", b + "/search?q=" + secret, b + "/search?q=plans",
			b + "/search?q=" + secret + "&room=" + room, r + "/search?q=" + secret,
		}
		if token != "" {
			lists = append(lists, b+"/rooms?mine=1", b+"/unread", b+"/mentions")
		}
		for _, path := range lists {
			// Room names are in the lists, so that one would do.
			if out := fmt.Sprint(e.want(200, "GET", path, token, nil)); strings.Contains(out, secret) || strings.Contains(out, room) {
				t.Errorf("%s: GET %s: %s", name, path, out)
			}
		}
		count := e.want(200, "GET", b+"/counts?room="+room, token, nil)["rooms"].([]any)[0].(obj)
		if count["messages"] != 0.0 || count["head_seq"] != 0.0 || count["last_activity"] != nil {
			t.Errorf("%s: counts: %v", name, count)
		}
	}

	// A link without a signature is as good as none, on a board that anybody reads.
	link := urlOf(sent)
	if bare, _, signed := strings.Cut(link, "?"); !signed {
		t.Error("the link is not signed:", link)
	} else if st, _, _ := e.get(bare); st != 403 {
		t.Error("the bare link:", st)
	}
	if st, body, h := e.get(link); st != 200 || body != secret || strings.Contains(h.Get("Cache-Control"), "public") {
		t.Error(st, body, h)
	}

	// The one who is in it finds all of it.
	for _, path := range []string{
		r + "/events", r + "/events?view=log", b + "/rooms", b + "/rooms?mine=1", b + "/search?q=" + secret,
		r + "/search?q=" + secret, r + "/files/" + file,
	} {
		if out := fmt.Sprint(e.want(200, "GET", path, ann, nil)); !strings.Contains(out, room) && !strings.Contains(out, secret) && !strings.Contains(out, "plans") {
			t.Errorf("GET %s: %s", path, out)
		}
	}
	got := e.want(200, "GET", r, ann, nil)
	if got["access"] != "members" || got["role"] != "member" || got["direct"] != nil || len(got["pins"].([]any)) != 1 {
		t.Error(got)
	}
	if c := e.want(200, "GET", b+"/counts?room="+room, ann, nil)["rooms"].([]any)[0].(obj); c["messages"] != 1.0 {
		t.Error(c)
	}

	// Once he is in, he finds that he was mentioned.
	e.admits(board, room, "bob")
	if ms := list(e.want(200, "GET", b+"/mentions", bob, nil), "mentions"); len(ms) != 1 {
		t.Error(ms)
	}
}

func TestOutsidersOnSockets(t *testing.T) {
	e := startPrivate(t)
	ann, bob := e.user("club", "ann"), e.user("club", "bob")
	e.closeOff("club", "r", "ann")
	in := e.join(ann, "club", "r")
	out := e.join(bob, "club", "elsewhere")
	for _, f := range []obj{
		{"op": "sub"}, {"op": "send", "event": message("x")}, {"op": "typing", "on": true}, {"op": "read", "seq": 1},
	} {
		f["ref"], f["board"], f["room"] = f["op"], "club", "r"
		out.send(f)
		if got := out.next("err"); got["code"] != "not_member" || got["ref"] != f["op"] {
			t.Error(got)
		}
	}
	m := message("psst")
	m["mention_users"] = []string{"bob"}
	e.want(200, "POST", roomPath("club", "r")+"/events", ann, m)
	if ev := in.next("event"); ev["event"].(obj)["body"] != "psst" {
		t.Error(ev)
	}
	e.post("club", "elsewhere", ann, "aloud")
	for {
		f := out.any()
		if f["room"] == "r" {
			t.Fatal("heard", f)
		}
		if f["op"] == "event" {
			break
		}
	}
}

// TestRemoved is about those who were in a room, on both servers of a deployment.
func TestRemoved(t *testing.T) {
	run, b := uuid.NewString(), &flakyBus{Bus: bus.NewLocal()}
	e, other := startPrivateWith(t, run, b), startPrivateWith(t, run, b)
	ann, bob := e.user("club", "ann"), e.user("club", "bob")
	e.closeOff("club", "r", "ann", "bob")
	e.post("club", "r", ann, "1")
	// Sessions are good on either.
	s := other.join(bob, "club", "r")
	other.want(200, "GET", roomPath("club", "r")+"/events", bob, nil)

	out := e.want(200, "POST", adminRoom("club", "r")+"/members", e.admin, obj{"remove": []string{"user:bob", "user:nobody"}})
	if got := out["removed"].([]any); len(got) != 1 || got[0] != e.id("bob") {
		t.Error(out)
	}
	seen := map[any]obj{}
	for len(seen) < 2 {
		if f := s.any(); f["op"] == "unsub" || f["op"] == "membership" {
			seen[f["op"]] = f
		}
	}
	if seen["unsub"]["code"] != "not_member" || seen["unsub"]["room"] != "r" || seen["membership"]["role"] != nil {
		t.Error(seen)
	}
	e.post("club", "r", ann, "2")
	if st, got, _ := other.call("GET", roomPath("club", "r")+"/events", bob, nil); st != 403 {
		t.Error(st, got)
	}
	s.send(obj{"op": "sub", "ref": "again", "board": "club", "room": "r"})
	if f := s.any(); f["op"] != "err" || f["code"] != "not_member" {
		t.Error(f)
	}

	// Back in, the same socket subscribes again.
	e.admits("club", "r", "bob")
	if f := s.next("membership"); f["role"] != "member" || f["room"] != "r" {
		t.Error(f)
	}
	s.send(obj{"op": "sub", "ref": "back", "board": "club", "room": "r"})
	if f := s.next("sub"); f["head_seq"] != 2.0 {
		t.Error(f)
	}
	e.post("club", "r", ann, "3")
	if f := s.next("event"); f["event"].(obj)["body"] != "3" {
		t.Error(f)
	}
}

// TestClosedOff is about a room that everybody read before.
func TestClosedOff(t *testing.T) {
	e := startPrivate(t)
	ann, bob := e.user("club", "ann"), e.user("club", "bob")
	e.post("club", "r", ann, "1")
	r := roomPath("club", "r")
	e.want(200, "GET", r+"/events", "", nil) // and it is in memory now
	s, let := e.join(bob, "club", "r"), e.join(e.token("club", "cat", "r"), "club", "r")
	e.closeOff("club", "r", "ann")
	if f := s.next("unsub"); f["code"] != "not_member" {
		t.Error(f)
	}
	e.want(401, "GET", r+"/events", "", nil)
	e.want(403, "GET", r+"/events", bob, nil)
	e.post("club", "r", ann, "2")
	if f := let.next("event"); f["event"].(obj)["body"] != "2" {
		t.Error(f)
	}
	e.want(200, "PATCH", adminRoom("club", "r"), e.admin, obj{"access": nil})
	e.want(200, "GET", r+"/events", "", nil)
	e.want(403, "PATCH", adminRoom("club", "r"), e.mod, obj{"access": "members"})
	e.want(400, "PATCH", adminRoom("club", "r"), e.admin, obj{"access": "secret"})
}

// TestRecheck is of a server that was not told: the next look ends the subscription.
func TestRecheck(t *testing.T) {
	e := startPrivate(t)
	e.closeOff("club", "r", "bob")
	s := e.join(e.user("club", "bob"), "club", "r")
	e.exec(`DELETE FROM room_members WHERE tenant = $1`, e.a)
	k := store.RoomKey{Tenant: e.a, Board: "club", Room: "r"}
	e.api.hub.mu.Lock()
	r := e.api.hub.rooms[subject(k)]
	e.api.hub.mu.Unlock()
	e.api.hub.recheck(r, nil)
	s.next("unsub")
}

func TestRoomsClaim(t *testing.T) {
	e := startPrivate(t)
	ann := e.user("club", "ann")
	e.closeOff("club", "r", "ann")
	e.closeOff("club", "q")
	e.post("club", "r", ann, "whisper")
	bob := e.token("club", "bob", "r")
	if es := e.events("club", "r", bob, ""); len(es) != 1 {
		t.Error(es)
	}
	e.want(403, "GET", roomPath("club", "q"), bob, nil)
	if got := roomNames(e.want(200, "GET", "/v1/boards/club/rooms", bob, nil)["rooms"]); got != "r" {
		t.Error(got)
	}
	if out := bodies(e.search("/v1/boards/club/search", bob, "whisper")); out != "whisper" {
		t.Error(out)
	}
	e.post("club", "r", bob, "me too")
	if n := e.scalar(`SELECT count(*) FROM room_members WHERE tenant = $1`, e.a); n != 1 {
		t.Error("there is a row for the claim:", n)
	}

	// A socket that is renewed without the room loses it.
	s := e.join(bob, "club", "r")
	s.send(obj{"op": "hello", "token": e.token("club", "bob")})
	if f := s.next("unsub"); f["room"] != "r" {
		t.Error(f)
	}

	many := make([]string, 51)
	for i := range many {
		many[i] = fmt.Sprint("room-", i)
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{"sub": "x", "rooms": many, "exp": time.Now().Add(time.Minute).Unix()})
	tok.Header["kid"] = "k1"
	signed, _ := tok.SignedString([]byte(userSecret))
	e.want(400, "POST", "/v1/session", "", obj{"board": "club", "user_token": signed})

	// Names of flux's own do not come to be by a claim, or the room would be open.
	e.want(403, "POST", roomPath("club", "~mine")+"/events", e.token("club", "bob", "~mine"), message("x"))
}

func TestSinceJoin(t *testing.T) {
	e := startPrivate(t)
	ann, bob := e.user("club", "ann"), e.user("club", "bob")
	r := roomPath("club", "r")
	e.want(200, "PATCH", adminRoom("club", "r"), e.admin, obj{"access": "members", "history": "since_join"})
	e.admits("club", "r", "ann")
	file := e.upload("club", "r", ann, "old.txt", "text/plain", "old")
	m := carrying("early words", file)
	m["mention_users"] = []string{"bob"}
	old := e.send("club", "r", ann, m)
	e.want(200, "POST", adminRoom("club", "r")+"/events/"+old["id"].(string)+"/pin", e.admin, nil)
	e.admits("club", "r", "bob")
	if n := e.want(200, "GET", "/v1/boards/club/rooms?mine=1", bob, nil)["rooms"].([]any)[0].(obj)["unread"]; n != 0.0 {
		t.Error("unread at first:", n)
	}
	e.post("club", "r", ann, "later words")

	if es := e.events("club", "r", bob, ""); len(es) != 1 || es[0].(obj)["body"] != "later words" {
		t.Error(es)
	}
	for _, q := range []string{"view=log", "view=log&after=1", "view=log&before=100"} {
		if es := e.events("club", "r", bob, q); len(es) != 1 || es[0].(obj)["seq"] != 3.0 {
			t.Error(q, es)
		}
	}
	if es := e.events("club", "r", bob, "view=log&before=3"); len(es) != 0 {
		t.Error(es)
	}
	got := e.want(200, "GET", r, bob, nil)
	if got["floor_seq"] != 3.0 || len(got["pins"].([]any)) != 0 || got["history"] != "since_join" {
		t.Error(got)
	}
	e.want(404, "GET", r+"/files/"+file, bob, nil)
	if out := bodies(e.search("/v1/boards/club/search", bob, "words")); out != "later words" {
		t.Error(out)
	}
	if ms := list(e.want(200, "GET", "/v1/boards/club/mentions", bob, nil), "mentions"); len(ms) != 0 {
		t.Error(ms)
	}
	if n := e.want(200, "GET", "/v1/boards/club/unread", bob, nil)["rooms"].([]any)[0].(obj)["unread"]; n != 1.0 {
		t.Error("unread:", n)
	}
	s := e.dial()
	s.send(obj{"op": "hello", "token": bob})
	s.send(obj{"op": "sub", "board": "club", "room": "r"})
	if f := s.next("sub"); f["floor_seq"] != 3.0 {
		t.Error(f)
	}
}

func TestVault(t *testing.T) {
	e := startPrivate(t)
	ann, bob := e.user("vault", "ann"), e.user("vault", "bob")
	e.want(401, "GET", roomPath("vault", "r"), "", nil)
	e.want(403, "GET", roomPath("vault", "r"), ann, nil) // nor can anybody begin one
	e.want(403, "POST", roomPath("vault", "r")+"/events", ann, message("x"))
	e.want(404, "POST", adminRoom("vault", "r")+"/members", e.admin, obj{"add": []string{"user:ann"}})
	e.want(200, "PATCH", adminRoom("vault", "r"), e.admin, obj{"title": "R"})
	e.admits("vault", "r", "ann")
	e.post("vault", "r", ann, "x")
	e.post("vault", "s", e.token("vault", "ann", "s"), "x") // but a site's token can
	if got := roomNames(e.want(200, "GET", "/v1/boards/vault/rooms", bob, nil)["rooms"]); got != "" {
		t.Error(got)
	}
	e.want(200, "PATCH", adminRoom("vault", "r"), e.admin, obj{"access": "open"})
	e.want(200, "GET", roomPath("vault", "r"), "", nil)
	if got := roomNames(e.want(200, "GET", "/v1/boards/vault/rooms", "", nil)["rooms"]); got != "r" {
		t.Error(got)
	}
}

func TestOwnedRooms(t *testing.T) {
	e := startPrivate(t)
	ann, bob, cat := e.user("club", "ann"), e.user("club", "bob"), e.user("club", "cat")
	e.want(403, "POST", "/v1/boards/club/rooms", e.anon("club", "s"), obj{})
	e.want(403, "POST", "/v1/boards/plain/rooms", e.user("plain", "ann"), obj{})
	e.want(404, "POST", "/v1/boards/club/rooms", ann, obj{"people": []string{e.id("ghost")}})

	bs := e.join(bob, "club", "elsewhere")
	name := e.want(200, "POST", "/v1/boards/club/rooms", ann, obj{"title": "Plans", "people": []string{"user:bob"}})["room"].(string)
	if f := bs.next("membership"); f["room"] != name || f["role"] != "member" {
		t.Error(f)
	}
	r := roomPath("club", name)
	if got := e.want(200, "GET", r, ann, nil); got["title"] != "Plans" || got["role"] != "owner" {
		t.Error(got)
	}
	e.want(403, "GET", r, cat, nil)
	// One that there is not looks the same.
	e.want(403, "GET", roomPath("club", "~nothing"), cat, nil)

	e.want(403, "POST", r+"/members", bob, obj{"people": []string{"user:cat"}})
	e.want(403, "DELETE", r+"/members/user:ann", bob, nil)
	e.want(403, "PATCH", r, bob, obj{"title": "Mine"})
	e.want(200, "POST", r+"/members", ann, obj{"people": []string{"user:cat"}, "role": "owner"})
	e.want(204, "PATCH", r, cat, obj{"title": "Ours"})
	out := e.want(200, "GET", r+"/members", bob, nil)
	if got := names(out, "members", "role"); strings.Count(got, "owner") != 2 || len(strings.Fields(got)) != 3 {
		t.Error(out)
	}
	e.want(200, "DELETE", r+"/members/user:bob", cat, nil)
	e.want(403, "GET", r, bob, nil)
	e.want(200, "DELETE", r+"/members/me", cat, nil)
	e.want(403, "GET", r, cat, nil)

	// Who is blocked is not dragged in.
	e.want(204, "PUT", "/v1/boards/club/blocks/user:ann", cat, nil)
	e.want(403, "POST", r+"/members", ann, obj{"people": []string{"user:cat"}})

	e.want(200, "POST", "/v1/boards/club/rooms", ann, obj{})
	e.want(413, "POST", "/v1/boards/club/rooms", ann, obj{})

	// Deleted, it does not come back as an open one.
	e.want(204, "DELETE", adminRoom("club", name), e.admin, nil)
	e.want(403, "POST", r+"/events", ann, message("x"))
}

func (e *env) direct(token string, people ...string) obj {
	e.Helper()
	return e.want(200, "POST", "/v1/boards/club/direct", token, obj{"people": people})
}

func TestDirect(t *testing.T) {
	e := startPrivate(t)
	ann, bob, cat := e.user("club", "ann"), e.user("club", "bob"), e.user("club", "cat")
	bs := e.join(bob, "club", "elsewhere")
	first := e.direct(ann, "user:bob")
	dm := first["room"].(string)
	if first["created"] != true || len(first["people"].([]any)) != 2 {
		t.Error(first)
	}
	if f := bs.next("membership"); f["room"] != dm || f["direct"] != true {
		t.Error(f)
	}
	if again := e.direct(bob, "user:ann", "user:bob"); again["created"] != false || again["room"] != dm {
		t.Error(again)
	}
	e.post("club", dm, ann, "hello bob")
	// Whether there is one is not for others to know.
	r := roomPath("club", dm)
	e.want(403, "GET", r, cat, nil)
	e.want(401, "GET", r, "", nil)
	e.want(403, "GET", r, e.token("club", "cat", dm), nil)

	e.post("club", "lounge", bob, "x")
	lists := func(token, query string) string {
		return roomNames(e.want(200, "GET", "/v1/boards/club/rooms?mine=1"+query, token, nil)["rooms"])
	}
	if got := lists(bob, "&direct=1") + "/" + lists(bob, "&direct=0") + "/" + lists(cat, ""); got != dm+"/lounge/" {
		t.Error(got)
	}
	one := e.want(200, "GET", "/v1/boards/club/unread?direct=1", bob, nil)["rooms"].([]any)[0].(obj)
	if one["unread"] != 1.0 || len(one["direct"].(obj)["people"].([]any)) != 2 || one["can_write"] != true {
		t.Error(one)
	}

	// The two of them stay.
	e.want(403, "DELETE", r+"/members/me", bob, nil)
	e.want(403, "POST", adminRoom("club", dm)+"/members", e.admin, obj{"add": []string{"user:cat"}})
	e.want(400, "PATCH", adminRoom("club", dm), e.admin, obj{"access": "open"})

	// More people are another conversation, which one may leave and come back to.
	group := e.direct(ann, "user:bob", "user:cat")["room"].(string)
	if group == dm {
		t.Error("the same room")
	}
	e.want(200, "DELETE", roomPath("club", group)+"/members/me", cat, nil)
	e.direct(ann, "user:bob", "user:cat")
	e.want(403, "GET", roomPath("club", group), cat, nil)
	e.direct(cat, "user:bob", "user:ann")
	e.want(200, "GET", roomPath("club", group), cat, nil)

	for _, tt := range []struct {
		status int
		token  string
		people []string
	}{
		{400, ann, nil}, {400, ann, []string{"user:ann"}}, {400, ann, []string{"bob"}},
		{413, ann, []string{"user:1", "user:2", "user:3", "user:4"}},
		{404, ann, []string{"p_" + strings.Repeat("a", 26)}},
		{403, e.anon("club", "s"), []string{"user:ann"}},
	} {
		e.want(tt.status, "POST", "/v1/boards/club/direct", tt.token, obj{"people": tt.people})
	}
	e.want(403, "POST", "/v1/boards/plain/direct", e.user("plain", "ann"), obj{"people": []string{"user:bob"}})
}

func TestDirectPolicies(t *testing.T) {
	e := startPrivate(t)
	// Strangers do not, and those that share a room do, anonymous or not.
	ann := e.user("shared", "ann")
	id, x := e.whoami("shared", "x")
	e.post("shared", "lobby", x, "hi")
	ask := func(status int) {
		t.Helper()
		e.want(status, "POST", "/v1/boards/shared/direct", ann, obj{"people": []string{id}})
	}
	ask(403)
	e.want(200, "POST", "/v1/boards/shared/rooms", x, obj{"people": []string{"user:ann"}})
	ask(200)

	// Staff begins, and both write.
	a, b := e.user("desk", "ann"), e.user("desk", "bob")
	e.want(403, "POST", "/v1/boards/desk/direct", a, obj{"people": []string{"user:bob"}})
	out := e.want(200, "POST", "/v1/admin/boards/desk/direct", e.admin, obj{"people": []string{"user:ann", "user:bob"}})
	dm := out["room"].(string)
	if found := e.want(200, "POST", "/v1/boards/desk/direct", a, obj{"people": []string{"user:bob"}}); found["room"] != dm {
		t.Error(found)
	}
	e.post("desk", dm, b, "x")
}

func TestBlocks(t *testing.T) {
	e := startPrivate(t)
	ann, bob := e.user("club", "ann"), e.user("club", "bob")
	dm := e.direct(ann, "user:bob")["room"].(string)
	m := e.post("club", dm, bob, "1")
	r := roomPath("club", dm)
	bs := e.join(bob, "club", dm)
	e.want(204, "PUT", "/v1/boards/club/blocks/user:bob", ann, nil)
	if f := bs.next("standing"); f["room"] != dm {
		t.Error(f)
	}
	for _, token := range []string{ann, bob} {
		if got := e.want(200, "GET", r, token, nil); got["can_write"] != false {
			t.Error(got)
		}
		e.want(403, "POST", r+"/events", token, message("x"))
	}
	e.want(200, "POST", r+"/events", bob, related("m.redaction", m))
	e.want(403, "POST", "/v1/boards/club/direct", bob, obj{"people": []string{"user:ann", "user:cat"}})
	if got := e.direct(bob, "user:ann"); got["created"] != false {
		t.Error(got)
	}
	e.post("club", "lounge", bob, "elsewhere he talks on")
	if got := names(e.want(200, "GET", "/v1/boards/club/blocks", ann, nil), "blocks", "id"); got != e.id("bob") {
		t.Error(got)
	}
	e.want(204, "DELETE", "/v1/boards/club/blocks/user:bob", ann, nil)
	e.want(200, "POST", r+"/events", bob, message("back"))
	e.want(400, "PUT", "/v1/boards/club/blocks/user:ann", ann, nil)
}

// TestStaffAndDirect is about what staff read of conversations.
func TestStaffAndDirect(t *testing.T) {
	e := startPrivate(t)
	ann, bob := e.user("club", "ann"), e.user("club", "bob")
	dm := e.direct(ann, "user:bob")["room"].(string)
	var ids []string
	for i := range 30 {
		ids = append(ids, e.post("club", dm, ann, fmt.Sprint("words ", i)))
	}
	read := func() []any {
		t.Helper()
		out := e.want(200, "GET", adminRoom("club", dm)+"/events?view=log", e.mod, nil)
		if out["only_reported"] != true {
			t.Error(out)
		}
		return out["events"].([]any)
	}
	person := e.of(e.a, "/participants/"+e.id("ann")+"/events")
	if es := read(); len(es) != 0 {
		t.Error(es)
	}
	for _, path := range []string{person, e.of(e.a, "/search?q=words")} {
		if out := fmt.Sprint(e.want(200, "GET", path, e.admin, nil)); strings.Contains(out, "words 1") {
			t.Error(path, out)
		}
	}
	e.want(200, "POST", roomPath("club", dm)+"/events/"+ids[14]+"/report", bob, obj{"reason": "rude"})
	if es := read(); len(es) != 21 || es[0].(obj)["seq"] != 5.0 {
		t.Error(len(es))
	}
	if n := len(list(e.want(200, "GET", e.of(e.a, "/reports"), e.mod, nil), "reports")); n != 1 {
		t.Error("reports:", n)
	}
	e.want(200, "POST", adminRoom("club", dm)+"/events/"+ids[14]+"/dismiss", e.mod, obj{})
	if es := read(); len(es) != 0 {
		t.Error(len(es))
	}
	if got := names(e.want(200, "GET", e.of(e.a, "/log"), e.admin, nil), "log", "action"); !strings.Contains(got, "read_direct") {
		t.Error(got)
	}

	// Where the board says so, all of it.
	out := e.want(200, "POST", "/v1/admin/boards/desk/direct", e.admin, obj{"people": []string{"user:ann", "user:bob"}})
	all := out["room"].(string)
	e.post("desk", all, e.user("desk", "ann"), "numbers")
	if es := e.want(200, "GET", adminRoom("desk", all)+"/events", e.mod, nil)["events"].([]any); len(es) != 1 {
		t.Error(es)
	}
	for _, path := range []string{person, e.of(e.a, "/search?q=numbers")} {
		if out := fmt.Sprint(e.want(200, "GET", path, e.mod, nil)); !strings.Contains(out, "numbers") {
			t.Error(path, out)
		}
	}
}

func TestPrivateData(t *testing.T) {
	e := startPrivate(t)
	ann, bob := e.user("club", "ann"), e.user("club", "bob")
	e.closeOff("club", "r", "ann", "bob")
	e.post("club", "r", ann, "by ann")
	e.post("club", "r", bob, "by bob")
	dm := e.direct(ann, "user:bob")["room"].(string)
	e.post("club", dm, bob, "psst")
	e.want(204, "PUT", "/v1/boards/club/blocks/user:ann", bob, nil)

	// What one gets of oneself has nothing of others.
	id := e.id("bob")
	lines := e.lines(e.of(e.a, "/participants/"+id+"/export"), e.admin)
	if len(ofKind(lines, "event")) != 2 || len(ofKind(lines, "member")) != 2 || len(ofKind(lines, "block")) != 1 ||
		strings.Contains(fmt.Sprint(lines), "by ann") {
		t.Error(lines)
	}
	lines = e.lines(e.of(e.a, "/export"), e.admin)
	if len(ofKind(lines, "member")) != 4 || !strings.Contains(fmt.Sprint(lines), "psst") {
		t.Error(lines)
	}

	e.want(200, "POST", e.of(e.a, "/participants/"+id+"/erase"), e.admin, nil)
	if n := e.scalar(`SELECT (SELECT count(*) FROM room_members WHERE tenant = $1 AND participant_id = $2)
		+ (SELECT count(*) FROM blocks WHERE tenant = $1)`, e.a, id); n != 0 {
		t.Error("left:", n)
	}
	e.want(403, "GET", roomPath("club", "r"), bob, nil)
	if out := e.want(200, "GET", roomPath("club", dm)+"/events", ann, nil); strings.Contains(fmt.Sprint(out), "psst") {
		t.Error(out)
	}

	e.want(200, "DELETE", e.of(e.a, "/data"), e.operator, obj{"tenant": e.a})
	if n := e.scalar(`SELECT (SELECT count(*) FROM room_members WHERE tenant = $1) + (SELECT count(*) FROM rooms WHERE tenant = $1)`, e.a); n != 0 {
		t.Error("left:", n)
	}
	e.want(403, "GET", roomPath("club", dm), ann, nil)
}

func TestPrivateWebhooks(t *testing.T) {
	e := startPrivate(t)
	e.runWebhooks()
	hook := receive(t, "0123456789abcdef")
	e.want(200, "POST", e.of(e.a, "/webhooks"), e.admin,
		obj{"url": hook.URL, "secret": "0123456789abcdef", "kinds": []string{"message.created"}})
	ann := e.user("club", "ann")
	dm := e.direct(ann, "user:bob")["room"].(string)
	e.post("club", dm, ann, "psst")
	if got := hook.wait(t, 1); got["room"] != dm || got["data"].(obj)["private"] != true || got["data"].(obj)["direct"] != true {
		t.Error(got)
	}
	e.post("club", "aloud", ann, "x")
	if got := hook.wait(t, 2)["data"].(obj); got["private"] != nil || got["direct"] != nil {
		t.Error(got)
	}
}

func TestPrivateNotifications(t *testing.T) {
	f := startPrivate(t)
	f.runWebhooks()
	e := runNotify(f.adminEnv, nil, true, "club")
	hook := receive(t, "0123456789abcdef")
	e.want(200, "POST", e.of(e.a, "/webhooks"), e.admin,
		obj{"url": hook.URL, "secret": "0123456789abcdef", "kinds": []string{"notify"}})
	ann, bob, cat := e.user("club", "ann"), e.user("club", "bob"), e.user("club", "cat")
	for _, token := range []string{bob, cat} {
		e.subscribe("club", token)
		e.follow("club", "r", token, true) // while there is no such room
	}
	f.closeOff("club", "r", "ann", "bob")
	e.want(403, "PUT", roomPath("club", "r")+"/follow", cat, obj{"following": true})
	m := message("psst")
	m["mention_users"] = []string{"cat"}
	e.say(ann, "club", "r", m)
	if got := e.next(1); got.Data["room"] != "r" || got.Data["reason"] != "follow" {
		t.Error(got)
	}
	e.quiet(1) // and nothing for her
	// Whoever is taken out is not told of what waited.
	f.closeOff("club", "left", "ann", "bob")
	e.follow("club", "left", bob, true)
	e.post("club", "left", ann, "bob will not hear of this")
	e.want(200, "POST", adminRoom("club", "left")+"/members", e.admin, obj{"remove": []string{"user:bob"}})
	e.quiet(1)
	if out := e.want(200, "GET", boardPath("club", "/follows"), bob, nil); len(list(out, "follows")) != 1 {
		t.Error("still follows", out)
	}
	e.want(403, "PUT", roomPath("club", "left")+"/follow", bob, obj{"following": true})
	if got := hook.wait(t, 1)["data"].(obj); got["private"] != true || got["participant"].(obj)["user"] != "bob" {
		t.Error(got)
	}
	e.want(200, "PUT", roomPath("club", "r")+"/follow", cat, obj{"following": false})

	// What is said in a conversation is said to them.
	e.level("club", cat, "mentions")
	dm := e.direct(ann, "user:cat")["room"].(string)
	e.post("club", dm, ann, "hello")
	if got := e.next(2); got.Data["room"] != dm || got.Data["reason"] != "direct" {
		t.Error(got)
	}
	e.quiet(2)
}

func TestPrivateRoomsMove(t *testing.T) {
	e := startPrivate(t)
	ann, bob := e.user("club", "ann"), e.user("club", "bob")
	made := e.want(200, "POST", boardPath("club", "/rooms"), ann, obj{"title": "Plans", "people": []string{"user:bob"}, "history": "since_join"})
	own := made["room"].(string)
	e.post("club", own, ann, "of two")
	e.want(200, "POST", adminRoom("club", own)+"/members", e.admin, obj{"add": []string{"user:cat"}})
	e.post("club", own, ann, "of three")
	dm := e.direct(ann, "user:bob")["room"].(string)
	e.post("club", dm, bob, "between us")
	e.closeOff("club", "named", "ann")
	e.post("club", "named", ann, "secret")

	var export bytes.Buffer
	for _, l := range e.lines(e.of(e.a, "/export"), e.admin) {
		_ = json.NewEncoder(&export).Encode(l)
	}
	rooms := map[string]string{}
	for _, board := range []string{"shared", "plain"} { // with conversations, and without
		to := &importer.Target{URL: e.url, Token: e.admin, Board: board, HTTP: http.DefaultClient}
		for range 2 { // again changes nothing
			f := &importer.Flux{Target: to, Board: "club", Rooms: importer.Rooms{Template: "{id}"}}
			f.Done = func(from, room string, lines int, got importer.Result, err error) {
				rooms[from] = room
				if err != nil || got.Imported+got.Duplicates != lines {
					t.Error(board, from, room, lines, got, err)
				}
			}
			if _, err := f.Move(t.Context(), bytes.NewReader(export.Bytes())); err != nil {
				t.Fatal(err)
			}
		}
		if same := rooms[dm] == dm; same != (board == "plain") {
			t.Error(board, rooms)
		}
		for _, c := range []struct {
			room, who string
			n         int
		}{{own, "ann", 2}, {own, "bob", 2}, {own, "cat", 0}, {dm, "ann", 1}, {dm, "bob", 1}, {"named", "ann", 1}} {
			if es := e.events(board, rooms[c.room], e.user(board, c.who), ""); len(es) != c.n {
				t.Errorf("%s %s: %d events, not %d", board, c.room, len(es), c.n)
			}
		}
		e.want(403, "GET", roomPath(board, rooms[dm])+"/events", e.user(board, "cat"), nil)
		e.want(403, "GET", roomPath(board, rooms["named"])+"/events", e.user(board, "bob"), nil)
		talk := e.want(200, "GET", roomPath(board, rooms[dm]), e.user(board, "ann"), nil)["direct"] != nil
		if talk != (board == "shared") {
			t.Error(board, "a conversation:", talk)
		}
	}

	// By hand, too, nothing of a private room gets open.
	line := `{"kind":"event","event":{"id":"` + uuid.NewString() + `","type":"m.message","ts":"2024-05-01T10:00:00Z","sender":{"kind":"user","user":"ann"},"body":"x"}}`
	for room, first := range map[string]string{"~abc": "", "told": `{"kind":"room","access":"members"}` + "\n"} {
		e.importTo(200, "shared", room, first+line)
		e.want(403, "GET", roomPath("shared", room)+"/events", e.user("shared", "ann"), nil)
	}
}

func TestPrivatePolls(t *testing.T) {
	e := startPrivate(t)
	b, err := e.api.Directory.Board(t.Context(), "club")
	if err != nil {
		t.Fatal(err)
	}
	b.Content.Polls, b.Content.Vote = directory.AccessAnyone, directory.AccessAnyone
	ann, bob, cat := e.user("club", "ann"), e.user("club", "bob"), e.user("club", "cat")
	made := e.want(200, "POST", boardPath("club", "/rooms"), ann, obj{"title": "Plans", "history": "since_join"})
	room := made["room"].(string)
	m := message("When?")
	m["poll"] = obj{"options": []string{"now", "later"}, "named": true}
	poll := e.say(ann, "club", room, m)["id"].(string)
	e.want(200, "POST", adminRoom("club", room)+"/members", e.admin, obj{"add": []string{"user:bob"}})
	vote := func(status int, token string) {
		t.Helper()
		ev := related("m.vote", poll, "options", []int{0})
		e.want(status, "POST", roomPath("club", room)+"/events", token, ev)
	}
	vote(200, ann)
	vote(403, cat)
	for _, read := range []string{"/poll", "/votes"} {
		path := roomPath("club", room) + "/events/" + poll + read
		e.want(200, "GET", path, ann, nil)
		e.want(404, "GET", path, bob, nil) // from before
		e.want(403, "GET", path, cat, nil)
		e.want(401, "GET", path, "", nil)
	}
	// A post of the site makes no open room of such a name.
	e.want(404, "POST", adminRoom("club", "~nothing")+"/messages", e.admin, message("x"))
	e.want(200, "POST", adminRoom("club", room)+"/messages", e.admin, message("x"))
}

// TestStaffLookIsLogged goes through all that shows staff what was said in a conversation.
func TestStaffLookIsLogged(t *testing.T) {
	e := startPrivate(t)
	looks := func(room string) (by []string) {
		t.Helper()
		for _, v := range list(e.want(200, "GET", e.of(e.a, "/log?limit=200"), e.admin, nil), "log") {
			if l := v.(obj); l["action"] == "read_direct" && l["room"] == room {
				by = append(by, l["by"].(string))
			}
		}
		return by
	}
	n := 0
	begin := func(board string) (room, event, word string) {
		t.Helper()
		n++
		word = fmt.Sprintf("secret%d", n)
		who := fmt.Sprintf("friend%d", n)
		out := e.want(200, "POST", "/v1/admin/boards/"+board+"/direct", e.admin, obj{"people": []string{"user:ann", "user:" + who}})
		room = out["room"].(string)
		return room, e.post(board, room, e.user(board, who), word), word
	}
	for name, path := range map[string]func(room, word string) string{
		"events":           func(room, _ string) string { return adminRoom("desk", room) + "/events" },
		"a later page":     func(room, _ string) string { return adminRoom("desk", room) + "/events?view=log&before=99999" },
		"after":            func(room, _ string) string { return adminRoom("desk", room) + "/events?view=log&after=0" },
		"pins":             func(room, _ string) string { return adminRoom("desk", room) },
		"search":           func(_, word string) string { return e.of(e.a, "/search?q="+word) },
		"search of a room": func(room, word string) string { return e.of(e.a, "/search?board=desk&room="+room+"&q="+word) },
		"participant": func(string, string) string {
			return e.of(e.a, "/participants/"+e.id(fmt.Sprint("friend", n)))
		},
		"what one wrote": func(string, string) string {
			return e.of(e.a, "/participants/"+e.id(fmt.Sprint("friend", n))+"/events")
		},
	} {
		room, event, word := begin("desk")
		e.want(200, "POST", adminRoom("desk", room)+"/events/"+event+"/pin", e.admin, obj{})
		for range 2 {
			if out := fmt.Sprint(e.want(200, "GET", path(room, word), e.mod, nil)); !strings.Contains(out, word) {
				t.Errorf("%s: shows nothing: %s", name, out)
			}
		}
		if by := looks(room); fmt.Sprint(by) != "[staff/moe]" {
			t.Errorf("%s: logged for %v", name, by)
		}
		e.want(200, "GET", path(room, word), e.admin, nil)
		if by := looks(room); len(by) != 2 {
			t.Errorf("%s: another member of the staff: %v", name, by)
		}
	}

	// Where staff read what was reported, the queues show it.
	room, _, _ := begin("club")
	e.want(200, "GET", adminRoom("club", room)+"/events?view=log&before=99999", e.mod, nil)
	if by := looks(room); len(by) != 1 {
		t.Error("only what was reported:", by)
	}
	room, event, _ := begin("club")
	e.want(200, "POST", roomPath("club", room)+"/events/"+event+"/report", e.user("club", "ann"), obj{"reason": "rude"})
	e.want(200, "GET", e.of(e.a, "/reports"), e.mod, nil)
	if by := looks(room); len(by) != 1 {
		t.Error("reports:", by)
	}
	room, _, _ = begin("club")
	e.want(200, "PATCH", adminRoom("club", room), e.admin, obj{"moderation": "hold_all"})
	e.want(200, "POST", roomPath("club", room)+"/events", e.user("club", "ann"), message("waits"))
	e.want(200, "GET", e.of(e.a, "/held"), e.mod, nil)
	if by := looks(room); len(by) != 1 {
		t.Error("held:", by)
	}

	// Other rooms are not in the log.
	e.post("club", "open", e.user("club", "ann"), "hello")
	e.want(200, "GET", adminRoom("club", "open")+"/events", e.mod, nil)
	if by := looks("open"); len(by) != 0 {
		t.Error("an open room:", by)
	}
}
