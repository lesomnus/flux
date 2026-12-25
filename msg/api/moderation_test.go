package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/text/unicode/norm"

	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/msg/webhook"
)

// exec changes the database behind the server's back.
func (e *env) exec(sql string, args ...any) {
	e.Helper()
	conn, err := pgxpool.New(e.Context(), os.Getenv("FLUX_TEST_DATABASE_URL"))
	if err == nil {
		defer conn.Close()
		_, err = conn.Exec(e.Context(), sql, args...)
	}
	if err != nil {
		e.Fatal(err)
	}
}

// query reads one value from there.
func (e *env) query(to any, sql string, args ...any) {
	e.Helper()
	conn, err := pgxpool.New(e.Context(), os.Getenv("FLUX_TEST_DATABASE_URL"))
	if err == nil {
		defer conn.Close()
		err = conn.QueryRow(e.Context(), sql, args...).Scan(to)
	}
	if err != nil {
		e.Fatal(err)
	}
}

func list(out obj, name string) []any { return out[name].([]any) }

func (e *env) events(board, room, token, query string) []any {
	e.Helper()
	return list(e.want(200, "GET", roomPath(board, room)+"/events?"+query, token, nil), "events")
}

func (e *env) heldBy(board, room, token string) []any {
	e.Helper()
	return list(e.want(200, "GET", roomPath(board, room)+"/held", token, nil), "events")
}

func (e *adminEnv) queue(query string) []any {
	e.Helper()
	return list(e.want(200, "GET", e.of(e.a, "/held?"+query), e.mod, nil), "held")
}

func TestHoldAll(t *testing.T) {
	e := startAdmin(t)
	ann, bob := e.anon("careful", "ann"), e.anon("careful", "bob")
	r := roomPath("careful", "r")
	sock := e.join(bob, "careful", "r")
	mine := e.join(ann, "careful", "r")

	// Over HTTP and over a socket: acknowledged, without a seq.
	m := message("하나")
	out := e.want(200, "POST", r+"/events", ann, m)
	if ev := out["event"].(obj); ev["held"] != true || ev["seq"] != 0.0 || ev["body"] != "하나" || out["duplicate"] != false {
		t.Fatal(out)
	}
	if out := e.want(200, "POST", r+"/events", ann, m); out["duplicate"] != true || out["event"].(obj)["held"] != true {
		t.Error(out)
	}
	e.want(409, "POST", r+"/events", bob, m)
	two := message("둘")
	mine.send(obj{"op": "send", "ref": 1, "board": "careful", "room": "r", "event": two})
	if ack := mine.next("ack"); ack["event"].(obj)["held"] != true {
		t.Error(ack)
	}

	// The sender and staff see them, and nobody else.
	if got := e.heldBy("careful", "r", ann); len(got) != 2 || got[0].(obj)["body"] != "둘" {
		t.Error(got)
	}
	e.want(401, "GET", r+"/held", "", nil)
	for _, token := range []string{"", bob, ann} {
		if len(e.events("careful", "r", token, "view=log")) != 0 || len(e.events("careful", "r", token, "")) != 0 {
			t.Error("a held message is in the log")
		}
	}
	if len(e.heldBy("careful", "r", bob)) != 0 {
		t.Error("bob sees what ann has waiting")
	}

	// Staff approve one: it is an event like any other from then on.
	q := e.queue("board=careful&room=r")
	if len(q) != 2 || q[0].(obj)["cause"] != "policy" || q[0].(obj)["event"].(obj)["body"] != "하나" {
		t.Fatal(q)
	}
	res := list(e.want(200, "POST", e.of(e.a, "/held/approve"), e.mod, obj{"ids": []any{q[0].(obj)["id"], 1 << 40}}), "results")
	if ev := res[0].(obj)["event"].(obj); ev["seq"] != 1.0 || ev["held"] != nil {
		t.Error(res)
	}
	if res[1].(obj)["error"].(obj)["code"] != "not_found" {
		t.Error(res)
	}
	// The first event that a socket hears is this one: nothing told of the other.
	for _, s := range []*socket{sock, mine} {
		if ev := s.next("event")["event"].(obj); ev["id"] != m["id"] || ev["seq"] != 1.0 || ev["body"] != "하나" {
			t.Error(ev)
		}
	}
	if out := e.want(200, "POST", r+"/events", ann, m); out["duplicate"] != true || out["event"].(obj)["seq"] != 1.0 {
		t.Error(out)
	}

	// And reject the other: only its sender finds out, and not what it said.
	e.want(200, "POST", e.of(e.a, "/held/reject"), e.mod, obj{"ids": []any{q[1].(obj)["id"]}, "reason": "no"})
	got := e.heldBy("careful", "r", ann)
	if len(got) != 1 || got[0].(obj)["redacted"] != true || got[0].(obj)["body"] != nil {
		t.Error(got)
	}
	if len(e.queue("")) != 0 {
		t.Error("still waiting")
	}

	// An edit waits as well, or it would be a way around.
	edit := related("m.edit", m["id"], "body", "나쁜 말")
	if ev := e.want(200, "POST", r+"/events", ann, edit)["event"].(obj); ev["held"] != true {
		t.Error(ev)
	}
	e.want(403, "POST", r+"/events", bob, related("m.edit", m["id"], "body", "x"))
	if es := e.events("careful", "r", bob, ""); es[0].(obj)["body"] != "하나" {
		t.Error(es)
	}
	// Its sender takes it back.
	if ev := e.want(200, "POST", r+"/events", ann, related("m.redaction", edit["id"]))["event"].(obj); ev["seq"] != 0.0 {
		t.Error(ev)
	}
	if len(e.queue("")) != 0 {
		t.Error("the edit still waits")
	}

	// Reactions do not wait, nor do those with a role.
	e.want(200, "POST", r+"/events", bob, related("m.reaction", m["id"], "key", "👍"))
	if ev := e.want(200, "POST", r+"/events", e.user("careful", "w", "writer"), message("x"))["event"].(obj); ev["seq"] != 3.0 {
		t.Error(ev)
	}
	e.want(400, "POST", r+"/events", ann, related("m.release", m["id"]))

	// A room may differ from its board.
	e.want(403, "PATCH", adminRoom("careful", "free"), e.mod, obj{"moderation": "none"})
	e.want(400, "PATCH", adminRoom("careful", "free"), e.admin, obj{"moderation": "x"})
	if v := e.want(200, "PATCH", adminRoom("careful", "free"), e.admin, obj{"moderation": "none"}); v["moderation"] != "none" {
		t.Error(v)
	}
	if v := e.want(200, "GET", roomPath("careful", "free"), ann, nil); v["moderation"] != "none" {
		t.Error(v)
	}
	if ev := e.want(200, "POST", roomPath("careful", "free")+"/events", ann, message("x"))["event"].(obj); ev["seq"] != 1.0 {
		t.Error(ev)
	}
	if v := e.want(200, "PATCH", adminRoom("careful", "free"), e.admin, obj{"moderation": nil}); v["moderation"] != nil || v["effective"].(obj)["moderation"] != "hold_all" {
		t.Error(v)
	}
}

