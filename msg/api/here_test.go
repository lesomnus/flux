package api

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/nats-io/nats-server/v2/server"

	"github.com/lesomnus/flux/msg/bus"
	"github.com/lesomnus/flux/msg/bus/natsbus"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

const hereBoards = `
  - {id: qui-opt, tenant: %[1]s, preset: chat, presence: {list: optional}, user_ids: true, public_read: true}
  - {id: qui-req, tenant: %[1]s, preset: chat, presence: {list: required}}
  - {id: qui-vault, tenant: %[1]s, preset: chat, presence: {list: required}, access: members}
  - {id: req, tenant: %[1]s, presence: {list: required}}
`

func (e *adminEnv) boards(doc string) {
	e.Helper()
	old, err := os.ReadFile(e.dir)
	if err == nil {
		err = os.WriteFile(e.dir, append(old, doc...), 0o600)
	}
	if err == nil {
		_, err = e.api.Directory.(*directory.File).Reload()
	}
	if err != nil {
		e.Fatal(err)
	}
}

func startHereWith(t *testing.T, run string, b *flakyBus) *adminEnv {
	t.Helper()
	e := startAdminWith(t, run, b)
	e.boards(fmt.Sprintf(hereBoards, e.a))
	return e
}

func startHere(t *testing.T) *adminEnv {
	t.Helper()
	return startHereWith(t, uuid.NewString(), &flakyBus{Bus: bus.NewLocal()})
}

// enter subscribes and returns the answer.
func (e *env) enter(token, board, room string, presence obj) (*socket, obj) {
	e.Helper()
	s := e.dial()
	s.send(obj{"op": "hello", "token": token})
	s.next("ready")
	return s, s.sub(board, room, presence)
}

func (s *socket) sub(board, room string, presence obj) obj {
	s.Helper()
	f := obj{"op": "sub", "ref": "s", "board": board, "room": room}
	if presence != nil {
		f["presence"] = presence
	}
	s.send(f)
	return s.next("sub")
}

// namesIn are the names in a list, sorted.
func namesIn(v any) string {
	l, ok := v.([]any)
	if !ok {
		return "none"
	}
	var out []string
	for _, p := range l {
		out = append(out, p.(obj)["name"].(string))
	}
	slices.Sort(out)
	return strings.Join(out, " ")
}

// change waits for the next frame that is more than a count.
func (s *socket) change() obj {
	s.Helper()
	for {
		f := s.next("presence")
		if f["joined"] != nil || f["left"] != nil || f["present"] != nil || f["truncated"] != nil {
			return f
		}
	}
}

func (s *socket) joins(who string) {
	s.Helper()
	if f := s.change(); namesIn(f["joined"]) != who {
		s.Fatalf("want %s to join, got %v", who, f)
	}
}

func (s *socket) leaves(who string) {
	s.Helper()
	id := session.ParticipantID(s.tenant, session.KindUser, who)
	if f := s.change(); f["left"] == nil || f["left"].([]any)[0] != id {
		s.Fatalf("want %s to leave, got %v", who, f)
	}
}

// still fails when there was a change until now.
func (s *socket) still() {
	s.Helper()
	time.Sleep(100 * time.Millisecond)
	s.send(obj{"op": "ping"})
	ctx, cancel := context.WithTimeout(s.Context(), 10*time.Second)
	defer cancel()
	for {
		_, raw, err := s.ws.Read(ctx)
		if err != nil {
			s.Fatal(err)
		}
		var f obj
		if err := json.Unmarshal(raw, &f); err != nil {
			s.Fatal(err)
		}
		if f["op"] == "pong" {
			return
		}
		if f["joined"] != nil || f["left"] != nil || f["present"] != nil {
			s.Fatalf("told of a change: %s", raw)
		}
	}
}

