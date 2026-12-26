package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/bus"
	"github.com/lesomnus/flux/msg/bus/natsbus"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
)

// adminEnv serves two tenants, "a" and "b" for short, with staff each.
type adminEnv struct {
	*env
	a, b     string // tenants
	run      string // makes the ids of boards unique
	admin    string // of a
	mod      string // of a
	stranger string // the admin of b
	operator string
	some     string // an admin of a, for chat and the boards that begin with qui
}

func startAdmin(t *testing.T) *adminEnv {
	t.Helper()
	run := uuid.NewString()
	return startAdminWith(t, run, &flakyBus{Bus: bus.NewLocal()})
}

func startAdminWith(t *testing.T, run string, b *flakyBus) *adminEnv {
	t.Helper()
	e := &adminEnv{env: startWith(t, 0, "unused-"+run, b), a: "a-" + run, b: "b-" + run, run: run}
	token := func(who string) string { return who + "-0123456789abcdef-" + run }
	e.admin, e.mod, e.stranger, e.operator = token("admin"), token("mod"), token("stranger"), token("operator")
	e.some = token("some")
	e.tenant = e.a
	doc := fmt.Sprintf(`
operators: [{name: op, token: %[6]s}]
tenants:
  - id: %[1]s
    secret: 0123456789abcdef
    keys: [{kid: k1, alg: HS256, secret: "%[7]s"}]
    staff: [{name: ann, role: admin, token: %[3]s}, {name: moe, role: moderator, token: %[4]s}, {name: sue, role: admin, token: %[8]s, boards: [chat, qui*]}]
  - id: %[2]s
    secret: 0123456789abcdef
    staff: [{name: sam, role: admin, token: %[5]s}]
boards:
  - {id: chat, tenant: %[1]s, preset: chat, anonymity: tenant}
  - {id: open, tenant: %[1]s, public_read: true, anonymity: tenant}
  - {id: news, tenant: %[1]s, write: writers}
  - {id: theirs, tenant: %[2]s, features: {search: true}}
  - {id: found, tenant: %[1]s, public_read: true, anonymity: tenant, moderation: {hide_after: 1}, features: {search: true}}
  - {id: found2, tenant: %[1]s, anonymity: tenant, moderation: {mode: hold_all}, features: {search: true}}
  - {id: quiz, tenant: %[1]s, anonymity: tenant, features: {search: true}}
  - {id: careful, tenant: %[1]s, public_read: true, moderation: {mode: hold_all}}
  - {id: quiet, tenant: %[1]s, moderation: {mode: hold_anonymous, reports: users}}
  - id: rough
    tenant: %[1]s
    public_read: true
    moderation: {mode: hold_links, max_links: 2, hide_after: 2, repeat: "2/h:2"}
  - {id: pics, tenant: %[1]s, preset: chat, features: {files: true}, files: {upload: anyone, max_bytes: 1000, max_count: 2, types: [image/*, text/html]}}
  - {id: gallery, tenant: %[1]s, public_read: true, features: {files: true}, files: {upload: anyone}, moderation: {hide_after: 1}}
  - {id: vetted, tenant: %[1]s, features: {files: true}, files: {upload: anyone}, moderation: {mode: hold_all}}
  - {id: signed, tenant: %[1]s, features: {files: true}}
`, e.a, e.b, e.admin, e.mod, e.stranger, e.operator, userSecret, e.some)
	path := filepath.Join(t.TempDir(), "directory.yaml")
	if err := os.WriteFile(path, []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}
	dir, err := directory.OpenFile(path)
	if err != nil {
		t.Fatal(err)
	}
	issuer, err := session.NewIssuer(dir, []session.Secret{{ID: "s", Key: []byte(strings.Repeat("s", 32))}}, 0)
	if err != nil {
		t.Fatal(err)
	}
	e.dir = path
	e.api.Directory, e.api.Admin, e.api.Sessions, e.api.hub.boards = dir, dir, issuer, dir // nobody has called yet
	return e
}

func adminRoom(board, name string) string {
	return "/v1/admin/boards/" + board + "/rooms/" + url.PathEscape(name)
}

func (e *adminEnv) of(tenant, path string) string { return "/v1/admin/tenants/" + tenant + path }

// post sends a message and returns its id.
func (e *env) post(board, room, token, body string) string {
	e.Helper()
	m := message(body)
	e.want(200, "POST", roomPath(board, room)+"/events", token, m)
	return m["id"].(string)
}

func (e *env) refused(code, board, room, token string) obj {
	e.Helper()
	_, out, _ := e.call("POST", roomPath(board, room)+"/events", token, message("x"))
	er, _ := out["error"].(obj)
	if er["code"] != code {
		e.Fatalf("want %s, got %v", code, out)
	}
	return er
}

func (e *env) whoami(board, seed string) (id, token string) {
	e.Helper()
	out := e.want(200, "POST", "/v1/session", "", obj{"board": board, "seed": seed})
	return out["participant"].(obj)["id"].(string), out["token"].(string)
}

func names(out obj, list, field string) string {
	var s []string
	for _, v := range out[list].([]any) {
		s = append(s, fmt.Sprint(v.(obj)[field]))
	}
	return strings.Join(s, " ")
}

func TestAdminCredentials(t *testing.T) {
	e := startAdmin(t)
	e.want(401, "GET", "/v1/admin/me", "", nil)
	e.want(401, "GET", "/v1/admin/me", "junk", nil)
	e.want(401, "GET", "/v1/admin/me", e.anon("chat", "s"), nil) // a session is no credential
	e.want(401, "GET", roomPath("chat", "r"), e.admin, nil)      // nor the other way around
	if out := e.want(200, "GET", "/v1/admin/me", e.mod, nil); out["id"] != "moe" || out["tenant"] != e.a || out["role"] != "moderator" {
		t.Error(out)
	}
	if out := e.want(200, "GET", "/v1/admin/me", e.operator, nil); out["operator"] != true || out["tenant"] != nil {
		t.Error(out)
	}

	e.post("chat", "r", e.anon("chat", "s"), "x")
	// What takes an admin.
	who, _ := e.whoami("chat", "s")
	e.want(403, "DELETE", adminRoom("chat", "r"), e.mod, nil)
	e.want(403, "PATCH", adminRoom("chat", "r"), e.mod, obj{"write": "users"})
	e.want(200, "PATCH", adminRoom("chat", "r"), e.mod, obj{"closed": false})
	e.want(403, "POST", e.of(e.a, "/grants"), e.mod, obj{"participant": who, "role": "writer", "board": "chat"})
	e.want(403, "GET", e.of(e.a, "/log"), e.mod, nil)
	// What takes the operator.
	for _, p := range []string{"tenants", "usage", "stats"} {
		e.want(403, "GET", "/v1/admin/"+p, e.admin, nil)
		e.want(200, "GET", "/v1/admin/"+p, e.operator, nil)
	}

	st, _, h := e.call("OPTIONS", adminRoom("chat", "r"), "", nil, "Origin", "https://console.example")
	if st != 204 || !strings.Contains(h.Get("Access-Control-Allow-Methods"), "PATCH") {
		t.Error(st, h)
	}
}

