package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/lesomnus/flux/msg/bus"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

const userSecret = "user-token-secret-of-the-tenant!"

type env struct {
	*testing.T
	url    string
	tenant string
	api    *Server
	bus    *flakyBus
	dir    string // the path of the file that is api.Directory
}

// flakyBus loses payloads on demand, as a real one may.
type flakyBus struct {
	bus.Bus
	mu   sync.Mutex
	lose int
}

func (b *flakyBus) Publish(ctx context.Context, subject string, p []byte) error {
	b.mu.Lock()
	lost := b.lose > 0 && bytes.HasPrefix(p, []byte(`{"k":"event"`))
	if lost {
		b.lose--
	}
	b.mu.Unlock()
	if lost {
		return nil
	}
	return b.Bus.Publish(ctx, subject, p)
}

func (b *flakyBus) Connected() bool {
	c, ok := b.Bus.(interface{ Connected() bool })
	return !ok || c.Connected()
}

// start serves boards of a tenant that no other test has. Two servers given the
// same bus and tenant are two processes of one deployment.
func start(t *testing.T, ttl time.Duration) *env {
	t.Helper()
	tenant := strings.ToLower(t.Name()) + "-" + uuid.NewString()
	return startWith(t, ttl, tenant, &flakyBus{Bus: bus.NewLocal()})
}

func startWith(t *testing.T, ttl time.Duration, tenant string, b *flakyBus) *env {
	t.Helper()
	dbURL := os.Getenv("FLUX_TEST_DATABASE_URL")
	if dbURL == "" {
		t.Skip("FLUX_TEST_DATABASE_URL is not set; run scripts/test.sh")
	}
	path := filepath.Join(t.TempDir(), "directory.yaml")
	doc := fmt.Sprintf(`
tenants:
  - id: %[1]s
    secret: 0123456789abcdef
    keys:
      - {kid: k1, alg: HS256, secret: "%[2]s"}
      - {kid: of-news, alg: HS256, secret: "%[2]s", boards: [news, lob*]}
boards:
  - {id: chat, tenant: %[1]s, preset: chat}
  - {id: open, tenant: %[1]s, public_read: true}
  - {id: lobby, tenant: %[1]s, preset: chat, public_read: true, features: {room_list: true}}
  - {id: staffed, tenant: %[1]s, pin: moderators}
  - {id: news, tenant: %[1]s, write: writers}
  - {id: found, tenant: %[1]s, public_read: true, features: {search: true}}
  - {id: closed, tenant: %[1]s, features: {search: true}}
  - {id: members, tenant: %[1]s, write: users, react: users, anonymity: "off"}
  - {id: fenced, tenant: %[1]s, public_read: true, origins: ["https://good.example"]}
`, tenant, userSecret)
	if err := os.WriteFile(path, []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}
	dir, err := directory.OpenFile(path)
	if err != nil {
		t.Fatal(err)
	}
	issuer, err := session.NewIssuer(dir, []session.Secret{{ID: "s", Key: []byte(strings.Repeat("s", 32))}}, ttl)
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(t.Context(), dbURL)
	if err != nil {
		t.Fatal(err)
	}
	s := New(Config{
		Directory: dir, Sessions: issuer, Store: st, Bus: b,
		Log: slog.New(slog.NewTextHandler(io.Discard, nil)), PresenceInterval: 50 * time.Millisecond,
		Metrics: metrics.New(),
	})
	srv := httptest.NewServer(s)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		s.Shutdown(ctx)
		srv.Close()
		st.Close()
	})
	return &env{T: t, url: srv.URL, tenant: tenant, api: s, bus: b, dir: path}
}

type obj = map[string]any

// call sends a request and decodes the answer.
func (e *env) call(method, path, token string, body any, header ...string) (int, obj, http.Header) {
	e.Helper()
	var r io.Reader
	if s, ok := body.(string); ok {
		r = strings.NewReader(s)
	} else if body != nil {
		b, _ := json.Marshal(body)
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, e.url+path, r)
	if err != nil {
		e.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for i := 0; i < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.Fatal(err)
	}
	defer res.Body.Close()
	var out obj
	json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out, res.Header
}

func (e *env) want(status int, method, path, token string, body any) obj {
	e.Helper()
	got, out, _ := e.call(method, path, token, body)
	if got != status {
		e.Fatalf("%s %s: want %d, got %d %v", method, path, status, got, out)
	}
	return out
}