func TestHoldSome(t *testing.T) {
	e := startAdmin(t)
	held := func(board, token, body string) bool {
		t.Helper()
		return e.want(200, "POST", roomPath(board, "r")+"/events", token, message(body))["event"].(obj)["held"] == true
	}
	if !held("quiet", e.anon("quiet", "a"), "x") || held("quiet", e.user("quiet", "u"), "x") {
		t.Error("hold_anonymous")
	}
	a := e.anon("rough", "a")
	if held("rough", a, "안녕") || !held("rough", a, "여기 www.example.kr 로") {
		t.Error("hold_links")
	}
	if q := e.queue("board=rough"); len(q) != 1 || q[0].(obj)["cause"] != "links" {
		t.Error(q)
	}
	if er := e.reason("rough", a, "http://a.example http://b.example c.com"); er != "too_many_links" {
		t.Error(er)
	}

	// The same thing twice and not again, but a retry is no repetition.
	m := message("사세요!")
	e.want(200, "POST", roomPath("rough", "r")+"/events", a, m)
	e.want(200, "POST", roomPath("rough", "r")+"/events", a, message(norm.NFD.String("사세요!")))
	if er := e.reason("rough", a, "사세요!"); er != "repeated" {
		t.Error(er)
	}
	if out := e.want(200, "POST", roomPath("rough", "r")+"/events", a, m); out["duplicate"] != true {
		t.Error(out)
	}
	e.post("rough", "r", e.anon("rough", "b"), "사세요!")

	// One participant has so many waiting and no more.
	for i := range 19 {
		held("quiet", e.anon("quiet", "a"), strconv.Itoa(i))
	}
	st, out, h := e.call("POST", roomPath("quiet", "r")+"/events", e.anon("quiet", "a"), message("x"))
	if st != 429 || h.Get("Retry-After") == "" {
		t.Error(st, out)
	}
}