// Everything of a tenant is out of reach of the staff of another.
func TestAdminIsolation(t *testing.T) {
	e := startAdmin(t)
	who, token := e.whoami("chat", "s")
	id := e.post("chat", "r", token, "secret")
	ban := e.want(200, "POST", e.of(e.a, "/bans"), e.admin, obj{"participant": who, "kind": "mute", "board": "news"})
	grant := e.want(200, "POST", e.of(e.a, "/grants"), e.admin, obj{"participant": who, "role": "writer", "board": "news"})

	calls := []struct {
		method, path string
		body         any
	}{
		{"GET", "/v1/admin/boards/chat/rooms", nil},
		{"GET", "/v1/admin/boards/chat/usage", nil},
		{"GET", adminRoom("chat", "r"), nil},
		{"GET", adminRoom("chat", "r") + "/events", nil},
		{"PATCH", adminRoom("chat", "r"), obj{"closed": true}},
		{"DELETE", adminRoom("chat", "r"), nil},
		{"POST", adminRoom("chat", "r") + "/events/" + id + "/redact", nil},
		{"GET", e.of(e.a, "/participants"), nil},
		{"GET", e.of(e.a, "/participants/"+who), nil},
		{"GET", e.of(e.a, "/participants/"+who+"/events"), nil},
		{"GET", e.of(e.a, "/bans"), nil},
		{"GET", e.of(e.a, "/grants"), nil},
		{"GET", e.of(e.a, "/usage"), nil},
		{"GET", e.of(e.a, "/log"), nil},
		{"POST", e.of(e.a, "/bans"), obj{"participant": who, "kind": "ban"}},
		{"POST", e.of(e.a, "/grants"), obj{"participant": who, "role": "writer", "board": "chat"}},
		{"DELETE", e.of(e.a, fmt.Sprintf("/bans/%.0f", ban["id"])), nil},
		{"DELETE", e.of(e.a, fmt.Sprintf("/grants/%.0f", grant["id"])), nil},
		// Under one's own tenant, but about what is another's.
		{"DELETE", e.of(e.b, fmt.Sprintf("/bans/%.0f", ban["id"])), nil},
		{"DELETE", e.of(e.b, fmt.Sprintf("/grants/%.0f", grant["id"])), nil},
		{"POST", e.of(e.b, "/bans"), obj{"participant": who, "kind": "ban", "board": "chat"}},
		{"POST", e.of(e.b, "/grants"), obj{"participant": who, "role": "writer", "board": "chat"}},
		{"GET", e.of(e.b, "/participants/"+who), nil},
	}
	for _, c := range calls {
		e.want(404, c.method, c.path, e.stranger, c.body)
	}
	for path, list := range map[string]string{
		"/participants": "participants", "/participants/" + who + "/events": "events",
		"/bans": "bans", "/grants": "grants", "/log": "log",
	} {
		if out := e.want(200, "GET", e.of(e.b, path), e.stranger, nil); len(out[list].([]any)) != 0 {
			t.Errorf("%s: %v", path, out)
		}
	}
	if out := e.want(200, "GET", e.of(e.b, "/usage"), e.stranger, nil); out["totals"].(obj)["rooms"] != 0.0 {
		t.Error(out)
	}
	// A ban that a stranger puts on the same id is in their own tenant alone.
	e.want(200, "POST", e.of(e.b, "/bans"), e.stranger, obj{"participant": who, "kind": "ban"})
	e.post("chat", "r", token, "still here")

	// The operator is at home everywhere.
	for _, c := range calls[:3] {
		e.want(200, c.method, c.path, e.operator, c.body)
	}
	if out := e.want(200, "GET", e.of(e.a, "/bans"), e.operator, nil); names(out, "bans", "id") != fmt.Sprint(ban["id"]) {
		t.Error(out)
	}
}