func (e *env) anon(board, seed string) string {
	e.Helper()
	return e.want(200, "POST", "/v1/session", "", obj{"board": board, "seed": seed})["token"].(string)
}

// userToken is what the site signs with one of its keys.
func (e *env) userToken(kid, sub string, roles ...string) string {
	e.Helper()
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub": sub, "name": sub, "roles": roles, "exp": time.Now().Add(time.Minute).Unix(),
	})
	tok.Header["kid"] = kid
	s, err := tok.SignedString([]byte(userSecret))
	if err != nil {
		e.Fatal(err)
	}
	return s
}

func (e *env) user(board, sub string, roles ...string) string {
	e.Helper()
	s := e.userToken("k1", sub, roles...)
	out := e.want(200, "POST", "/v1/session", "", obj{"board": board, "user_token": s})
	if p := out["participant"].(obj); p["kind"] != "user" || p["name"] != sub {
		e.Fatalf("participant %v", p)
	}
	return out["token"].(string)
}

func message(body string) obj { return obj{"id": uuid.NewString(), "type": "m.message", "body": body} }

func related(typ string, target any, kv ...any) obj {
	o := obj{"id": uuid.NewString(), "type": typ, "target": target}
	for i := 0; i < len(kv); i += 2 {
		o[kv[i].(string)] = kv[i+1]
	}
	return o
}

func roomPath(board, name string) string {
	return "/v1/boards/" + board + "/rooms/" + url.PathEscape(name)
}

func TestHTTP(t *testing.T) {
	e := start(t, 0)
	r := roomPath("chat", "글/1//a b")
	a := e.anon("chat", "seed-a")

	if out := e.want(200, "GET", r, a, nil); out["head_seq"] != 0.0 || out["floor_seq"] != 1.0 || out["read_seq"] != 0.0 {
		t.Errorf("empty room: %v", out)
	}
	if out := e.want(200, "GET", r+"/events", a, nil); len(out["events"].([]any)) != 0 {
		t.Errorf("empty list: %v", out)
	}

	m := message("hi")
	first := e.want(200, "POST", r+"/events", a, m)
	if first["duplicate"] != false || first["event"].(obj)["seq"] != 1.0 {
		t.Errorf("%v", first)
	}
	again := e.want(200, "POST", r+"/events", a, m)
	if again["duplicate"] != true || again["event"].(obj)["ts"] != first["event"].(obj)["ts"] {
		t.Errorf("%v", again)
	}

	like := related("m.reaction", m["id"], "key", "👍")
	e.want(200, "POST", r+"/events", a, like)
	like2 := related("m.reaction", m["id"], "key", "👍")
	if out := e.want(409, "POST", r+"/events", a, like2)["error"].(obj); out["event_id"] != like["id"] {
		t.Errorf("%v", out)
	}
	es := e.want(200, "GET", r+"/events", a, nil)["events"].([]any)
	if my := es[0].(obj)["my_reactions"].(obj); my["👍"] != like["id"] {
		t.Errorf("%v", my)
	}
	if out := e.want(200, "GET", r+"/events?view=log&after=1", a, nil); out["head_seq"] != 2.0 || len(out["events"].([]any)) != 1 {
		t.Errorf("%v", out)
	}
	if out := e.want(200, "PUT", r+"/read", a, obj{"seq": 9}); out["read_seq"] != 2.0 {
		t.Errorf("%v", out)
	}

	for name, tt := range map[string]struct {
		status int
		body   any
	}{
		"not json":       {400, "{"},
		"bad utf-8":      {400, "{\"id\":\"\xff\"}"},
		"bad id":         {400, obj{"id": "1", "type": "m.message", "body": "x"}},
		"no dot":         {400, obj{"id": uuid.NewString(), "type": "message", "body": "x"}},
		"empty":          {400, obj{"id": uuid.NewString(), "type": "m.message"}},
		"nul":            {400, message("a\x00b")},
		"long body":      {413, message(strings.Repeat("x", maxBody+1))},
		"long content":   {413, obj{"id": uuid.NewString(), "type": "a.b", "content": strings.Repeat("x", maxContent)}},
		"long request":   {413, message(strings.Repeat("x", maxEventRequest))},
		"no such target": {404, related("m.redaction", uuid.NewString())},
	} {
		if got, out, _ := e.call("POST", r+"/events", a, tt.body); got != tt.status {
			t.Errorf("%s: want %d, got %d %v", name, tt.status, got, out)
		}
	}
	for _, q := range []string{"view=x", "limit=0", "limit=x", "order=x", "view=log&after=1&before=2", "thread=x", "cursor=x"} {
		e.want(400, "GET", r+"/events?"+q, a, nil)
	}
	e.want(200, "GET", r+"/events?limit=100000", a, nil)
	e.want(404, "GET", roomPath("nope", "x"), a, nil)
	e.want(400, "GET", roomPath("chat", strings.Repeat("x", 201)), a, nil)
	e.want(200, "GET", "/healthz", "", nil)
}