func TestWhoIsHere(t *testing.T) {
	e := startHere(t)
	a, at := e.enter(e.user("qui-opt", "ann"), "qui-opt", "r", nil)
	if namesIn(at["present"]) != "ann" || at["present_truncated"] != nil {
		t.Fatal(at)
	}
	b, at := e.enter(e.user("qui-opt", "bob"), "qui-opt", "r", nil)
	if namesIn(at["present"]) != "ann bob" {
		t.Fatal(at)
	}
	f := a.change()
	if p := f["joined"].([]any)[0].(obj); p["name"] != "bob" || p["kind"] != "user" || p["user"] != "bob" || p["id"] == "" || len(p) != 4 || f["count"] != 2.0 {
		t.Fatal(f)
	}

	// A second tab is nobody new, and its end is nobody's.
	b2, _ := e.enter(e.user("qui-opt", "bob"), "qui-opt", "r", nil)
	a.counts(3)
	b2.ws.CloseNow()
	a.counts(2)
	a.still()
	// Those without a name of the site are only counted.
	n, at := e.enter(e.anon("qui-opt", "x"), "qui-opt", "r", nil)
	if namesIn(at["present"]) != "ann bob" {
		t.Fatal(at)
	}
	a.counts(3)
	a.still()

	// A socket that closes, and an unsub.
	b.ws.CloseNow()
	a.leaves("bob")
	n.leaves("bob")
	b, _ = e.enter(e.user("qui-opt", "bob"), "qui-opt", "r", nil)
	a.joins("bob")
	n.joins("bob")
	b.send(obj{"op": "unsub", "board": "qui-opt", "room": "r"})
	a.leaves("bob")
	n.leaves("bob")

	// The one who was anonymous signs in on the same socket, and out.
	n.send(obj{"op": "hello", "token": e.user("qui-opt", "cat")})
	a.joins("cat")
	n.joins("cat")
	n.send(obj{"op": "hello", "token": e.anon("qui-opt", "x")})
	a.leaves("cat")

	// Over HTTP, without a token as well since the board is public.
	for _, token := range []string{"", e.anon("qui-opt", "x")} {
		out := e.want(200, "GET", roomPath("qui-opt", "r")+"/presence", token, nil)
		if namesIn(out["participants"]) != "ann" || out["count"] != 2.0 || out["truncated"] != false {
			t.Error(out)
		}
	}
	if out := e.want(200, "GET", roomPath("qui-opt", "empty")+"/presence", "", nil); len(out["participants"].([]any)) != 0 || out["count"] != 0.0 {
		t.Error(out)
	}

	// Another board as before.
	c, at := e.enter(e.user("chat", "ann"), "chat", "r", nil)
	if _, ok := at["present"]; ok {
		t.Error(at)
	}
	e.enter(e.user("chat", "bob"), "chat", "r", nil)
	c.counts(2)
	c.still()
	if out := e.want(200, "GET", roomPath("chat", "r")+"/presence", e.anon("chat", "x"), nil); out["participants"] != nil || out["count"] != 2.0 {
		t.Error(out)
	}
	if out := e.want(200, "GET", roomPath("news", "r")+"/presence", e.anon("news", "x"), nil); out["participants"] != nil || out["count"] != nil {
		t.Error(out)
	}

	// The page is told what the board does. A list brings the count with it.
	for board, want := range map[string]string{"chat": "off", "qui-opt": "optional", "req": "required"} {
		b := e.want(200, "POST", "/v1/session", "", obj{"board": board, "seed": "x"})["board"].(obj)
		if b["presence"].(obj)["list"] != want || b["features"].(obj)["presence"] != true {
			t.Error(b)
		}
	}
}

func TestNotToBeListed(t *testing.T) {
	e := startHere(t)
	staff := func(board string) map[string]bool {
		t.Helper()
		out := e.want(200, "GET", adminRoom(board, "r")+"/presence", e.mod, nil)
		hidden := map[string]bool{}
		for _, p := range out["participants"].([]any) {
			hidden[p.(obj)["name"].(string)] = p.(obj)["hidden"].(bool)
		}
		if out["count"] != 3.0 || out["truncated"] != false {
			t.Error(out)
		}
		return hidden
	}
	hide := obj{"show": false}

	a, _ := e.enter(e.user("qui-opt", "ann"), "qui-opt", "r", nil)
	b, at := e.enter(e.user("qui-opt", "bob"), "qui-opt", "r", hide)
	if namesIn(at["present"]) != "ann" {
		t.Error(at)
	}
	a.counts(2)
	a.still()
	if out := e.want(200, "GET", roomPath("qui-opt", "r")+"/presence", "", nil); namesIn(out["participants"]) != "ann" || out["count"] != 2.0 {
		t.Error(out)
	}
	e.enter(e.anon("qui-opt", "x"), "qui-opt", "r", nil)
	if h := staff("qui-opt"); len(h) != 3 || !h["bob"] || h["ann"] {
		t.Error(h)
	}
	// One tab that shows them is enough, and it may be said anew.
	b2, _ := e.enter(e.user("qui-opt", "bob"), "qui-opt", "r", nil)
	a.joins("bob")
	b.joins("bob")
	b2.ws.CloseNow()
	a.leaves("bob")
	b.sub("qui-opt", "r", obj{"show": true})
	a.joins("bob")
	b.sub("qui-opt", "r", hide)
	a.leaves("bob")

	// Where it is required nobody asks them, and nobody tells them.
	r, _ := e.enter(e.user("qui-req", "ann"), "qui-req", "r", nil)
	_, at = e.enter(e.user("qui-req", "bob"), "qui-req", "r", hide)
	if namesIn(at["present"]) != "ann bob" {
		t.Error(at)
	}
	r.joins("bob")
	_, at = e.enter(e.user("qui-req", "cat"), "qui-req", "r", obj{"show": false, "receive": false})
	if _, ok := at["present"]; ok {
		t.Error(at)
	}
	r.joins("cat")
	if h := staff("qui-req"); len(h) != 3 || h["bob"] || h["cat"] {
		t.Error(h)
	}
}