// The calls are those of the table in docs/protocol.md, so that a new one is looked at, too.
func TestAdminOfSomeBoards(t *testing.T) {
	e := startAdmin(t)
	raw, err := os.ReadFile("../../docs/protocol.md")
	if err != nil {
		t.Fatal(err)
	}
	_, table, _ := strings.Cut(string(raw), "\n## 9. Administration\n")
	table, _, _ = strings.Cut(table, "\n### ")
	who, _ := e.whoami("chat", "s")
	fill := strings.NewReplacer("{room}", "none", "{event}", uuid.NewString(), "{participant}", who, "{name}", "smile", "{id}", "1")
	answer := func(method, path, token string) string {
		st, out, _ := e.call(method, path, token, nil)
		return fmt.Sprint(st, " ", out["error"])
	}
	ofBoard, ofTenant := 0, 0
	for _, row := range regexp.MustCompile("(?m)^\\| `(?:GET|POST|PUT|PATCH|DELETE) .*$").FindAllString(table, -1) {
		call, _, _ := strings.Cut(row[1:], " | ")
		last := ""
		for _, c := range regexp.MustCompile("`([^`]+)`").FindAllStringSubmatch(call, -1) {
			if short, ok := strings.CutPrefix(c[1], "..."); ok { // `B/.../pin`, `.../unpin`
				last = last[:strings.LastIndex(last, "/")] + short
			} else {
				last = c[1]
			}
			method, path, _ := strings.Cut(fill.Replace(last), " ")
			switch {
			case strings.HasPrefix(path, "B/"):
				ofBoard++
				on := func(board string) string { return "/v1/admin/boards/" + board + path[1:] }
				for _, board := range []string{"news", "theirs", "nowhere", "chat-2"} {
					if got, want := answer(method, on(board), e.some), "404 map[code:not_found message:no such board]"; got != want {
						t.Errorf("%s of %s: %s", last, board, got)
					}
				}
				if got, want := answer(method, on("news"), e.stranger), answer(method, on("news"), e.some); got != want {
					t.Errorf("%s: %s, and staff of another tenant get %s", last, want, got)
				}
				for _, board := range []string{"chat", "quiet"} {
					if got, want := answer(method, on(board), e.some), answer(method, on(board), e.admin); got != want {
						t.Errorf("%s of %s: %s, and an admin of the tenant gets %s", last, board, got, want)
					}
				}
			case strings.HasPrefix(path, "T/"):
				ofTenant++
				if got := answer(method, e.of(e.a, path[1:]+"?board=chat"), e.some); !strings.HasPrefix(got, "403 ") {
					t.Errorf("%s: %s", last, got)
				}
				if got := answer(method, e.of(e.b, path[1:]), e.some); !strings.HasPrefix(got, "404 ") && !strings.Contains(got, "operator") {
					t.Errorf("%s of another tenant: %s", last, got)
				}
			case path == "/v1/admin/me":
			default:
				if got := answer(method, path, e.some); !strings.HasPrefix(got, "403 ") {
					t.Errorf("%s: %s", last, got)
				}
			}
		}
	}
	if ofBoard < 47 || ofTenant < 33 {
		t.Errorf("only %d calls of a board and %d of a tenant were found in the table", ofBoard, ofTenant)
	}

	if out := e.want(200, "GET", "/v1/admin/me", e.some, nil); fmt.Sprint(out["boards"]) != "[chat qui*]" || out["tenant"] != e.a {
		t.Error(out)
	}
	for _, token := range []string{e.admin, e.operator} {
		if out := e.want(200, "GET", "/v1/admin/me", token, nil); out["boards"] != nil {
			t.Error(out)
		}
	}

	// What an app does with it, and that the log says who it was, looks at conversations too.
	e.want(200, "PATCH", adminRoom("quiet", "r"), e.some, obj{"access": "members"})
	e.want(200, "POST", adminRoom("quiet", "r")+"/members", e.some, obj{"add": []string{"user:u"}})
	id := e.post("chat", "r", e.anon("chat", "s"), "x")
	e.want(200, "POST", adminRoom("chat", "r")+"/events/"+id+"/redact", e.some, nil)
	e.want(200, "POST", adminRoom("chat", directNames+"x")+"/import", e.some, obj{
		"kind": "event", "event": obj{"id": uuid.NewString(), "type": "m.message", "body": "x", "ts": time.Now(), "sender": obj{"id": "z", "kind": "anon"}},
	})
	e.want(200, "GET", adminRoom("chat", directNames+"x")+"/events", e.some, nil)
	log := e.want(200, "GET", e.of(e.a, "/log"), e.admin, nil)
	if got := names(log, "log", "action"); !strings.HasPrefix(got, "read_direct ") || !strings.Contains(got, "redact") {
		t.Error(got)
	}
	for _, by := range strings.Fields(names(log, "log", "by")) {
		if by != "staff/sue" {
			t.Error(by)
		}
	}
}