// reason sends a message that is refused for its text.
func (e *env) reason(board, token, body string) any {
	e.Helper()
	return e.want(400, "POST", roomPath(board, "r")+"/events", token, message(body))["error"].(obj)["reason"]
}

func TestFilters(t *testing.T) {
	e := startAdmin(t)
	f := "/v1/admin/boards/chat/filters"
	a := e.anon("chat", "a")
	send := func(m obj) obj {
		t.Helper()
		return e.want(200, "POST", roomPath("chat", "r")+"/events", a, m)["event"].(obj)
	}
	send(message("바보")) // the empty list is remembered, and then forgotten
	e.want(200, "POST", f, e.mod, obj{"patterns": []string{"바보", "바보", "dar*n"}, "action": "mask"})
	e.want(200, "POST", f, e.mod, obj{"patterns": []string{"광고"}, "action": "hold"})
	e.want(200, "POST", f, e.mod, obj{"patterns": []string{"카지노"}, "action": "reject"})
	for _, body := range []obj{
		{"patterns": []string{}, "action": "mask"}, {"patterns": []string{"x"}, "action": "x"}, {"patterns": []string{"*"}, "action": "mask"},
	} {
		e.want(400, "POST", f, e.mod, body)
	}
	many := make([]string, 499)
	for i := range many {
		many[i] = "낱말" + strconv.Itoa(i)
	}
	e.want(413, "POST", f, e.mod, obj{"patterns": many, "action": "mask"})
	all := list(e.want(200, "GET", f, e.mod, nil), "filters")
	if len(all) != 4 {
		t.Fatal(all)
	}

	m := message("이 " + norm.NFD.String("바보") + " Darn")
	if ev := send(m); ev["body"] != "이 **** ****" || ev["held"] != nil {
		t.Error(ev)
	}
	if ev := send(related("m.edit", m["id"], "body", "바보!")); ev["body"] != "**!" {
		t.Error(ev)
	}
	if ev := send(message("광고 바보")); ev["held"] != true || ev["body"] != "광고 **" {
		t.Error(ev)
	}
	if ev := send(obj{"id": uuid.NewString(), "type": "m.message", "content": obj{"a": []any{"광고"}}}); ev["held"] != true {
		t.Error(ev)
	}
	if q := e.queue("board=chat"); len(q) != 2 || q[0].(obj)["cause"] != "filter" {
		t.Error(q)
	}
	if er := e.reason("chat", a, "카\u200b지노"); er != "blocked_word" {
		t.Error(er)
	}
	like := e.want(400, "POST", roomPath("chat", "r")+"/events", a, related("m.reaction", m["id"], "key", "바보"))
	if like["error"].(obj)["reason"] != "blocked_word" {
		t.Error(like)
	}
	// Staff trust writers, and the site its users' names.
	e.post("chat", "r", e.user("chat", "카지노", "writer"), "카지노")
	e.post("chat", "r", e.user("chat", "카지노"), "안녕")
	named := e.want(200, "POST", "/v1/session", "", obj{"board": "chat", "seed": "n", "name": "왕바보"})["token"].(string)
	if ev := e.want(200, "POST", roomPath("chat", "r")+"/events", named, message("안녕"))["event"].(obj); ev["sender"].(obj)["name"] != "왕**" {
		t.Error(ev)
	}

	for _, v := range all {
		e.want(204, "DELETE", f+"/"+strconv.FormatFloat(v.(obj)["id"].(float64), 'f', 0, 64), e.mod, nil)
	}
	if ev := send(message("바보 카지노")); ev["body"] != "바보 카지노" {
		t.Error(ev)
	}
}