func TestAKeyOfSomeBoards(t *testing.T) {
	e := start(t, 0)
	open := func(status int, board, kid, before string) obj {
		t.Helper()
		return e.want(status, "POST", "/v1/session", "", obj{"board": board, "user_token": e.userToken(kid, "u"), "session": before})
	}
	news := open(200, "news", "of-news", "")["token"].(string)
	open(200, "lobby", "of-news", "")
	if out := open(401, "chat", "of-news", "")["error"].(obj); out["code"] != "unauthenticated" {
		t.Error(out)
	}
	// Nor with a session: one of a board that the key is for is good there alone, and one
	// that another key opened is not carried on by this.
	open(401, "chat", "of-news", news)
	open(401, "chat", "of-news", open(200, "chat", "k1", "")["token"].(string))
	e.want(403, "GET", roomPath("chat", "r"), news, nil)
	e.want(403, "POST", roomPath("chat", "r")+"/events", news, message("x"))
	s := e.dial()
	s.send(obj{"op": "hello", "token": news})
	s.next("ready")
	s.send(obj{"op": "sub", "board": "chat", "room": "r"})
	if f := s.next("err"); f["code"] != "forbidden" {
		t.Error(f)
	}
	// It is no credential of staff either, whatever boards it is for.
	for _, kid := range []string{"k1", "of-news"} {
		e.want(401, "GET", "/v1/admin/me", e.userToken(kid, "u", "moderator"), nil)
		e.want(401, "GET", roomPath("news", "r"), e.userToken(kid, "u"), nil)
	}
}

func TestPolicy(t *testing.T) {
	e := start(t, 0)
	send := func(status int, board, token string, ev obj) {
		t.Helper()
		e.want(status, "POST", roomPath(board, "r")+"/events", token, ev)
	}

	// Without a session, or with one for another board.
	e.want(401, "GET", roomPath("chat", "r"), "", nil)
	e.want(401, "GET", roomPath("chat", "r"), "junk", nil)
	e.want(403, "GET", roomPath("chat", "r"), e.anon("news", "s"), nil)
	e.want(401, "POST", roomPath("open", "r")+"/events", "", message("x"))

	// Announcements: writers write, anyone reacts and takes it back.
	news := message("news")
	reader := e.anon("news", "s")
	send(403, "news", reader, message("x"))
	send(403, "news", e.user("news", "u"), message("x"))
	send(200, "news", e.user("news", "w", "writer"), news)
	like := related("m.reaction", news["id"], "key", "+")
	send(200, "news", reader, like)
	send(200, "news", reader, related("m.redaction", like["id"]))

	// Members only.
	out := e.want(200, "POST", "/v1/session", "", obj{"board": "members", "seed": "s"})
	if out["participant"] != nil || out["can_write"] != false {
		t.Errorf("%v", out)
	}
	send(403, "members", out["token"].(string), message("x"))
	m := message("x")
	send(200, "members", e.user("members", "u"), m)

	// One's own, unless a moderator.
	send(403, "members", e.user("members", "v"), related("m.edit", m["id"], "body", "y"))
	send(200, "members", e.user("members", "u"), related("m.edit", m["id"], "body", "y"))
	send(403, "members", e.user("members", "v", "writer"), related("m.redaction", m["id"]))
	send(200, "members", e.user("members", "v", "moderator"), related("m.redaction", m["id"]))

	e.want(401, "POST", "/v1/session", "", obj{"board": "members", "user_token": "x.y.z"})
	e.want(404, "POST", "/v1/session", "", obj{"board": "nope"})
}