// What is of board b, of the whole tenant or of a stranger cannot be seen or changed by who is
// for board a alone, whatever the call. The board b here is one that they are not for.
func TestOneBoardOfSeveralApps(t *testing.T) {
	e := startAdmin(t)
	e.runWebhooks()
	on := func(board, path string) string { return "/v1/admin/boards/" + board + path }
	id := func(v obj) string { return fmt.Sprintf("%.0f", v["id"]) }
	all := func(path string) string { return e.of(e.a, path) }
	get := func(path, token, list, field string) string {
		return names(e.want(200, "GET", path, token, nil), list, field)
	}

	who, token := e.whoami("chat", "s")
	e.post("chat", "r", token, "on chat")
	e.post("open", "r", e.anon("open", "s"), "on open") // the same person, as the anonymity is of the tenant

	// Bans and roles.
	for kind, path := range map[string]string{"bans": "/bans", "grants": "/grants"} {
		body := func(more ...any) obj {
			b := obj{"participant": who}
			if kind == "bans" {
				b["kind"] = "mute"
			} else {
				b["role"] = "writer"
			}
			for i := 0; i < len(more); i += 2 {
				b[more[i].(string)] = more[i+1]
			}
			return b
		}
		others := []obj{
			e.want(200, "POST", all(path), e.admin, body("board", "open")),
			e.want(200, "POST", all(path), e.admin, body("board", "open", "room", "r")),
		}
		if kind == "bans" {
			others = append(others, e.want(200, "POST", all(path), e.admin, body("kind", "shadow")))
		}
		mine := e.want(200, "POST", on("chat", path), e.some, body("room", "z"))
		if mine["board"] != "chat" || mine["room"] != "z" {
			t.Error(mine)
		}
		byAll := e.want(200, "POST", all(path), e.admin, body("board", "chat", "room", "y"))
		want := id(byAll) + " " + id(mine)
		for _, query := range []string{"", "?board=chat", "?participant=" + who} {
			if got := get(on("chat", path)+query, e.some, kind, "id"); got != want {
				t.Errorf("%s%s: %s, want %s", path, query, got, want)
			}
		}
		for _, board := range []string{"open", "theirs", "nowhere"} {
			e.want(400, "GET", on("chat", path)+"?board="+board, e.some, nil)
			e.want(400, "POST", on("chat", path), e.some, body("board", board))
		}
		for _, o := range others {
			e.want(404, "DELETE", on("chat", path)+"/"+id(o), e.some, nil)
			e.want(404, "DELETE", on("chat", path)+"/"+id(o), e.admin, nil) // the path says what it is about
		}
		e.want(204, "DELETE", on("chat", path)+"/"+id(byAll), e.some, nil)
		e.want(204, "DELETE", on("chat", path)+"/"+id(mine), e.some, nil)
		if got := strings.Fields(get(all(path), e.admin, kind, "id")); len(got) != len(others) {
			t.Error(path, got)
		}
		for _, o := range others {
			e.want(204, "DELETE", all(path)+"/"+id(o), e.admin, nil)
		}
	}
	// Without a room it is the board, for sessions that are open.
	ban := e.want(200, "POST", on("chat", "/bans"), e.some, obj{"participant": who, "kind": "mute"})
	e.refused("muted", "chat", "r", token)
	e.post("open", "r", e.anon("open", "s"), "still welcome")

	// A participant.
	card := e.want(200, "GET", on("chat", "/participants/"+who), e.some, nil)
	p, _ := card["participant"].(obj)
	if p["id"] != who || p["first_seen"] != nil || p["last_seen"] != nil || names(card, "bans", "id") != id(ban) || names(card, "events", "board") != "chat" {
		t.Error(card)
	}
	if got := get(on("chat", "/participants/"+who+"/events"), e.some, "events", "board"); got != "chat" {
		t.Error(got)
	}
	if out := e.want(200, "GET", all("/participants/"+who), e.admin, nil); len(list(out, "events")) != 3 || out["participant"].(obj)["last_seen"] == nil {
		t.Error(out)
	}
	e.want(404, "GET", on("quiet", "/participants/"+who), e.some, nil)
	if got := get(on("quiet", "/participants/"+who+"/events"), e.some, "events", "board"); got != "" {
		t.Error(got)
	}
	e.want(200, "POST", on("quiet", "/bans"), e.some, obj{"participant": who, "kind": "mute"})
	if out := e.want(200, "GET", on("quiet", "/participants/"+who), e.some, nil); out["participant"] != nil || len(list(out, "bans")) != 1 {
		t.Error(out)
	}
	e.want(204, "DELETE", on("chat", "/bans/"+id(ban)), e.some, nil)

	// What waits: quiet holds what the anonymous send, and careful is another's.
	heldOn := func(board string) string {
		e.Helper()
		e.want(200, "POST", roomPath(board, "r")+"/events", e.anon(board, "s"), message("wait"))
		return get(all("/held?board="+board), e.admin, "held", "id")
	}
	mine, other := heldOn("quiet"), heldOn("careful")
	if got := get(on("quiet", "/held"), e.some, "held", "id"); got != mine {
		t.Error(got)
	}
	e.want(400, "GET", on("quiet", "/held?board=careful"), e.some, nil)
	for _, do := range []string{"approve", "reject"} {
		out := e.want(200, "POST", on("quiet", "/held/"+do), e.some, json.RawMessage(`{"ids": [`+other+`]}`))
		if er, _ := list(out, "results")[0].(obj)["error"].(obj); er["code"] != "not_found" {
			t.Error(do, out)
		}
	}
	if got := get(all("/held?board=careful"), e.admin, "held", "id"); got != other {
		t.Error("it was decided on", got)
	}
	out := e.want(200, "POST", on("quiet", "/held/approve"), e.some, json.RawMessage(`{"ids": [`+other+`, `+mine+`]}`))
	if rs := list(out, "results"); rs[0].(obj)["error"] == nil || rs[1].(obj)["event"] == nil {
		t.Error(out)
	}

	// Whose only message was rejected is known on that board still, and on no other.
	badID, bad := e.whoami("quiet", "bad")
	e.want(200, "POST", roomPath("quiet", "r")+"/events", bad, message("bad"))
	waits := get(on("quiet", "/held"), e.some, "held", "id")
	e.want(200, "POST", on("quiet", "/held/reject"), e.some, json.RawMessage(`{"ids": [`+waits+`]}`))
	if got := get(on("quiet", "/held"), e.some, "held", "id"); got != "" {
		t.Error(got)
	}
	out = e.want(200, "GET", on("quiet", "/participants/"+badID), e.some, nil)
	if p, _ := out["participant"].(obj); p["id"] != badID || len(list(out, "events")) != 0 {
		t.Error(out)
	}
	e.want(404, "GET", on("chat", "/participants/"+badID), e.some, nil)

	// Reports.
	for _, board := range []string{"chat", "open"} {
		msg := e.post(board, "reported", e.anon(board, "s"), "bad")
		e.want(200, "POST", roomPath(board, "reported")+"/events/"+msg+"/report", e.anon(board, "other"), obj{"reason": "x"})
	}
	if got := get(on("chat", "/reports"), e.some, "reports", "board"); got != "chat" {
		t.Error(got)
	}
	e.want(400, "GET", on("chat", "/reports?board=open"), e.some, nil)

	// Search.
	e.post("found", "r", e.anon("found", "s"), "a red chair")
	e.post("quiz", "r", e.anon("quiz", "s"), "a blue chair")
	for _, query := range []string{"", "&board=quiz", "&room=r", "&participant=" + who} {
		if got := bodies(e.want(200, "GET", on("quiz", "/search?q=chair")+query, e.some, nil)); got != "a blue chair" {
			t.Errorf("%s: %s", query, got)
		}
	}
	if got := bodies(e.want(200, "GET", all("/search?q=chair"), e.admin, nil)); got != "a blue chair|a red chair" {
		t.Error(got)
	}
	e.want(400, "GET", on("quiz", "/search?q=chair&board=found"), e.some, nil)
	e.want(403, "GET", on("chat", "/search?q=chair"), e.some, nil)

	// Webhooks.
	kinds := []string{"message.created", "ban.created"}
	recMine, recOther := receive(t, "0123456789abcdef"), receive(t, "0123456789abcdef")
	hook := func(path, token, url string, more obj) obj {
		e.Helper()
		b := obj{"url": url, "secret": "0123456789abcdef", "kinds": kinds}
		for k, v := range more {
			b[k] = v
		}
		return e.want(200, "POST", path, token, b)
	}
	own := hook(on("chat", "/webhooks"), e.some, recMine.URL, nil)
	others := []obj{hook(all("/webhooks"), e.admin, recOther.URL, obj{"board": "open"}), hook(all("/webhooks"), e.admin, recOther.URL, nil)}
	if own["board"] != "chat" {
		t.Error(own)
	}
	list1 := e.want(200, "GET", on("chat", "/webhooks"), e.some, nil)
	if names(list1, "webhooks", "id") != id(own) || list(list1, "webhooks")[0].(obj)["secret"] != nil {
		t.Error(list1)
	}
	e.want(400, "POST", on("chat", "/webhooks"), e.some, obj{"url": recMine.URL, "kinds": kinds, "board": "open"})
	e.want(400, "PATCH", on("chat", "/webhooks/"+id(own)), e.some, obj{"disabled": true, "board": "open"})
	e.post("open", "r", e.anon("open", "s"), "not for chat")
	e.want(200, "POST", all("/bans"), e.admin, obj{"participant": who, "kind": "shadow"}) // of the whole tenant
	e.post("chat", "r", e.anon("chat", "another"), "for chat")
	if got := recMine.wait(t, 1); got["board"] != "chat" || got["data"].(obj)["event"].(obj)["body"] != "for chat" {
		t.Error(got)
	}
	recOther.wait(t, 4)
	if got := get(on("chat", "/webhooks/"+id(own)+"/deliveries"), e.some, "deliveries", "board"); got != "chat" {
		t.Error(got)
	}
	for _, o := range others {
		at := on("chat", "/webhooks/"+id(o))
		for _, token := range []string{e.some, e.admin} {
			e.want(404, "GET", at+"/deliveries", token, nil)
			e.want(404, "POST", at+"/test", token, nil)
			e.want(404, "PATCH", at, token, obj{"secret": "abcdefabcdefabcdef"})
			e.want(404, "PATCH", at, token, obj{"disabled": true})
			e.want(404, "DELETE", at, token, nil)
		}
		if got := e.want(200, "POST", all("/webhooks/"+id(o)+"/test"), e.admin, nil); got["state"] != "delivered" {
			t.Error("it was changed", got)
		}
	}
	at := on("chat", "/webhooks/"+id(own))
	if got := e.want(200, "POST", at+"/test", e.some, nil); got["state"] != "delivered" || got["board"] != "chat" {
		t.Error(got)
	}
	for path, token := range map[string]string{at: e.some, all("/webhooks/" + id(own)): e.admin} {
		out := e.want(200, "GET", path+"/deliveries", token, nil)
		if d := list(out, "deliveries")[0].(obj); d["kind"] != "webhook.test" || d["board"] != "chat" || d["room"] != nil {
			t.Error(path, out)
		}
	}
	out = e.want(200, "GET", all("/webhooks/"+id(others[1])+"/deliveries"), e.admin, nil)
	if d := list(out, "deliveries")[0].(obj); d["kind"] != "webhook.test" || d["board"] != nil {
		t.Error(out)
	}
	if got := e.want(200, "PATCH", at, e.some, obj{"kinds": []string{"ban.created"}, "secret": "abcdefabcdefabcdef", "disabled": true}); got["disabled"] != true || fmt.Sprint(got["kinds"]) != "[ban.created]" {
		t.Error(got)
	}
	e.want(204, "DELETE", at, e.some, nil)

	// The roles are those of the calls about the tenant.
	e.want(403, "GET", on("chat", "/webhooks"), e.mod, nil)
	e.want(403, "POST", on("chat", "/grants"), e.mod, obj{"participant": who, "role": "writer"})
	e.want(200, "GET", on("chat", "/bans"), e.mod, nil)
}