func TestReports(t *testing.T) {
	e := startAdmin(t)
	author, a, b := e.anon("rough", "author"), e.anon("rough", "a"), e.anon("rough", "b")
	r := roomPath("rough", "r")
	sock := e.join(a, "rough", "r")
	id := e.post("rough", "r", author, "나쁜 말")
	edit := related("m.edit", id, "body", "더 나쁜 말")
	e.want(200, "POST", r+"/events", author, edit)

	report := func(status int, token, id string) obj {
		t.Helper()
		return e.want(status, "POST", r+"/events/"+id+"/report", token, obj{"reason": "욕설"})
	}
	report(200, a, id)
	report(409, a, id)
	report(400, author, id)
	report(400, a, edit["id"].(string))
	report(404, a, uuid.NewString())
	report(401, "", id)
	if es := e.events("rough", "r", "", ""); es[0].(obj)["body"] != "더 나쁜 말" {
		t.Error("hidden by one report")
	}
	report(200, b, id)

	// Two hide it, its edit included, from all but its sender and staff.
	for ev := (obj)(nil); ev["type"] != "m.hold"; {
		ev = sock.next("event")["event"].(obj)
		if ev["type"] == "m.hold" && (ev["target"] != id || ev["sender"].(obj)["kind"] != "staff" || ev["body"] != nil) {
			t.Error(ev)
		}
	}
	shows := func(token string, want any) {
		t.Helper()
		for _, q := range []string{"view=messages", "view=log&limit=2", "order=top"} {
			for _, v := range e.events("rough", "r", token, q) {
				if ev := v.(obj); ev["body"] != want || (ev["held"] == true) != (want == nil || token == author) {
					t.Errorf("%s: %v", q, ev)
				}
			}
		}
	}
	shows("", nil)
	shows(a, nil)
	shows(author, "더 나쁜 말")
	if es := list(e.want(200, "GET", adminRoom("rough", "r")+"/events", e.mod, nil), "events"); es[0].(obj)["body"] != "더 나쁜 말" {
		t.Error(es)
	}
	e.want(403, "POST", r+"/events", author, related("m.edit", id, "body", "피하기"))

	rs := list(e.want(200, "GET", e.of(e.a, "/reports?board=rough&room=r"), e.mod, nil), "reports")
	if len(rs) != 1 {
		t.Fatal(rs)
	}
	if v := rs[0].(obj); v["count"] != 2.0 || len(v["reports"].([]any)) != 2 || v["event"].(obj)["id"] != id ||
		v["reports"].([]any)[0].(obj)["reason"] != "욕설" {
		t.Error(v)
	}

	// Staff find nothing wrong with it: it is back, and those reports count no more.
	dismiss := adminRoom("rough", "r") + "/events/" + id + "/dismiss"
	if out := e.want(200, "POST", dismiss, e.mod, obj{"reason": "fine"}); out["event"].(obj)["type"] != "m.release" {
		t.Error(out)
	}
	if ev := sock.next("event")["event"].(obj); ev["type"] != "m.release" || ev["target"] != id {
		t.Error(ev)
	}
	shows("", "더 나쁜 말")
	e.want(409, "POST", dismiss, e.mod, nil)
	report(409, a, id)
	report(200, e.anon("rough", "c"), id)
	shows(a, "더 나쁜 말")

	// Or they redact it, which resolves the reports.
	e.want(200, "POST", adminRoom("rough", "r")+"/events/"+id+"/redact", e.mod, nil)
	if rs := list(e.want(200, "GET", e.of(e.a, "/reports"), e.mod, nil), "reports"); len(rs) != 0 {
		t.Error(rs)
	}
	report(400, b, id)

	// Who may report is the board's say.
	id = e.post("quiet", "r", e.user("quiet", "u"), "x")
	q := roomPath("quiet", "r") + "/events/" + id + "/report"
	e.want(403, "POST", q, e.anon("quiet", "a"), nil)
	e.want(200, "POST", q, e.user("quiet", "v"), nil)

	// And there is an end to it.
	limited := false
	for i := range 11 {
		id := e.post("rough", "flood", author, strconv.Itoa(i))
		st, _, _ := e.call("POST", roomPath("rough", "flood")+"/events/"+id+"/report", e.anon("rough", "d"), nil)
		limited = limited || st == 429
	}
	if !limited {
		t.Error("reports without end")
	}
}

func TestReportsPaged(t *testing.T) {
	e := startAdmin(t)
	a, b := e.anon("chat", "a"), e.anon("chat", "b")
	for i := range 5 {
		id := e.post("chat", "r", a, strconv.Itoa(i))
		e.want(200, "POST", roomPath("chat", "r")+"/events/"+id+"/report", b, nil)
	}
	got, cursor := "", ""
	for {
		out := e.want(200, "GET", e.of(e.a, "/reports?limit=2&cursor="+cursor), e.mod, nil)
		for _, v := range list(out, "reports") {
			got += v.(obj)["event"].(obj)["body"].(string)
		}
		if out["next"] == nil {
			break
		}
		cursor = out["next"].(string)
	}
	if got != "43210" {
		t.Error(got)
	}
	if err := e.api.Store.Tidy(t.Context()); err != nil {
		t.Error(err)
	}
	if got := list(e.want(200, "GET", e.of(e.a, "/reports"), e.mod, nil), "reports"); len(got) != 5 {
		t.Error("open reports were tidied away")
	}
}

// receiver is a tenant's server.
type receiver struct {
	*httptest.Server
	mu     sync.Mutex
	fail   int // so many answers to come
	got    []obj
	failed []string // ids
	bad    []string
}