func TestCORSAndCache(t *testing.T) {
	e := start(t, 0)
	get := func(board, token, origin string) (int, http.Header) {
		status, _, h := e.call("GET", roomPath(board, "r"), token, nil, "Origin", origin)
		return status, h
	}
	if st, h := get("open", "", "https://any.example"); st != 200 || h.Get("Access-Control-Allow-Origin") != "*" || h.Get("Cache-Control") != "public, max-age=2" {
		t.Error(st, h)
	}
	if st, h := get("open", e.anon("open", "s"), "https://any.example"); st != 200 || h.Get("Cache-Control") != "private, no-store" {
		t.Error(st, h)
	}
	if st, h := get("fenced", "", "https://good.example"); st != 200 || h.Get("Access-Control-Allow-Origin") != "https://good.example" {
		t.Error(st, h)
	}
	if st, h := get("fenced", "", "https://bad.example"); st != 403 || h.Get("Cache-Control") != "no-store" {
		t.Error(st, h)
	}
	if st, _, _ := e.call("POST", "/v1/session", "", obj{"board": "fenced"}, "Origin", "https://bad.example"); st != 403 {
		t.Error(st)
	}
	st, _, h := e.call("OPTIONS", roomPath("fenced", "r")+"/events", "", nil,
		"Origin", "https://good.example", "Access-Control-Request-Method", "POST")
	if st != 204 || h.Get("Access-Control-Allow-Origin") == "" {
		t.Error(st, h)
	}
}

// socket is a client that keeps what it hears.
type socket struct {
	*env
	ws *websocket.Conn
}

func (e *env) dial(header ...string) *socket {
	e.Helper()
	h := http.Header{}
	for i := 0; i < len(header); i += 2 {
		h.Set(header[i], header[i+1])
	}
	ws, _, err := websocket.Dial(e.Context(), e.url+"/v1/ws", &websocket.DialOptions{HTTPHeader: h})
	if err != nil {
		e.Fatal(err)
	}
	ws.SetReadLimit(1 << 20)
	e.Cleanup(func() { ws.CloseNow() })
	return &socket{env: e, ws: ws}
}

func (s *socket) send(o obj) {
	s.Helper()
	b, _ := json.Marshal(o)
	if err := s.ws.Write(s.Context(), websocket.MessageText, b); err != nil {
		s.Fatal(err)
	}
}

// next waits for a frame of one of the ops and drops those before it.
func (s *socket) next(ops ...string) obj {
	s.Helper()
	ctx, cancel := context.WithTimeout(s.Context(), 10*time.Second)
	defer cancel()
	for {
		_, raw, err := s.ws.Read(ctx)
		if err != nil {
			s.Fatalf("waiting for %s: %v", strings.Join(ops, " or "), err)
		}
		var o obj
		if err := json.Unmarshal(raw, &o); err != nil {
			s.Fatal(err)
		}
		if op, _ := o["op"].(string); slices.Contains(ops, op) {
			return o
		}
	}
}

func (s *socket) closed() {
	s.Helper()
	ctx, cancel := context.WithTimeout(s.Context(), 10*time.Second)
	defer cancel()
	for {
		if _, _, err := s.ws.Read(ctx); err != nil {
			if ctx.Err() != nil {
				s.Fatal("still open")
			}
			return
		}
	}
}

func (e *env) join(token, board, room string) *socket {
	e.Helper()
	s := e.dial()
	s.send(obj{"op": "hello", "token": token})
	s.next("ready")
	s.send(obj{"op": "sub", "ref": "s", "board": board, "room": room})
	s.next("sub")
	return s
}