func TestAdminRooms(t *testing.T) {
	e := startAdmin(t)
	token := e.anon("chat", "s")
	for _, r := range []string{"a/1", "a/2", "a_3", "b"} {
		e.post("chat", r, token, "four")
	}
	e.post("chat", "a/1", token, "more")

	list := "/v1/admin/boards/chat/rooms"
	for order, want := range map[string]string{"name": "a/1 a/2 a_3 b", "recent": "a/1 b a_3 a/2"} {
		var got []string
		cursor := ""
		for range 10 {
			out := e.want(200, "GET", list+"?limit=3&order="+order+"&cursor="+cursor, e.mod, nil)
			got = append(got, names(out, "rooms", "room"))
			next, ok := out["next"].(string)
			if !ok {
				break
			}
			cursor = next
		}
		// The order of names is the database's; every room comes once.
		if g := strings.Join(got, " "); len(strings.Fields(g)) != 4 || order == "recent" && g != want {
			t.Errorf("%s: %v", order, got)
		}
	}
	if out := e.want(200, "GET", list+"?prefix=a/", e.mod, nil); names(out, "rooms", "room") != "a/1 a/2" {
		t.Error(out)
	}
	e.want(400, "GET", list+"?order=x", e.mod, nil)
	e.want(400, "GET", list+"?cursor=x", e.mod, nil)

	r := e.want(200, "GET", adminRoom("chat", "a/1"), e.mod, nil)
	if r["events"] != 2.0 || r["bytes"] != 8.0 || r["write"] != nil || r["last_activity"] == nil ||
		r["effective"].(obj)["write"] != "anyone" {
		t.Error(r)
	}
	e.want(404, "GET", adminRoom("chat", "nope"), e.mod, nil)
	if out := e.want(200, "GET", adminRoom("chat", "a/1")+"/events", e.mod, nil); names(out, "events", "body") != "more four" {
		t.Error(out)
	}

	// An announcement room, set up before anybody wrote to it.
	s := e.join(token, "chat", "notice")
	r = e.want(200, "PATCH", adminRoom("chat", "notice"), e.admin, obj{"write": "writers"})
	if r["write"] != "writers" || r["react"] != nil || r["last_activity"] != nil {
		t.Error(r)
	}
	if f := s.next("room"); f["room"] != "notice" || f["write"] != "writers" || f["deleted"] != false {
		t.Error(f)
	}
	e.refused("forbidden", "chat", "notice", token)
	if out := e.want(200, "GET", roomPath("chat", "notice"), token, nil); out["can_write"] != false || out["can_react"] != true {
		t.Error(out)
	}
	e.post("chat", "notice", e.user("chat", "w", "writer"), "news")
	if r = e.want(200, "PATCH", adminRoom("chat", "notice"), e.admin, obj{"write": nil}); r["write"] != nil {
		t.Error(r)
	}
	id := e.post("chat", "notice", token, "me too")

	// Closed: nothing but taking back.
	e.want(200, "PATCH", adminRoom("chat", "notice"), e.mod, obj{"closed": true})
	e.refused("forbidden", "chat", "notice", token)
	e.want(403, "POST", roomPath("chat", "notice")+"/events", token, related("m.reaction", id, "key", "+"))
	e.want(200, "POST", roomPath("chat", "notice")+"/events", token, related("m.redaction", id))
	if out := e.want(200, "GET", roomPath("chat", "notice"), token, nil); out["closed"] != true || out["can_react"] != false {
		t.Error(out)
	}
	e.want(200, "PATCH", adminRoom("chat", "notice"), e.mod, obj{"closed": false})
	e.post("chat", "notice", token, "open")

	for _, body := range []any{obj{}, obj{"write": "nobody"}, obj{"closed": "x"}} {
		e.want(400, "PATCH", adminRoom("chat", "notice"), e.admin, body)
	}

	// Deleted, and started over.
	e.want(204, "DELETE", adminRoom("chat", "notice"), e.admin, nil)
	for s.next("room")["deleted"] != true {
	}
	e.want(404, "DELETE", adminRoom("chat", "notice"), e.admin, nil)
	e.post("chat", "notice", token, "again")
	if ev := s.next("event"); ev["event"].(obj)["seq"] != 1.0 {
		t.Error(ev)
	}
	if out := e.want(200, "GET", e.of(e.a, "/log?limit=1"), e.admin, nil); names(out, "log", "action") != "delete_room" ||
		names(out, "log", "by") != "staff/ann" || out["next"] == nil {
		t.Error(out)
	}
}