func receive(t *testing.T, secret string) *receiver {
	r := &receiver{}
	r.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		body, _ := io.ReadAll(q.Body)
		var o obj
		json.Unmarshal(body, &o)
		r.mu.Lock()
		defer r.mu.Unlock()
		if q.Header.Get("Flux-Signature") != "v1="+webhook.Sign(secret, q.Header.Get("Flux-Timestamp"), body) ||
			q.Header.Get("Flux-Delivery") != o["id"] || q.Header.Get("Flux-Kind") != o["kind"] {
			r.bad = append(r.bad, string(body))
		}
		if r.fail > 0 {
			r.fail--
			r.failed = append(r.failed, o["id"].(string))
			w.WriteHeader(500)
			return
		}
		r.got = append(r.got, o)
	}))
	t.Cleanup(r.Close)
	return r
}

// wait answers the n-th delivery that was taken.
func (r *receiver) wait(t *testing.T, n int) obj {
	t.Helper()
	for range 200 {
		r.mu.Lock()
		if len(r.bad) > 0 {
			t.Fatal("bad signature or headers", r.bad)
		}
		if len(r.got) >= n {
			defer r.mu.Unlock()
			return r.got[n-1]
		}
		r.mu.Unlock()
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("delivery %d did not come", n)
	return nil
}

func (e *adminEnv) runWebhooks() {
	e.api.Webhooks = webhook.New(webhook.Config{
		Store: e.api.Store, Log: e.api.Log, Private: true, Retries: []time.Duration{time.Millisecond, time.Millisecond},
	})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); e.api.Webhooks.Run(ctx) }()
	e.Cleanup(func() { cancel(); <-done })
}