func TestPresenceNotWanted(t *testing.T) {
	e := startHere(t)
	a, at := e.enter(e.user("qui-opt", "ann"), "qui-opt", "r", obj{"receive": false})
	if _, ok := at["present"]; ok {
		t.Error(at)
	}
	b, at := e.enter(e.user("qui-opt", "bob"), "qui-opt", "r", nil)
	if namesIn(at["present"]) != "ann bob" {
		t.Error("who does not look is still seen:", at)
	}
	a.counts(2)
	a.still()
	if at := a.sub("qui-opt", "r", nil); namesIn(at["present"]) != "ann bob" {
		t.Error(at)
	}
	b.ws.CloseNow()
	a.leaves("bob")

	a.send(obj{"op": "sub", "ref": "x", "board": "qui-opt", "room": "r", "presence": false})
	if f := a.next("err"); f["code"] != "invalid" {
		t.Error(f)
	}
}

func TestSubsOfASocketHaveARate(t *testing.T) {
	e := startHere(t)
	s, _ := e.enter(e.user("qui-opt", "ann"), "qui-opt", "r", nil)
	for range subRate.Burst {
		s.send(obj{"op": "sub", "ref": "x", "board": "qui-opt", "room": "r"})
	}
	if f := s.next("err"); f["code"] != "rate_limited" || f["ref"] != "x" {
		t.Error(f)
	}
}

func TestWhoMaySeeWhoIsHere(t *testing.T) {
	e := startHere(t)
	in := e.token("qui-vault", "ann", "r")
	a, at := e.enter(in, "qui-vault", "r", nil)
	if namesIn(at["present"]) != "ann" {
		t.Error(at)
	}
	out := e.token("qui-vault", "bob", "elsewhere")
	if got := e.want(403, "GET", roomPath("qui-vault", "r")+"/presence", out, nil); codeIn(got) != "not_member" {
		t.Error(got)
	}
	e.want(401, "GET", roomPath("qui-vault", "r")+"/presence", "", nil)
	e.want(403, "GET", roomPath("qui-vault", "r")+"/presence", e.user("chat", "bob"), nil)
	if got := e.want(200, "GET", roomPath("qui-vault", "r")+"/presence", in, nil); namesIn(got["participants"]) != "ann" {
		t.Error(got)
	}
	b := e.dial()
	b.send(obj{"op": "hello", "token": out})
	b.next("ready")
	b.send(obj{"op": "sub", "board": "qui-vault", "room": "r"})
	b.next("err")
	a.still() // who was refused was not there for a moment either

	// A session that loses the room is out of its list.
	c, _ := e.enter(e.token("qui-vault", "cat", "r"), "qui-vault", "r", nil)
	a.joins("cat")
	c.send(obj{"op": "hello", "token": e.token("qui-vault", "cat")})
	c.next("unsub")
	a.leaves("cat")

	// Staff: those of the tenant, and of the board. Nobody else.
	p := adminRoom("qui-vault", "r") + "/presence"
	for _, token := range []string{e.mod, e.admin, e.some, e.operator} {
		if got := e.want(200, "GET", p, token, nil); namesIn(got["participants"]) != "ann" {
			t.Error(got)
		}
	}
	e.want(404, "GET", p, e.stranger, nil)
	e.want(401, "GET", p, in, nil)
	e.want(404, "GET", adminRoom("req", "r")+"/presence", e.some, nil)
	e.want(200, "GET", adminRoom("req", "r")+"/presence", e.mod, nil)
}