func TestAdminGrants(t *testing.T) {
	e := startAdmin(t)
	who, token := e.whoami("news", "s")
	e.refused("forbidden", "news", "r", token)

	// In one room, for a session that is open already.
	g := e.want(200, "POST", e.of(e.a, "/grants"), e.admin, obj{"participant": who, "role": "writer", "board": "news", "room": "r"})
	e.post("news", "r", token, "x")
	e.refused("forbidden", "news", "other", token)
	if out := e.want(200, "GET", roomPath("news", "r"), token, nil); out["can_write"] != true {
		t.Error(out)
	}
	again := e.want(200, "POST", e.of(e.a, "/grants"), e.admin, obj{"participant": who, "role": "writer", "board": "news", "room": "r"})
	if again["id"] != g["id"] {
		t.Error("granted twice", again)
	}
	e.want(204, "DELETE", e.of(e.a, fmt.Sprintf("/grants/%.0f", g["id"])), e.admin, nil)
	e.want(404, "DELETE", e.of(e.a, fmt.Sprintf("/grants/%.0f", g["id"])), e.admin, nil)
	e.refused("forbidden", "news", "r", token)

	// On the board, for a user of the site who was never here, by the site's id.
	e.want(200, "POST", e.of(e.a, "/grants"), e.admin, obj{"user": "u1", "role": "moderator", "board": "news"})
	u := e.user("news", "u1")
	id := e.post("news", "any", u, "x")
	e.post("news", "any", e.user("news", "w", "writer"), "y")
	e.want(200, "POST", roomPath("news", "any")+"/events", u, related("m.redaction", id))
	if out := e.want(200, "GET", e.of(e.a, "/grants?user=u1&board=news&role=moderator"), e.mod, nil); names(out, "grants", "name") != "u1" {
		t.Error(out)
	}

	// A new session says so, though its token does not.
	e.want(200, "POST", e.of(e.a, "/grants"), e.admin, obj{"participant": who, "role": "writer", "board": "news"})
	out := e.want(200, "POST", "/v1/session", "", obj{"board": "news", "seed": "s"})
	if out["can_write"] != true || fmt.Sprint(out["participant"].(obj)["roles"]) != "[writer]" {
		t.Error(out)
	}
	if sess, err := e.api.Sessions.Verify(out["token"].(string)); err != nil || len(sess.Participant.Roles) != 0 {
		t.Error(sess, err)
	}

	for name, body := range map[string]obj{
		"role":        {"participant": who, "role": "king", "board": "news"},
		"participant": {"participant": "x", "role": "writer", "board": "news"},
		"both":        {"participant": who, "user": "u", "role": "writer", "board": "news"},
		"no board":    {"participant": who, "role": "writer"},
	} {
		if st, out, _ := e.call("POST", e.of(e.a, "/grants"), e.admin, body); st != 400 {
			t.Error(name, st, out)
		}
	}
}

func TestAdminBans(t *testing.T) {
	one := startAdmin(t)
	two := startAdminWith(t, one.run, one.bus)
	e := one
	who, token := e.whoami("chat", "s")
	other := e.anon("chat", "other")
	ban := func(o obj) string {
		t.Helper()
		o["participant"] = who
		return e.of(e.a, fmt.Sprintf("/bans/%.0f", e.want(200, "POST", e.of(e.a, "/bans"), e.mod, o)["id"]))
	}

	// A mute refuses sends and nothing else, in every process at once.
	two.post("chat", "r", token, "before") // and is remembered there
	here, there := e.join(token, "chat", "r"), two.join(token, "chat", "r")
	bystander := two.join(other, "chat", "r")
	until := time.Now().Add(time.Hour).UTC().Truncate(time.Second)
	mute := ban(obj{"kind": "mute", "board": "chat", "expires_at": until})
	for _, p := range []*adminEnv{one, two} {
		if er := p.refused("muted", "chat", "r", token); er["until"] != until.Format(time.RFC3339) {
			t.Error(er)
		}
	}
	two.post("open", "r", e.anon("open", "s"), "elsewhere")
	there.send(obj{"op": "send", "ref": 1, "board": "chat", "room": "r", "event": message("x")})
	if c := there.next("err")["code"]; c != "muted" {
		t.Error(c)
	}
	e.anon("chat", "s")
	e.want(204, "DELETE", mute, e.mod, nil)
	two.post("chat", "r", token, "after")

	// A ban from a room closes the sockets that are in it.
	elsewhere := two.join(token, "chat", "lounge")
	room := ban(obj{"kind": "ban", "board": "chat", "room": "r"})
	for _, s := range []*socket{here, there} {
		if c := s.next("bye")["code"]; c != "banned" {
			t.Error(c)
		}
		s.closed()
	}
	two.refused("banned", "chat", "r", token)
	elsewhere.send(obj{"op": "sub", "board": "chat", "room": "r"})
	if c := elsewhere.next("err")["code"]; c != "banned" {
		t.Error(c)
	}
	two.post("chat", "lounge", token, "x")

	// A ban from the tenant closes them all, and no session opens on any board.
	all := ban(obj{"kind": "ban", "reason": "spam"})
	if c := elsewhere.next("bye")["code"]; c != "banned" {
		t.Error(c)
	}
	for _, b := range []string{"chat", "open"} {
		st, out, _ := two.call("POST", "/v1/session", "", obj{"board": b, "seed": "s"})
		if st != 403 || out["error"].(obj)["code"] != "banned" {
			t.Error(st, out)
		}
	}
	s := two.dial()
	s.send(obj{"op": "hello", "token": token})
	if c := s.next("bye")["code"]; c != "banned" {
		t.Error(c)
	}
	s.closed()

	list := e.want(200, "GET", e.of(e.a, "/bans?participant="+who), e.mod, nil)
	if names(list, "bans", "reason") != "spam " || names(list, "bans", "created_by") != "staff/moe staff/moe" {
		t.Error(list)
	}
	if out := e.want(200, "GET", e.of(e.a, "/bans?room=r&board=chat&kind=ban"), e.mod, nil); len(out["bans"].([]any)) != 1 {
		t.Error(out)
	}
	e.want(204, "DELETE", all, e.mod, nil)
	e.want(204, "DELETE", room, e.mod, nil)
	two.join(token, "chat", "r")
	two.post("chat", "r", token, "forgiven")

	// One ends by itself.
	ban(obj{"kind": "ban", "expires_at": time.Now().Add(time.Second)})
	two.refused("banned", "chat", "r", token)
	time.Sleep(1100 * time.Millisecond)
	two.post("chat", "r", token, "over")
	if out := e.want(200, "GET", e.of(e.a, "/bans"), e.mod, nil); len(out["bans"].([]any)) != 0 {
		t.Error(out)
	}

	bystander.send(obj{"op": "ping"})
	bystander.next("pong")

	for name, body := range map[string]obj{
		"kind":     {"participant": who, "kind": "x"},
		"over":     {"participant": who, "kind": "ban", "expires_at": time.Now().Add(-time.Hour)},
		"no board": {"participant": who, "kind": "ban", "room": "r"},
		"nobody":   {"kind": "ban"},
	} {
		if st, out, _ := e.call("POST", e.of(e.a, "/bans"), e.admin, body); st != 400 {
			t.Error(name, st, out)
		}
	}
}