func TestSocketEndToEnd(t *testing.T) {
	e := start(t, 0)
	a := e.join(e.anon("chat", "a"), "chat", "r")
	bToken := e.anon("chat", "b")
	b := e.join(bToken, "chat", "r")

	say := func(body string) float64 {
		t.Helper()
		m := message(body)
		a.send(obj{"op": "send", "ref": body, "board": "chat", "room": "r", "event": m})
		ack := a.next("ack")
		if ack["ref"] != body || ack["event"].(obj)["id"] != m["id"] {
			t.Fatalf("ack %v", ack)
		}
		return ack["event"].(obj)["seq"].(float64)
	}
	say("1")
	if ev := b.next("event"); ev["room"] != "r" || ev["event"].(obj)["body"] != "1" {
		t.Fatalf("%v", ev)
	}

	// Two events get lost between the processes; the third tells.
	e.bus.mu.Lock()
	e.bus.lose = 2
	e.bus.mu.Unlock()
	say("2")
	say("3")
	say("4")
	got := b.next("event")["event"].(obj)
	if got["seq"] != 4.0 {
		t.Fatalf("%v", got)
	}
	es := e.want(200, "GET", roomPath("chat", "r")+"/events?view=log&after=1&limit=2", bToken, nil)["events"].([]any)
	if len(es) != 2 || es[0].(obj)["body"] != "2" || es[1].(obj)["body"] != "3" {
		t.Fatalf("the gap: %v", es)
	}

	// What comes in over HTTP is heard on sockets, too.
	e.want(200, "POST", roomPath("chat", "r")+"/events", bToken, message("5"))
	if ev := b.next("event")["event"].(obj); ev["body"] != "5" {
		t.Fatalf("%v", ev)
	}

	// Typing goes to the others only.
	a.send(obj{"op": "typing", "board": "chat", "room": "r", "on": true})
	if ty := b.next("typing"); ty["on"] != true || ty["participant"].(obj)["kind"] != "anon" {
		t.Errorf("%v", ty)
	}
	a.send(obj{"op": "ping"})
	for {
		_, raw, err := a.ws.Read(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(raw, []byte(`"op":"typing"`)) {
			t.Error("heard itself typing")
		}
		if bytes.Contains(raw, []byte(`"pong"`)) {
			break
		}
	}

	b.send(obj{"op": "read", "board": "chat", "room": "r", "seq": 4})
	b.send(obj{"op": "unsub", "board": "chat", "room": "r"})
	b.send(obj{"op": "ping"})
	b.next("pong")
	// Its own first message, the fifth, put its position there already.
	if out := e.want(200, "GET", roomPath("chat", "r"), bToken, nil); out["read_seq"] != 5.0 {
		t.Errorf("%v", out)
	}
	for a.next("presence")["count"] != 1.0 {
	}
}

func TestSocketAcrossProcesses(t *testing.T) {
	one := start(t, 0)
	two := startWith(t, 0, one.tenant, one.bus)
	a := one.join(one.anon("chat", "a"), "chat", "r")
	b := two.join(two.anon("chat", "b"), "chat", "r")
	for a.next("presence")["count"] != 2.0 {
	}
	a.send(obj{"op": "send", "board": "chat", "room": "r", "event": message("over")})
	if ev := b.next("event")["event"].(obj); ev["body"] != "over" {
		t.Errorf("%v", ev)
	}
	b.ws.CloseNow()
	for a.next("presence")["count"] != 1.0 {
	}
}

func TestSocketRefusals(t *testing.T) {
	e := start(t, 0)
	code := func(s *socket) any { t.Helper(); return s.next("err")["code"] }

	s := e.dial()
	s.send(obj{"op": "ping"})
	if c := code(s); c != "unauthenticated" {
		t.Error(c)
	}
	s.closed()

	s = e.dial("Origin", "https://bad.example")
	s.send(obj{"op": "hello", "token": e.anon("fenced", "s")})
	if c := code(s); c != "forbidden" {
		t.Error(c)
	}
	s.closed()

	token := e.anon("chat", "s")
	s = e.join(token, "chat", "0")
	s.send(obj{"op": "sub", "ref": 7, "board": "open", "room": "r"})
	if er := s.next("err"); er["code"] != "forbidden" || er["ref"] != 7.0 {
		t.Error(er)
	}
	s.send(obj{"op": "hello", "token": e.anon("open", "s")})
	if c := code(s); c != "forbidden" {
		t.Error(c)
	}
	s.send(obj{"op": "dance"})
	if c := code(s); c != "invalid" {
		t.Error(c)
	}
	for i := 1; i < maxSubs; i++ {
		s.send(obj{"op": "sub", "board": "chat", "room": fmt.Sprint(i)})
		s.next("sub")
	}
	s.send(obj{"op": "sub", "board": "chat", "room": "one more"})
	if c := code(s); c != "too_large" {
		t.Error(c)
	}
	// A renewal may bring somebody else.
	s.send(obj{"op": "hello", "token": e.user("chat", "u")})
	if p := s.next("ready")["participant"].(obj); p["kind"] != "user" {
		t.Error(p)
	}
}

func TestSocketExpiresUnlessRenewed(t *testing.T) {
	e := start(t, 4*time.Second) // of which cutting to whole seconds takes up to one
	stays, goes := e.join(e.anon("chat", "a"), "chat", "r"), e.join(e.anon("chat", "b"), "chat", "r")
	time.Sleep(2 * time.Second)
	stays.send(obj{"op": "hello", "token": e.anon("chat", "a")})
	stays.next("ready")
	if c := goes.next("bye")["code"]; c != "expired" {
		t.Error(c)
	}
	goes.closed()
	stays.send(obj{"op": "ping"})
	stays.next("pong")
}

func TestSocketShutdown(t *testing.T) {
	e := start(t, 0)
	s := e.join(e.anon("chat", "a"), "chat", "r")
	done := make(chan error)
	go func() { done <- e.api.Shutdown(t.Context()) }()
	if c := s.next("bye")["code"]; c != "shutdown" {
		t.Error(c)
	}
	s.closed()
	if err := <-done; err != nil {
		t.Error(err)
	}
}

// holdRoom keeps what is sent to the room r of chat waiting for the database, until release.
func (e *env) holdRoom() (release func()) {
	e.Helper()
	db, err := pgxpool.New(e.Context(), os.Getenv("FLUX_TEST_DATABASE_URL"))
	if err != nil {
		e.Fatal(err)
	}
	e.Cleanup(db.Close)
	tx, err := db.Begin(e.Context())
	if err != nil {
		e.Fatal(err)
	}
	release = sync.OnceFunc(func() {
		if err := tx.Rollback(context.Background()); err != nil {
			e.Error(err)
		}
	})
	e.Cleanup(release) // waits for one that is under way
	if _, err := tx.Exec(e.Context(), `SELECT 1 FROM rooms WHERE tenant = $1 AND board = 'chat' AND key = 'r' FOR UPDATE`, e.tenant); err != nil {
		e.Fatal(err)
	}
	return release
}

// What was taken before the end is stored and answered, and what comes after is neither.
func TestSocketShutdownAnswersSends(t *testing.T) {
	e := start(t, 0)
	token := e.anon("chat", "a")
	e.post("chat", "r", token, "makes the room")
	s := e.join(token, "chat", "r")
	release := e.holdRoom()

	before, after := message("before"), message("after")
	s.send(obj{"op": "send", "ref": "1", "board": "chat", "room": "r", "event": before})
	time.Sleep(200 * time.Millisecond) // it waits for the room now
	done := make(chan error, 1)
	go func() { done <- e.api.Shutdown(t.Context()) }()
	time.Sleep(100 * time.Millisecond)
	s.send(obj{"op": "send", "ref": "2", "board": "chat", "room": "r", "event": after})
	time.Sleep(100 * time.Millisecond)
	release()
	if ack := s.next("ack"); ack["ref"] != "1" {
		t.Error(ack)
	}
	if c := s.next("bye")["code"]; c != "shutdown" {
		t.Error(c)
	}
	if err := <-done; err != nil {
		t.Error(err)
	}
	if n := e.scalar(`SELECT count(*) FROM events WHERE id IN ($1, $2)`, before["id"], after["id"]); n != 1 {
		t.Errorf("%d of the two are stored", n)
	}
}

// A pong is read only after the frames before it, which wait for the database.
func TestSocketSlowDatabase(t *testing.T) {
	e := start(t, 0)
	e.api.pingInterval, e.api.pongTimeout = 200*time.Millisecond, 200*time.Millisecond // nobody has called yet
	token := e.anon("chat", "a")
	e.post("chat", "r", token, "makes the room")
	s := e.join(token, "chat", "r")
	release := e.holdRoom()
	for _, ref := range []string{"1", "2", "3"} {
		s.send(obj{"op": "send", "ref": ref, "board": "chat", "room": "r", "event": message(ref)})
	}
	s.send(obj{"op": "sub", "ref": "4", "board": "chat", "room": "other"})
	time.AfterFunc(2*time.Second, release) // while the client reads, and so answers the pings
	for _, ref := range []string{"1", "2", "3"} {
		if ack := s.next("ack", "err"); ack["op"] != "ack" || ack["ref"] != ref {
			t.Error(ack)
		}
	}
	if sub := s.next("sub", "err"); sub["ref"] != "4" {
		t.Error(sub)
	}
	s.send(obj{"op": "ping"})
	s.next("pong")
}

// Who answers no ping is let go, and so is who sent something before: once that is done.
func TestSocketVanished(t *testing.T) {
	e := start(t, 0)
	e.api.pingInterval, e.api.pongTimeout = 200*time.Millisecond, 200*time.Millisecond // nobody has called yet
	token := e.anon("chat", "a")
	e.post("chat", "r", token, "makes the room")
	sockets := func() int {
		e.api.hub.mu.Lock()
		defer e.api.hub.mu.Unlock()
		return len(e.api.hub.conns)
	}
	gone := func() {
		t.Helper()
		for end := time.Now().Add(5 * time.Second); sockets() > 0; time.Sleep(10 * time.Millisecond) {
			if time.Now().After(end) {
				t.Fatal("it is still there")
			}
		}
	}

	e.join(token, "chat", "r") // the client answers pings only while it reads
	gone()

	s := e.join(token, "chat", "r")
	release := e.holdRoom()
	s.send(obj{"op": "send", "board": "chat", "room": "r", "event": message("last")})
	time.Sleep(time.Second)
	if sockets() != 1 {
		t.Error("it is gone before its frame is done")
	}
	release()
	gone()
}

func TestSocketSlow(t *testing.T) {
	e := start(t, 0)
	token := e.anon("chat", "a")
	slow := e.join(token, "chat", "r")
	// The kernel's buffers take a good part before any frame waits.
	big := obj{"id": "", "type": "a.b", "content": strings.Repeat("x", 60<<10)}
	k := store.RoomKey{Tenant: e.tenant, Board: "chat", Room: "r"}
	frame, _ := json.Marshal(big)
	for range 2000 {
		e.api.hub.publish(t.Context(), subject(k), signal{Kind: signalEvent}, frame)
	}
	if c := slow.next("bye")["code"]; c != "slow" {
		t.Error(c)
	}
	slow.closed()
}

// TestSentAgain is what a client counts on that sends a message again since it does not know
// whether the first try arrived, maybe days later: see "Unsent messages" in sdk/README.md.
func TestSentAgain(t *testing.T) {
	e := startAdmin(t)
	ann, bob := e.anon("chat", "ann"), e.anon("chat", "bob")
	r := roomPath("chat", "r")
	again := func(m obj) obj {
		t.Helper()
		out := e.want(200, "POST", r+"/events", ann, m)
		if out["duplicate"] != true {
			t.Errorf("stored twice: %v", out)
		}
		return out["event"].(obj)
	}

	m := message("first")
	e.want(200, "POST", r+"/events", ann, m)
	other := message("second")
	other["id"] = m["id"]
	if ev := again(other); ev["body"] != "first" || ev["seq"] != 1.0 {
		t.Errorf("other content: %v", ev)
	}
	if er := e.want(409, "POST", r+"/events", bob, m)["error"].(obj); er["code"] != "already" || er["event_id"] != nil {
		t.Errorf("another participant: %v", er)
	}
	if out := e.want(200, "POST", roomPath("chat", "other")+"/events", ann, m); out["duplicate"] != false {
		t.Errorf("another room: %v", out)
	}

	e.want(200, "POST", r+"/events", ann, related("m.edit", m["id"], "body", "edited"))
	if ev := again(m); ev["body"] != "edited" {
		t.Errorf("edited: %v", ev)
	}
	e.want(200, "POST", r+"/events", ann, related("m.redaction", m["id"]))
	if ev := again(m); ev["redacted"] != true || ev["body"] != nil || ev["seq"] != 1.0 {
		t.Errorf("redacted: %v", ev)
	}

	// Who may not write now is not told that it was stored.
	e.want(200, "PATCH", adminRoom("chat", "r"), e.mod, obj{"closed": true})
	if er := e.want(403, "POST", r+"/events", ann, m)["error"].(obj); er["code"] != "forbidden" {
		t.Errorf("a closed room: %v", er)
	}

	// What staff rejected is not put into the queue again.
	ann = e.anon("careful", "ann")
	r = roomPath("careful", "r")
	m = message("please")
	e.want(200, "POST", r+"/events", ann, m)
	e.want(200, "POST", e.of(e.a, "/held/reject"), e.mod, obj{"ids": []any{e.queue("")[0].(obj)["id"]}})
	if ev := again(m); ev["redacted"] != true || ev["held"] != true || ev["seq"] != 0.0 || ev["body"] != nil {
		t.Errorf("rejected: %v", ev)
	}
	if len(e.queue("")) != 0 {
		t.Error("it waits again")
	}
}

// TestSentAgainUnheld is of what waited for staff, or was rejected, and is sent again when
// the same message would not be held any more: it stays what it was.
func TestSentAgainUnheld(t *testing.T) {
	e := startAdmin(t)
	r := roomPath("chat", "r")
	ann, bob := e.anon("chat", "ann"), e.anon("chat", "bob")
	hold := func(mode string) {
		t.Helper()
		e.want(200, "PATCH", adminRoom("chat", "r"), e.admin, obj{"moderation": mode})
	}
	root := message("root")
	e.want(200, "POST", r+"/events", ann, root)

	hold("hold_all")
	waits, rejected := message("waits"), message("rejected")
	edit := related("m.edit", root["id"], "body", "rejected as well")
	reply := message("a rejected reply")
	reply["thread"] = root["id"]
	refused := []obj{rejected, edit, reply}
	for _, m := range append([]obj{waits}, refused...) {
		if ev := e.want(200, "POST", r+"/events", ann, m)["event"].(obj); ev["held"] != true {
			t.Fatalf("it does not wait: %v", ev)
		}
	}
	queue := e.queue("")
	var ids []any
	for _, h := range queue[1:] {
		ids = append(ids, h.(obj)["id"])
	}
	e.want(200, "POST", e.of(e.a, "/held/reject"), e.mod, obj{"ids": ids})
	hold("none")

	again := func(m obj) obj {
		t.Helper()
		out := e.want(200, "POST", r+"/events", ann, m)
		if out["duplicate"] != true {
			t.Errorf("taken for a new one: %v", out)
		}
		return out["event"].(obj)
	}
	for _, m := range refused {
		if ev := again(m); ev["held"] != true || ev["seq"] != 0.0 || ev["redacted"] != true || ev["body"] != nil {
			t.Errorf("rejected: %v", ev)
		}
	}
	if ev := again(waits); ev["held"] != true || ev["seq"] != 0.0 || ev["redacted"] != false || ev["body"] != "waits" {
		t.Errorf("it waits: %v", ev)
	}
	if er := e.want(409, "POST", r+"/events", bob, waits)["error"].(obj); er["code"] != "already" {
		t.Errorf("another participant: %v", er)
	}
	if out := e.want(200, "POST", roomPath("chat", "other")+"/events", ann, waits); out["duplicate"] != false {
		t.Errorf("another room: %v", out)
	}
	// Nothing of it is left in the room, on what it is about neither.
	es := e.events("chat", "r", ann, "view=log")
	if len(es) != 1 {
		t.Errorf("in the log: %v", es)
	}
	if ev := es[0].(obj); ev["body"] != "root" || ev["edited_seq"] != nil || ev["reply_count"] != 0.0 {
		t.Errorf("the root: %v", ev)
	}

	// Staff still decide, and then it is there once.
	if q := e.queue(""); len(q) != 1 {
		t.Fatalf("the queue: %v", q)
	}
	e.want(200, "POST", e.of(e.a, "/held/approve"), e.mod, obj{"ids": []any{queue[0].(obj)["id"]}})
	if ev := again(waits); ev["held"] != nil || ev["seq"] != 2.0 {
		t.Errorf("approved: %v", ev)
	}
	if es := e.events("chat", "r", ann, "view=log"); len(es) != 2 {
		t.Errorf("in the log: %v", es)
	}

	// What a shadow ban kept from the others is kept from them after it, too.
	id, sly := e.whoami("chat", "sly")
	ban := e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": id, "kind": "shadow", "board": "chat"})
	m := message("unseen")
	e.want(200, "POST", r+"/events", sly, m)
	e.want(204, "DELETE", e.of(e.a, "/bans/"+strconv.Itoa(int(ban["id"].(float64)))), e.mod, nil)
	if out := e.want(200, "POST", r+"/events", sly, m); out["duplicate"] != true {
		t.Errorf("a shadow: %v", out)
	}
	if es := e.events("chat", "r", bob, "view=log"); len(es) != 2 {
		t.Errorf("bob sees: %v", es)
	}
}