func TestWebhooks(t *testing.T) {
	e := startAdmin(t)
	e.runWebhooks()
	hooks := e.of(e.a, "/webhooks")
	rec := receive(t, "0123456789abcdef")
	add := func(status int, body obj) obj { t.Helper(); return e.want(status, "POST", hooks, e.admin, body) }
	all := append([]string(nil), webhook.Kinds...)
	hook := add(200, obj{"url": rec.URL, "secret": "0123456789abcdef", "kinds": all})
	if hook["secret"] != "0123456789abcdef" || hook["board"] != nil {
		t.Error(hook)
	}
	add(400, obj{"url": "ftp://x", "kinds": all})
	add(400, obj{"url": rec.URL, "kinds": []string{"x"}})
	add(400, obj{"url": rec.URL, "kinds": all, "secret": "short"})
	add(404, obj{"url": rec.URL, "kinds": all, "board": "theirs"})
	other := receive(t, "")
	made := add(200, obj{"url": other.URL, "kinds": all, "board": "news"})
	if len(made["secret"].(string)) < 20 {
		t.Error(made)
	}
	e.want(403, "GET", hooks, e.mod, nil)
	if out := e.want(200, "GET", hooks, e.admin, nil); len(list(out, "webhooks")) != 2 || list(out, "webhooks")[0].(obj)["secret"] != nil {
		t.Error(out)
	}

	// Each thing that happens, in turn.
	next := 0
	hears := func(kind, room string) obj {
		t.Helper()
		next++
		got := rec.wait(t, next)
		if got["kind"] != kind || got["tenant"] != e.a || got["board"] != "rough" || room != "" && got["room"] != room {
			t.Fatalf("want %s, got %v", kind, got)
		}
		return got["data"].(obj)
	}
	author, a, b := e.anon("rough", "author"), e.anon("rough", "a"), e.anon("rough", "b")
	id := e.post("rough", "r", author, "안녕")
	if d := hears("message.created", "r"); d["event"].(obj)["body"] != "안녕" {
		t.Error(d)
	}
	e.want(200, "POST", roomPath("rough", "r")+"/events/"+id+"/report", a, obj{"reason": "욕"})
	if d := hears("report.opened", "r"); d["reason"] != "욕" {
		t.Error(d)
	}
	e.want(200, "POST", roomPath("rough", "r")+"/events/"+id+"/report", b, nil)
	if d := hears("message.held", "r"); d["cause"] != "reports" {
		t.Error(d)
	}
	e.post("rough", "r", author, "http://a.example")
	if d := hears("message.held", "r"); d["cause"] != "links" {
		t.Error(d)
	}
	e.want(200, "POST", e.of(e.a, "/held/approve"), e.mod, obj{"ids": []any{e.queue("")[0].(obj)["id"]}})
	hears("message.created", "r")
	who, _ := e.whoami("rough", "author")
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": who, "kind": "ban", "board": "rough"})
	if d := hears("ban.created", ""); d["ban"].(obj)["participant"] != who {
		t.Error(d)
	}
	e.want(200, "PATCH", adminRoom("rough", "r"), e.mod, obj{"closed": true})
	hears("room.closed", "r")
	e.want(204, "DELETE", adminRoom("rough", "r"), e.admin, nil)
	hears("room.deleted", "r")
	if len(other.got) != 0 {
		t.Error("a webhook of another board heard", other.got)
	}

	// A failure is tried again under the same id.
	path := hooks + "/" + strconv.FormatFloat(hook["id"].(float64), 'f', 0, 64)
	rec.mu.Lock()
	rec.fail = 2
	rec.mu.Unlock()
	e.post("rough", "q", a, "다시")
	next++
	if got := rec.wait(t, next); len(rec.failed) != 2 || rec.failed[0] != got["id"] || rec.failed[1] != got["id"] {
		t.Error(got, rec.failed)
	}
	// Until it is given up.
	rec.mu.Lock()
	rec.fail = 1000
	rec.mu.Unlock()
	e.post("rough", "q", a, "그만")
	state := func(want string) obj {
		t.Helper()
		var d obj
		for range 200 {
			d = list(e.want(200, "GET", path+"/deliveries?limit=1", e.admin, nil), "deliveries")[0].(obj)
			if d["state"] == want {
				return d
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Fatalf("want %s, got %v", want, d)
		return nil
	}
	if d := state("failed"); d["attempts"] != 3.0 || d["status"] != 500.0 || d["error"] == nil {
		t.Error(d)
	}
	if out := e.want(200, "POST", path+"/test", e.admin, nil); out["state"] != "failed" || out["status"] != 500.0 {
		t.Error(out)
	}
	if v := list(e.want(200, "GET", hooks, e.admin, nil), "webhooks")[0].(obj); v["failing_since"] == nil || v["disabled"] != false {
		t.Error(v)
	}
	rec.mu.Lock()
	rec.fail = 0
	rec.mu.Unlock()
	if out := e.want(200, "POST", path+"/test", e.admin, nil); out["state"] != "delivered" || out["kind"] != "webhook.test" {
		t.Error(out)
	}
	next++

	// Off, it hears nothing.
	if v := e.want(200, "PATCH", path, e.admin, obj{"disabled": true}); v["disabled"] != true || v["disabled_by"] != "staff" {
		t.Error(v)
	}
	e.post("rough", "q", a, "조용")
	e.want(200, "PATCH", path, e.admin, obj{"disabled": false, "kinds": []string{"message.created"}})
	e.post("rough", "q", a, "마지막")
	next++
	if got := rec.wait(t, next); got["data"].(obj)["event"].(obj)["body"] != "마지막" {
		t.Error(got)
	}
	e.want(204, "DELETE", path, e.admin, nil)
	e.want(404, "GET", path+"/deliveries", e.admin, nil)
}

// What cannot be delivered does not pile up, and in the end the webhook is off.
func TestWebhookGivesUp(t *testing.T) {
	e := startAdmin(t)
	hook := e.want(200, "POST", e.of(e.a, "/webhooks"), e.admin, obj{"url": "https://hook.example", "kinds": []string{"message.created"}})
	id := int64(hook["id"].(float64))
	st := e.api.Store
	for range 2001 { // nobody delivers in this test
		if err := st.Enqueue(t.Context(), e.a, []int64{id}, store.Notice{Kind: "message.created", Data: []byte(`{}`)}); err != nil {
			t.Fatal(err)
		}
	}
	if v, _ := st.Webhook(t.Context(), e.a, "", id); v.Dropped != 1 {
		t.Error(v)
	}
	// Not for a webhook of somebody else, whatever the caller says.
	if err := st.Enqueue(t.Context(), e.b, []int64{id}, store.Notice{Kind: "x", Data: []byte(`{}`)}); err != nil {
		t.Fatal(err)
	}

	ds, err := st.Claim(t.Context(), id, 2)
	if err != nil || len(ds) != 2 {
		t.Fatal(ds, err)
	}
	if off, err := st.Finish(t.Context(), e.a, id, ds[0].ID, store.Outcome{Error: "x", Retry: time.Hour}); off || err != nil {
		t.Error(off, err)
	}
	e.exec(`UPDATE webhooks SET failing_since = now() - interval '7 hours' WHERE id = $1`, id)
	if off, err := st.Finish(t.Context(), e.a, id, ds[1].ID, store.Outcome{Error: "x"}); !off || err != nil {
		t.Error(off, err)
	}
	if v, _ := st.Webhook(t.Context(), e.a, "", id); !v.Disabled || *v.DisabledBy != "failing" {
		t.Error(v)
	}
	if ds, _ := st.Claim(t.Context(), id, 10); len(ds) != 0 {
		t.Error("something waits for a webhook that is off")
	}
}

func TestModerationIsolation(t *testing.T) {
	e := startAdmin(t)
	ann := e.anon("careful", "ann")
	e.post("careful", "r", ann, "secret")
	id := e.post("chat", "r", e.anon("chat", "x"), "secret")
	e.want(200, "POST", roomPath("chat", "r")+"/events/"+id+"/report", e.anon("chat", "y"), nil)
	held := e.queue("")[0].(obj)["id"]
	filter := list(e.want(200, "POST", "/v1/admin/boards/chat/filters", e.mod, obj{"patterns": []string{"x"}, "action": "hold"}), "filters")[0].(obj)["id"].(float64)
	hook := e.want(200, "POST", e.of(e.a, "/webhooks"), e.admin, obj{"url": "https://hook.example", "kinds": []string{"message.created"}})
	h := "/webhooks/" + strconv.FormatFloat(hook["id"].(float64), 'f', 0, 64)
	f := "/v1/admin/boards/chat/filters"

	for _, c := range []struct {
		method, path string
		body         any
	}{
		{"GET", e.of(e.a, "/held"), nil},
		{"POST", e.of(e.a, "/held/approve"), obj{"ids": []any{held}}},
		{"POST", e.of(e.a, "/held/reject"), obj{"ids": []any{held}}},
		{"GET", e.of(e.a, "/reports"), nil},
		{"POST", adminRoom("chat", "r") + "/events/" + id + "/dismiss", nil},
		{"GET", f, nil},
		{"POST", f, obj{"patterns": []string{"y"}, "action": "mask"}},
		{"DELETE", f + "/" + strconv.FormatFloat(filter, 'f', 0, 64), nil},
		{"GET", e.of(e.a, "/webhooks"), nil},
		{"POST", e.of(e.a, "/webhooks"), obj{"url": "https://hook.example", "kinds": []string{"message.created"}}},
		{"PATCH", e.of(e.a, h), obj{"disabled": true}},
		{"DELETE", e.of(e.a, h), nil},
		{"POST", e.of(e.a, h+"/test"), nil},
		{"GET", e.of(e.a, h+"/deliveries"), nil},
		// Under a tenant of their own, but naming what is not.
		{"PATCH", e.of(e.b, h), obj{"disabled": true}},
		{"DELETE", e.of(e.b, h), nil},
		{"POST", e.of(e.b, h+"/test"), nil},
		{"GET", e.of(e.b, h+"/deliveries"), nil},
		{"DELETE", "/v1/admin/boards/theirs/filters/" + strconv.FormatFloat(filter, 'f', 0, 64), nil},
	} {
		e.want(404, c.method, c.path, e.stranger, c.body)
	}
	for _, what := range []string{"approve", "reject"} {
		res := list(e.want(200, "POST", e.of(e.b, "/held/"+what), e.stranger, obj{"ids": []any{held}}), "results")
		if res[0].(obj)["error"].(obj)["code"] != "not_found" {
			t.Error(res)
		}
	}
	for path, name := range map[string]string{"/held": "held", "/reports": "reports", "/webhooks": "webhooks"} {
		if out := e.want(200, "GET", e.of(e.b, path), e.stranger, nil); len(list(out, name)) != 0 {
			t.Error(out)
		}
	}
	if len(e.queue("")) != 1 {
		t.Error("a stranger decided")
	}
}

// Two of the staff at once: one of them decides.
func TestDecidedOnce(t *testing.T) {
	e := startAdmin(t)
	for range 10 {
		e.post("careful", "r", e.anon("careful", uuid.NewString()), "x")
	}
	done := map[string]int{}
	var mu sync.Mutex
	for _, q := range e.queue("") {
		id := q.(obj)["id"]
		var wg sync.WaitGroup
		for _, what := range []string{"approve", "reject", "approve"} {
			wg.Go(func() {
				_, out, _ := e.call("POST", e.of(e.a, "/held/"+what), e.mod, obj{"ids": []any{id}})
				if out["results"].([]any)[0].(obj)["error"] == nil {
					mu.Lock()
					defer mu.Unlock()
					done[what]++
				}
			})
		}
		wg.Wait()
	}
	n := len(e.events("careful", "r", "", "view=log"))
	if len(e.queue("")) != 0 || done["reject"]+n != 10 || done["approve"] < n {
		t.Error(done, n)
	}
}

// What a message does besides being in the log it does when it is approved, and a
// hidden one is no message of the room.
func TestHeldIsNotThere(t *testing.T) {
	e := startAdmin(t)
	e.runWebhooks()
	rec := receive(t, "0123456789abcdef")
	e.want(200, "POST", e.of(e.a, "/webhooks"), e.admin, obj{
		"url": rec.URL, "secret": "0123456789abcdef", "kinds": []string{"mention.created"},
	})
	ann := e.anon("careful", "ann")
	bobID, bob := e.whoami("careful", "bob")
	room := func(board, token string) obj {
		t.Helper()
		return e.want(200, "GET", roomPath(board, "r"), token, nil)
	}
	mentions := func(board, token string) []any {
		t.Helper()
		return list(e.want(200, "GET", "/v1/boards/"+board+"/mentions", token, nil), "mentions")
	}
	sock := e.join(bob, "careful", "other")
	send := func(body string) string {
		t.Helper()
		m := message(body)
		m["mentions"] = []string{bobID}
		if ev := e.want(200, "POST", roomPath("careful", "r")+"/events", ann, m)["event"].(obj); ev["held"] != true || ev["mentions"].([]any)[0] != bobID {
			t.Fatal(ev)
		}
		return m["id"].(string)
	}
	send("no")
	yes := send("yes")
	if r := room("careful", ann); r["messages"] != 0.0 || r["read_seq"] != 0.0 || len(mentions("careful", bob)) != 0 {
		t.Error(r)
	}
	if mine := list(e.want(200, "GET", "/v1/boards/careful/rooms?mine=1", ann, nil), "rooms"); len(mine) != 0 {
		t.Error(mine)
	}
	q := e.queue("")
	e.want(200, "POST", e.of(e.a, "/held/reject"), e.mod, obj{"ids": []any{q[0].(obj)["id"]}})
	e.want(200, "POST", e.of(e.a, "/held/approve"), e.mod, obj{"ids": []any{q[1].(obj)["id"]}})
	if r := room("careful", ann); r["messages"] != 1.0 || r["read_seq"] != 1.0 {
		t.Error(r)
	}
	if ms := mentions("careful", bob); len(ms) != 1 || ms[0].(obj)["event"].(obj)["id"] != yes {
		t.Error(ms)
	}
	if f := sock.next("mention"); f["event"].(obj)["id"] != yes {
		t.Error(f)
	}
	if d := rec.wait(t, 1); d["data"].(obj)["event"].(obj)["id"] != yes {
		t.Error(d)
	}

	// Hidden by reports, restored, hidden again and redacted.
	carl, dora := e.anon("rough", "carl"), e.anon("rough", "dora")
	doraID, _ := e.whoami("rough", "dora")
	mod := e.user("rough", "m", "moderator")
	m := message("x")
	m["mentions"] = []string{doraID}
	e.want(200, "POST", roomPath("rough", "r")+"/events", carl, m)
	e.want(200, "POST", roomPath("rough", "r")+"/events", mod, related("m.pin", m["id"]))
	id := m["id"].(string)
	state := func(messages float64, pins int, body any) {
		t.Helper()
		if r := room("rough", dora); r["messages"] != messages || len(r["pins"].([]any)) != pins {
			t.Errorf("want %v messages and %d pins: %v", messages, pins, r)
		}
		if ms := mentions("rough", dora); len(ms) != 1 || ms[0].(obj)["event"].(obj)["body"] != body {
			t.Error(ms)
		}
	}
	report := func(seeds ...string) {
		t.Helper()
		for _, s := range seeds {
			e.want(200, "POST", roomPath("rough", "r")+"/events/"+id+"/report", e.anon("rough", s), nil)
		}
	}
	state(1, 1, "x")
	report("1", "2")
	state(0, 0, nil)
	e.want(400, "POST", roomPath("rough", "r")+"/events", mod, related("m.pin", id))
	e.want(200, "POST", adminRoom("rough", "r")+"/events/"+id+"/dismiss", e.mod, nil)
	state(1, 1, "x")
	report("3", "4")
	state(0, 0, nil)
	e.want(200, "POST", adminRoom("rough", "r")+"/events/"+id+"/redact", e.mod, nil)
	if r := room("rough", dora); r["messages"] != 0.0 {
		t.Error(r)
	}
	if ev := e.events("rough", "r", dora, "")[0].(obj); ev["held"] != nil || ev["redacted"] != true {
		t.Error(ev)
	}
}