func TestAdminRedact(t *testing.T) {
	e := startAdmin(t)
	token := e.anon("chat", "s")
	id := e.post("chat", "r", token, "bad")
	s := e.join(token, "chat", "r")
	path := adminRoom("chat", "r") + "/events/" + id + "/redact"
	ev := e.want(200, "POST", path, e.mod, obj{"reason": "rude"})["event"].(obj)
	if ev["type"] != "m.redaction" || ev["target"] != id || ev["seq"] != 2.0 {
		t.Error(ev)
	}
	heard := s.next("event")["event"].(obj)
	if sender := heard["sender"].(obj); heard["target"] != id || sender["kind"] != "staff" || sender["name"] != "staff" {
		t.Error(heard)
	}
	m := e.want(200, "GET", roomPath("chat", "r")+"/events", token, nil)["events"].([]any)[0].(obj)
	if m["redacted"] != true || m["body"] != nil {
		t.Error(m)
	}
	e.want(409, "POST", path, e.mod, nil)
	e.want(404, "POST", adminRoom("chat", "r")+"/events/"+uuid.NewString()+"/redact", e.mod, nil)

	log := e.want(200, "GET", e.of(e.a, "/log"), e.admin, nil)["log"].([]any)
	if len(log) != 1 {
		t.Fatal(log) // the refused ones are not in it
	}
	if l := log[0].(obj); l["by"] != "staff/moe" || l["event"] != id || l["detail"].(obj)["reason"] != "rude" {
		t.Error(l)
	}
	if out := e.want(200, "GET", e.of(e.a, "/participants"), e.mod, nil); len(out["participants"].([]any)) != 1 {
		t.Error("staff are no participants", out)
	}
}

func TestAdminParticipants(t *testing.T) {
	e := startAdmin(t)
	named := func(seed, name string) string {
		out := e.want(200, "POST", "/v1/session", "", obj{"board": "chat", "seed": seed, "name": name})
		e.post("chat", "r", out["token"].(string), "by "+name)
		return out["participant"].(obj)["id"].(string)
	}
	named("1", "Kim_a")
	kim := named("2", "KIM_b")
	named("3", "Kimchi")
	u := e.user("chat", "u1")
	first := e.post("chat", "r", u, "1")
	e.post("open", "q", e.user("open", "u1"), "2")
	e.want(200, "POST", roomPath("chat", "r")+"/events", u, related("m.reaction", first, "key", "+"))

	find := func(q string) string {
		t.Helper()
		return names(e.want(200, "GET", e.of(e.a, "/participants?"+q), e.mod, nil), "participants", "name")
	}
	for q, want := range map[string]string{
		"":                      "u1 Kimchi KIM_b Kim_a",
		"name=kim_":             "Kim_a KIM_b", // the _ is itself
		"name=kim":              "Kim_a KIM_b Kimchi",
		"name=kim&kind=user":    "",
		"kind=user":             "u1",
		"user=u1":               "u1",
		"id=" + kim:             "KIM_b",
		"id=" + kim + "&name=u": "",
	} {
		if got := find(q); got != want {
			t.Errorf("%s: want %q, got %q", q, want, got)
		}
	}
	for _, q := range []string{"name=kim", ""} {
		var got []string
		cursor := ""
		for range 5 {
			out := e.want(200, "GET", e.of(e.a, "/participants?limit=1&"+q+"&cursor="+cursor), e.mod, nil)
			got = append(got, names(out, "participants", "name"))
			if out["next"] == nil {
				break
			}
			cursor = out["next"].(string)
		}
		if g := strings.Join(got, " "); g != find(q) {
			t.Errorf("%s in pages: %s", q, g)
		}
	}
	e.want(400, "GET", e.of(e.a, "/participants?kind=x"), e.mod, nil)

	id := session.ParticipantID(e.a, session.KindUser, "u1")
	out := e.want(200, "GET", e.of(e.a, "/participants/"+id), e.mod, nil)
	if p := out["participant"].(obj); p["user"] != "u1" || p["kind"] != "user" {
		t.Error(p)
	}
	if evs := out["events"].([]any); len(evs) != 2 || evs[0].(obj)["board"] != "open" || evs[1].(obj)["event"].(obj)["body"] != "1" {
		t.Error(evs) // the reaction is not in it
	}
	page := e.want(200, "GET", e.of(e.a, "/participants/"+id+"/events?limit=1"), e.mod, nil)
	page = e.want(200, "GET", e.of(e.a, "/participants/"+id+"/events?limit=1&cursor="+page["next"].(string)), e.mod, nil)
	if evs := page["events"].([]any); len(evs) != 1 || evs[0].(obj)["room"] != "r" || page["next"] != nil {
		t.Error(page)
	}
	e.want(404, "GET", e.of(e.a, "/participants/"+session.ParticipantID(e.a, "user", "nobody")), e.mod, nil)
	e.want(400, "GET", e.of(e.a, "/participants/x"), e.mod, nil)
}