func TestShadowedAreHereForThemselves(t *testing.T) {
	e := startHere(t)
	a, _ := e.enter(e.user("qui-req", "ann"), "qui-req", "r", nil)
	sly := e.user("qui-req", "sly")
	s, _ := e.enter(sly, "qui-req", "r", nil)
	a.joins("sly")
	id := session.ParticipantID(e.a, session.KindUser, "sly")
	ban := e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": id, "kind": "shadow"})
	a.leaves("sly")
	s.still()

	// They see nothing of it, on a new socket and over HTTP too.
	s2, at := e.enter(sly, "qui-req", "r", nil)
	if namesIn(at["present"]) != "ann sly" {
		t.Error(at)
	}
	if out := e.want(200, "GET", roomPath("qui-req", "r")+"/presence", sly, nil); namesIn(out["participants"]) != "ann sly" {
		t.Error(out)
	}
	if out := e.want(200, "GET", roomPath("qui-req", "r")+"/presence", e.user("qui-req", "ann"), nil); namesIn(out["participants"]) != "ann" {
		t.Error(out)
	}
	for _, p := range e.want(200, "GET", adminRoom("qui-req", "r")+"/presence", e.mod, nil)["participants"].([]any) {
		if p := p.(obj); p["shadowed"] != (p["name"] == "sly") {
			t.Error(p)
		}
	}
	s2.ws.CloseNow()
	a.still()
	e.want(204, "DELETE", e.of(e.a, fmt.Sprintf("/bans/%v", ban["id"])), e.mod, nil)
	a.joins("sly")
}

func TestTheListChangesWithItsBoard(t *testing.T) {
	e := startHere(t)
	a, _ := e.enter(e.user("qui-opt", "ann"), "qui-opt", "r", nil)
	e.enter(e.user("qui-opt", "bob"), "qui-opt", "r", obj{"show": false})
	set := func(from, to string) {
		t.Helper()
		raw, _ := os.ReadFile(e.dir)
		os.WriteFile(e.dir, []byte(strings.Replace(string(raw), "presence: {list: "+from+"}, user_ids", "presence: {list: "+to+"}, user_ids", 1)), 0o600)
		if _, err := e.api.Directory.(*directory.File).Reload(); err != nil {
			t.Fatal(err)
		}
		e.api.hub.mu.Lock()
		r := e.api.hub.rooms[subject(store.RoomKey{Tenant: e.a, Board: "qui-opt", Room: "r"})]
		e.api.hub.mu.Unlock()
		e.api.hub.recheck(r, nil) // as it does every minute
	}
	set("optional", "required")
	if f := a.change(); namesIn(f["present"]) != "ann bob" {
		t.Error(f)
	}
	set("required", "off")
	if f := a.change(); namesIn(f["present"]) != "" {
		t.Error(f)
	}
	set("off", "optional")
	if f := a.change(); namesIn(f["present"]) != "ann" {
		t.Error(f)
	}
}

func TestTooManyToList(t *testing.T) {
	h := &hub{alone: true}
	r := &room{conns: map[*conn]*sock{}, whoIsHere: whoIsHere{mode: directory.PresenceListRequired}}
	watch := &conn{out: queue{more: make(chan struct{}, 1)}}
	r.conns[watch] = &sock{hears: true}
	frames := func() (fs []presenceFrame) {
		t.Helper()
		for _, raw := range watch.out.take() {
			var f presenceFrame
			if err := json.Unmarshal(raw, &f); err != nil {
				t.Fatal(err)
			}
			fs = append(fs, f)
		}
		watch.out.writing = 0
		return fs
	}
	come := func(i int) *conn {
		c := &conn{out: queue{more: make(chan struct{}, 1)}}
		r.conns[c] = &sock{}
		h.reseat(c, r, &seat{Sender: store.Sender{ID: fmt.Sprintf("p%03d", i), Kind: session.KindUser}})
		return c
	}
	var in []*conn
	for i := range maxListed {
		in = append(in, come(i))
		if fs := frames(); len(fs) != 1 || len(fs[0].Joined) != 1 || fs[0].Truncated {
			t.Fatal(i, fs)
		}
	}
	in = append(in, come(maxListed))
	if fs := frames(); len(fs) != 1 || !fs[0].Truncated || len(fs[0].Present) != 0 || fs[0].Count != maxListed+2 {
		t.Fatal(fs)
	}
	in = append(in, come(maxListed+1))
	for len(r.mine) > listAgain+1 {
		h.leave(in[0], r)
		in = in[1:]
	}
	if fs := frames(); len(fs) != 0 {
		t.Fatal("told of one of too many:", fs)
	}
	h.leave(in[0], r)
	if fs := frames(); len(fs) != 1 || fs[0].Truncated || len(fs[0].Present) != listAgain {
		t.Fatal(fs)
	}
}