func TestAdminUsage(t *testing.T) {
	one := startAdmin(t)
	two := startAdminWith(t, one.run, one.bus)
	e := one
	e.post("chat", "r", e.anon("chat", "1"), "1234")
	two.post("chat", "q", e.anon("chat", "1"), "1234") // the same one elsewhere
	two.post("chat", "q", e.anon("chat", "2"), "12")
	e.post("open", "r", e.anon("open", "1"), "1") // is one of the tenant's still
	for _, p := range []*adminEnv{one, two, one} {
		if err := p.api.Store.FlushUsage(t.Context()); err != nil {
			t.Fatal(err)
		}
	}

	check := func(path string, rooms, events, bytes, active float64) {
		t.Helper()
		out := e.want(200, "GET", path, e.mod, nil)
		if tot := out["totals"].(obj); tot["rooms"] != rooms || tot["events"] != events || tot["bytes"] != bytes || tot["last_activity"] == nil {
			t.Errorf("%s: %v", path, tot)
		}
		// Around midnight it may be two days.
		var ev, by, ac float64
		for _, d := range out["days"].([]any) {
			d := d.(obj)
			ev, by, ac = ev+d["events"].(float64), by+d["bytes"].(float64), ac+d["active"].(float64)
		}
		if ev != events || by != bytes || ac != active {
			t.Errorf("%s: %v", path, out["days"])
		}
	}
	check("/v1/admin/boards/chat/usage", 2, 3, 10, 2)
	check(e.of(e.a, "/usage"), 3, 4, 11, 2)
	if out := e.want(200, "GET", e.of(e.a, "/usage"), e.mod, nil); names(out, "boards", "board") != "chat open" {
		t.Error(out)
	}
	if out := e.want(200, "GET", e.of(e.a, "/usage?from=2020-01-01&to=2020-01-31"), e.mod, nil); len(out["days"].([]any)) != 0 {
		t.Error(out)
	}
	for _, q := range []string{"from=x", "to=2020-01-01&from=2020-01-02", "from=2020-01-01&to=2022-01-01"} {
		e.want(400, "GET", e.of(e.a, "/usage?"+q), e.mod, nil)
	}

	if out := e.want(200, "GET", "/v1/admin/usage", e.operator, nil); len(out["days"].([]any)) == 0 {
		t.Error(out)
	}
	found := false
	for cursor, n := "", 0; n < 1000; n++ {
		out := e.want(200, "GET", "/v1/admin/tenants?limit=20&cursor="+cursor, e.operator, nil)
		for _, v := range out["tenants"].([]any) {
			if v := v.(obj); v["tenant"] == e.a {
				found = v["rooms"] == 3.0 && v["bytes"] == 11.0
			}
		}
		if out["next"] == nil {
			break
		}
		cursor = out["next"].(string)
	}
	if !found {
		t.Error("the tenant is not listed")
	}
}

func TestAdminStats(t *testing.T) {
	e := startAdmin(t)
	s := e.join(e.anon("chat", "1"), "chat", "a")
	s.send(obj{"op": "sub", "board": "chat", "room": "b"})
	s.next("sub")
	e.join(e.anon("chat", "2"), "chat", "a")
	out := e.want(200, "GET", "/v1/admin/stats", e.operator, nil)
	if out["connections"] != 2.0 || out["subscriptions"] != 3.0 || out["rooms"] != 2.0 || out["version"] == "" ||
		out["bus"] != "unknown" || out["database"].(obj)["max"].(float64) < 1 {
		t.Error(out)
	}
}

// What staff do on one server is heard by the other over NATS.
func TestAdminOnNATS(t *testing.T) {
	ns := serveNATS(t, -1)
	run := uuid.NewString()
	on := func() *adminEnv {
		b, err := natsbus.Connect(natsbus.Options{URL: ns.ClientURL()})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { b.Close() })
		e := startAdminWith(t, run, &flakyBus{Bus: b})
		if err := b.Flush(t.Context()); err != nil {
			t.Fatal(err)
		}
		return e
	}
	one, two := on(), on()
	who, token := one.whoami("chat", "s")
	two.post("chat", "r", token, "is remembered here")
	s := two.join(token, "chat", "r")
	other := two.join(two.anon("chat", "o"), "chat", "r")

	one.want(200, "PATCH", adminRoom("chat", "r"), one.mod, obj{"closed": true})
	if f := s.next("room"); f["closed"] != true {
		t.Error(f)
	}
	two.refused("forbidden", "chat", "r", token)
	one.want(200, "PATCH", adminRoom("chat", "r"), one.mod, obj{"closed": false})
	for s.next("room")["closed"] != false {
	}

	one.want(200, "POST", one.of(one.a, "/bans"), one.mod, obj{"participant": who, "kind": "ban"})
	if c := s.next("bye")["code"]; c != "banned" {
		t.Error(c)
	}
	s.closed()
	two.refused("banned", "chat", "r", token)
	other.send(obj{"op": "ping"})
	other.next("pong")
}

// deafBus is one whose connection is down.
type deafBus struct{ bus.Bus }

func (deafBus) Publish(context.Context, string, []byte) error { return errors.New("down") }

// A ban works in the process that serves it while the bus is down.
func TestAdminWithoutBus(t *testing.T) {
	e := startAdminWith(t, uuid.NewString(), &flakyBus{Bus: deafBus{bus.NewLocal()}})
	who, token := e.whoami("chat", "s")
	s := e.join(token, "chat", "r")
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": who, "kind": "ban"})
	if c := s.next("bye")["code"]; c != "banned" {
		t.Error(c)
	}
}