// presents waits until the list over HTTP is this.
func (e *adminEnv) presents(board, want string) {
	e.Helper()
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		out := e.want(200, "GET", roomPath(board, "r")+"/presence", e.anon(board, "x"), nil)
		if got := namesIn(out["participants"]); got == want {
			return
		} else if time.Now().After(end) {
			e.Fatalf("want %q, got %v", want, out)
		}
	}
}

func startHereOnNATS(t *testing.T, run string, s *server.Server) *adminEnv {
	t.Helper()
	b, err := natsbus.Connect(natsbus.Options{URL: s.ClientURL()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { b.Close() })
	return startHereWith(t, run, &flakyBus{Bus: b})
}

func TestWhoIsHereOverNATS(t *testing.T) {
	ns := serveNATS(t, -1)
	run := uuid.NewString()
	one, two, three := startHereOnNATS(t, run, ns), startHereOnNATS(t, run, ns), startHereOnNATS(t, run, ns)

	a, _ := one.enter(one.user("qui-opt", "ann"), "qui-opt", "r", nil)
	b, at := two.enter(two.user("qui-opt", "bob"), "qui-opt", "r", nil)
	a.joins("bob")
	// The other had nobody in the room, and is told who was there as soon as it asks.
	if namesIn(at["present"]) == "bob" {
		b.joins("ann")
	}
	hid, _ := two.enter(two.user("qui-opt", "hid"), "qui-opt", "r", obj{"show": false})
	a.still()

	// The same person at both: nobody comes, and nobody leaves until both are gone.
	b2, _ := one.enter(one.user("qui-opt", "bob"), "qui-opt", "r", nil)
	a.still()
	b.ws.CloseNow()
	a.still()
	b2.ws.CloseNow()
	a.leaves("bob")
	hid.leaves("bob")

	// A server that has nobody there asks the others.
	three.presents("qui-opt", "ann")
	out := three.want(200, "GET", adminRoom("qui-opt", "r")+"/presence", three.mod, nil)
	if namesIn(out["participants"]) != "ann hid" || out["count"] != 2.0 {
		t.Error(out)
	}

	// What was lost is made up for by all that a server has, said now and then.
	c, _ := two.enter(two.user("qui-opt", "cat"), "qui-opt", "r", nil)
	a.joins("cat")
	r := one.api.hub.rooms[subject(store.RoomKey{Tenant: one.a, Board: "qui-opt", Room: "r"})]
	lost, _ := json.Marshal(hereLine{Out: []string{session.ParticipantID(one.a, session.KindUser, "cat")}})
	one.api.hub.hearHere(r, two.api.hub.node, lost)
	a.leaves("cat")
	a.joins("cat")
	c.still()

	// A server that stops says nothing, and is done without after a while.
	two.bus.Close()
	a.leaves("cat")
}

func TestShadowedOverNATS(t *testing.T) {
	ns := serveNATS(t, -1)
	run := uuid.NewString()
	one, two := startHereOnNATS(t, run, ns), startHereOnNATS(t, run, ns)
	id := session.ParticipantID(one.a, session.KindUser, "sly")
	one.want(200, "POST", one.of(one.a, "/bans"), one.mod, obj{"participant": id, "kind": "shadow"})

	a, _ := one.enter(one.user("qui-opt", "ann"), "qui-opt", "r", nil)
	// Hidden here, so that only what the other server says has them join.
	s, _ := one.enter(one.user("qui-opt", "sly"), "qui-opt", "r", obj{"show": false})
	two.enter(two.user("qui-opt", "sly"), "qui-opt", "r", nil)
	s.joins("sly")
	a.still()
}
