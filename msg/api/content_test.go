package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/files"
	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/preview"
	"github.com/lesomnus/flux/msg/retention"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/msg/webhook"
)

type contentEnv struct {
	*adminEnv
	backend files.Backend
}

// startContent has boards with what messages may have in them. Previews are looked at from
// any address when private.
func startContent(t *testing.T, private bool) *contentEnv {
	t.Helper()
	e := &contentEnv{adminEnv: startAdmin(t)}
	doc := fmt.Sprintf(`
operators: [{name: op, token: %[7]s}]
tenants:
  - id: %[1]s
    secret: 0123456789abcdef
    keys: [{kid: k1, alg: HS256, secret: "%[6]s"}]
    staff: [{name: ann, role: admin, token: %[3]s}, {name: moe, role: moderator, token: %[4]s}]
  - id: %[2]s
    secret: 0123456789abcdef
    staff: [{name: sam, role: admin, token: %[5]s}]
boards:
  - {id: rich, tenant: %[1]s, preset: chat, public_read: true, moderation: {hide_after: 1, max_links: 9}, render: {format: markdown, previews: 3, polls: anyone, vote: anyone}}
  - {id: strict, tenant: %[1]s, render: {format: plain, polls: writers, reactions: ["👍", ":*:"]}}
  - {id: vetted, tenant: %[1]s, moderation: {mode: hold_all}, render: {polls: anyone, vote: anyone}}
  - {id: proxied, tenant: %[1]s, render: {previews: 1, preview_images: proxy}}
  - {id: chat, tenant: %[1]s}
  - {id: theirs, tenant: %[2]s, render: {previews: 1, reactions: [":*:"]}}
`, e.a, e.b, e.admin, e.mod, e.stranger, userSecret, e.operator)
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
	d, err := files.NewDir(t.TempDir())
	if err == nil {
		err = d.Check(t.Context())
	}
	if err != nil {
		t.Fatal(err)
	}
	e.backend = d
	secrets := [][]byte{[]byte("secret")}
	if e.api.Files, err = files.New(files.Config{Backend: d, URL: e.url, Secrets: secrets}); err != nil {
		t.Fatal(err)
	}
	e.dir = path
	e.api.Directory, e.api.Admin, e.api.Sessions = dir, dir, issuer
	e.api.Previews = preview.New(preview.Config{
		Store: e.api.Store, Directory: dir, URL: e.url, Private: private, Metrics: metrics.New(),
	})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { e.api.Previews.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
	return e
}

func (e *env) sendTo(status int, board, token string, ev obj) obj {
	e.Helper()
	return e.want(status, "POST", roomPath(board, "r")+"/events", token, ev)
}

func (e *env) one(board, token, id string) obj {
	e.Helper()
	for _, v := range e.want(200, "GET", roomPath(board, "r")+"/events?limit=200", token, nil)["events"].([]any) {
		if v.(obj)["id"] == id {
			return v.(obj)
		}
	}
	e.Fatalf("no message %s", id)
	return nil
}

func (e *env) log(board, token string) []obj {
	e.Helper()
	var out []obj
	for _, v := range e.want(200, "GET", roomPath(board, "r")+"/events?view=log&limit=200", token, nil)["events"].([]any) {
		out = append(out, v.(obj))
	}
	return out
}

func poll(kv ...any) obj {
	p := obj{"options": []string{"yes", "no", "maybe"}}
	for i := 0; i < len(kv); i += 2 {
		p[kv[i].(string)] = kv[i+1]
	}
	m := message("Shall we?")
	m["poll"] = p
	return m
}

func vote(on any, options ...int) obj { return related("m.vote", on, "options", options) }

func votesOf(ev obj) string {
	p := ev["poll"].(obj)
	return fmt.Sprint(p["votes"], " of ", p["voters"])
}

func reasonOf(out obj) any { return out["error"].(obj)["reason"] }

func TestPoll(t *testing.T) {
	e := startContent(t, false)
	a, b := e.anon("rich", "a"), e.anon("rich", "b")
	p := poll()
	if ev := e.sendTo(200, "rich", a, p)["event"].(obj); votesOf(ev) != "[0 0 0] of 0" || ev["poll"].(obj)["closed"] != false {
		t.Error(ev)
	}
	first := vote(p["id"], 1)
	if out := e.sendTo(200, "rich", a, first); fmt.Sprint(out["event"].(obj)["options"]) != "[1]" {
		t.Error(out)
	}
	if out := e.sendTo(200, "rich", a, first); out["duplicate"] != true {
		t.Error(out)
	}
	if out := e.sendTo(409, "rich", a, vote(p["id"], 0)); out["error"].(obj)["event_id"] != first["id"] {
		t.Error(out)
	}
	e.sendTo(200, "rich", b, vote(p["id"], 0))
	if got := e.one("rich", a, p["id"].(string)); votesOf(got) != "[1 1 0] of 2" || got["my_vote"].(obj)["id"] != first["id"] {
		t.Error(got)
	}
	if got := e.one("rich", "", p["id"].(string)); got["my_vote"] != nil {
		t.Error(got)
	}
	// Changing one's mind.
	e.sendTo(200, "rich", a, related("m.redaction", first["id"]))
	e.sendTo(200, "rich", a, vote(p["id"], 2))
	out := e.want(200, "GET", roomPath("rich", "r")+"/events/"+p["id"].(string)+"/poll", a, nil)
	if votesOf(out) != "[1 0 1] of 2" || fmt.Sprint(out["my_vote"].(obj)["options"]) != "[2]" {
		t.Error(out)
	}

	for name, tt := range map[string]struct {
		status int
		ev     obj
	}{
		"two of one":       {400, vote(p["id"], 0, 1)},
		"no such option":   {400, vote(p["id"], 3)},
		"below":            {400, vote(p["id"], -1)},
		"none":             {400, vote(p["id"])},
		"twice":            {400, vote(p["id"], 1, 1)},
		"no target":        {404, vote(uuid.NewString(), 1)},
		"reaction on vote": {400, related("m.reaction", first["id"], "key", "x")},
		"one option":       {400, poll("options", []string{"a"})},
		"same options":     {400, poll("options", []string{"a", " a"})},
		"many options":     {413, poll("options", strings.Split(strings.Repeat("a,", 21), ","))},
		"long option":      {413, poll("options", []string{"a", strings.Repeat("x", 201)})},
		"lines":            {400, poll("options", []string{"a", "b\nc"})},
		"results":          {400, poll("results", "x")},
		"soon":             {400, poll("closes_in", 1)},
		"no question":      {400, obj{"id": uuid.NewString(), "type": "m.message", "poll": obj{"options": []string{"a", "b"}}}},
		"by the server":    {400, related("m.preview", p["id"], "content", obj{"previews": []any{}})},
	} {
		if got, out, _ := e.call("POST", roomPath("rich", "r")+"/events", b, tt.ev); got != tt.status {
			t.Errorf("%s: %d %v", name, got, out)
		}
	}

	e.sendTo(400, "rich", a, related("m.edit", p["id"], "body", "x")) // not under those who voted

	// Closing it.
	e.sendTo(403, "rich", b, related("m.poll_close", p["id"]))
	e.sendTo(200, "rich", a, related("m.poll_close", p["id"]))
	e.sendTo(409, "rich", a, related("m.poll_close", p["id"]))
	e.sendTo(403, "rich", e.anon("rich", "c"), vote(p["id"], 0))
	mine := e.one("rich", a, p["id"].(string))["my_vote"].(obj)["id"]
	e.sendTo(403, "rich", a, related("m.redaction", mine))
	q := poll()
	e.sendTo(200, "rich", a, q)
	e.want(200, "POST", adminRoom("rich", "r")+"/events/"+q["id"].(string)+"/close_poll", e.mod, nil)
	if got := e.one("rich", a, q["id"].(string)); got["poll"].(obj)["closed"] != true {
		t.Error(got)
	}

	// Who may.
	e.sendTo(403, "strict", e.anon("strict", "a"), poll())
	w := poll()
	e.sendTo(200, "strict", e.user("strict", "w", "writer"), w)
	e.sendTo(403, "strict", e.anon("strict", "a"), vote(w["id"], 0))
	e.sendTo(200, "strict", e.user("strict", "u"), vote(w["id"], 0))
	e.sendTo(403, "chat", e.user("chat", "w", "writer"), poll())

	// Redacted, with all of it.
	e.sendTo(200, "rich", a, related("m.redaction", p["id"]))
	if got := e.one("rich", a, p["id"].(string)); got["poll"] != nil {
		t.Error(got)
	}
	e.want(404, "GET", roomPath("rich", "r")+"/events/"+p["id"].(string)+"/poll", a, nil)
}

// Of a poll that is neither named nor open nobody is told who voted for what, by nothing.
func TestSecretPoll(t *testing.T) {
	e := startContent(t, false)
	a := e.anon("rich", "a")
	who, b := e.whoami("rich", "b")
	c := e.join(e.anon("rich", "c"), "rich", "r")
	p := poll("results", "voted", "multiple", true)
	id := p["id"].(string)
	e.sendTo(200, "rich", a, p)
	v := vote(id, 2, 0)
	e.sendTo(200, "rich", b, v)
	e.sendTo(200, "rich", b, related("m.redaction", v["id"]))
	v = vote(id, 1)
	e.sendTo(200, "rich", b, v)

	secret := func(where string, ev obj, staff bool) {
		t.Helper()
		if raw, _ := json.Marshal(ev); strings.Contains(string(raw), who) || ev["sender"].(obj)["id"] != "voter" {
			t.Errorf("%s: %s", where, raw)
		}
		if (ev["options"] != nil) != staff {
			t.Errorf("%s: %v", where, ev["options"])
		}
	}
	seen := 0
	for seen < 3 {
		ev := c.next("event")["event"].(obj)
		if ev["type"] == "m.vote" || ev["type"] == "m.redaction" {
			secret("socket", ev, false)
			seen++
		}
	}
	for _, token := range []string{a, ""} {
		es := e.log("rich", token)
		if len(es) != 4 {
			t.Fatal(es)
		}
		for _, ev := range es[1:] {
			secret("log", ev, false)
		}
	}
	for _, v := range e.want(200, "GET", adminRoom("rich", "r")+"/events?view=log", e.admin, nil)["events"].([]any)[1:] {
		secret("staff", v.(obj), true)
	}
	for _, l := range ofKind(e.lines(e.of(e.a, "/export"), e.admin), "event")[1:] {
		secret("export", l["event"].(obj), true)
	}
	if got := e.want(200, "GET", e.of(e.a, "/participants/"+who+"/events"), e.mod, nil)["events"].([]any); len(got) != 0 {
		t.Error(got)
	}
	// It is theirs, so their export has it.
	if got := ofKind(e.lines(e.of(e.a, "/participants/"+who+"/export"), e.admin), "event"); len(got) != 3 {
		t.Error(got)
	}
	// The results are for those who voted.
	if got := e.one("rich", a, id); votesOf(got) != "<nil> of 1" {
		t.Error(got)
	}
	if got := e.one("rich", b, id); votesOf(got) != "[0 1 0] of 1" {
		t.Error(got)
	}
	path := roomPath("rich", "r") + "/events/" + id
	if got := e.want(200, "GET", path+"/poll", a, nil); votesOf(got) != "<nil> of 1" {
		t.Error(got)
	}
	e.want(403, "GET", path+"/votes", b, nil)
	e.sendTo(200, "rich", a, related("m.poll_close", id))
	if got := e.one("rich", "", id); votesOf(got) != "[0 1 0] of 1" {
		t.Error(got)
	}
	e.want(403, "GET", path+"/votes", b, nil)

	// Erasing takes the vote away, though the poll is closed.
	e.want(200, "POST", e.of(e.a, "/participants/"+who+"/erase"), e.admin, nil)
	if got := e.one("rich", "", id); votesOf(got) != "[0 0 0] of 0" {
		t.Error(got)
	}
	if n := e.scalar(`SELECT count(*) FROM events WHERE sender_id = $1`, who); n != 0 {
		t.Error(n)
	}
}

func TestNamedPoll(t *testing.T) {
	e := startContent(t, false)
	a := e.anon("rich", "a")
	p := poll("named", true, "multiple", true)
	e.sendTo(200, "rich", a, p)
	for i := range 5 {
		e.sendTo(200, "rich", e.anon("rich", fmt.Sprint("v", i)), vote(p["id"], i%3, (i+1)%3))
	}
	path := roomPath("rich", "r") + "/events/" + p["id"].(string) + "/votes"
	out := e.want(200, "GET", path+"?limit=3", "", nil)
	if len(out["votes"].([]any)) != 3 || out["next"] == nil {
		t.Fatal(out)
	}
	out = e.want(200, "GET", path+"?limit=3&cursor="+out["next"].(string), "", nil)
	last := out["votes"].([]any)[1].(obj)
	if len(out["votes"].([]any)) != 2 || out["next"] != nil || fmt.Sprint(last["options"]) != "[0 1]" || last["participant"].(obj)["name"] == "voter" {
		t.Error(out)
	}
	if es := e.log("rich", ""); es[1]["sender"].(obj)["id"] == "voter" || es[1]["options"] == nil {
		t.Error(es[1])
	}
	// A vote is not to be had without its poll's room.
	e.want(404, "GET", "/v1/boards/rich/rooms/other/events/"+p["id"].(string)+"/votes", "", nil)
}

// Many votes of one participant at once are one.
func TestOneVote(t *testing.T) {
	e := startContent(t, false)
	a := e.anon("rich", "a")
	p := poll()
	e.sendTo(200, "rich", a, p)
	var (
		wg sync.WaitGroup
		ok atomic.Int32
	)
	for i := range 20 {
		wg.Go(func() {
			if got, _, _ := e.call("POST", roomPath("rich", "r")+"/events", a, vote(p["id"], i%3)); got == 200 {
				ok.Add(1)
			}
		})
	}
	wg.Wait()
	if got := e.one("rich", a, p["id"].(string)); ok.Load() != 1 || got["poll"].(obj)["voters"] != 1.0 {
		t.Error(ok.Load(), got)
	}
}

func TestPollWaitsAndIsHidden(t *testing.T) {
	e := startContent(t, false)
	a := e.anon("vetted", "a")
	p := poll("closes_in", 3600)
	if ev := e.sendTo(200, "vetted", a, p)["event"].(obj); ev["held"] != true || len(ev["poll"].(obj)["options"].([]any)) != 3 {
		t.Error(ev)
	}
	held := e.want(200, "GET", e.of(e.a, "/held"), e.mod, nil)["held"].([]any)[0].(obj)
	out := e.want(200, "POST", e.of(e.a, "/held/approve"), e.mod, obj{"ids": []any{held["id"]}})
	ev := out["results"].([]any)[0].(obj)["event"].(obj)
	at, _ := time.Parse(time.RFC3339, ev["poll"].(obj)["closes_at"].(string))
	if left := time.Until(at); left < 59*time.Minute || left > time.Hour {
		t.Error(left)
	}

	e.want(200, "POST", "/v1/admin/boards/rich/filters", e.mod, obj{"patterns": []string{"rude"}, "action": "reject"})
	if out := e.sendTo(400, "rich", e.anon("rich", "a"), poll("options", []string{"a", "so rude"})); reasonOf(out) != "blocked_word" {
		t.Error(out)
	}
	p = poll()
	e.sendTo(200, "rich", e.anon("rich", "a"), p)
	e.want(200, "POST", roomPath("rich", "r")+"/events/"+p["id"].(string)+"/report", e.anon("rich", "b"), nil)
	if got := e.one("rich", e.anon("rich", "b"), p["id"].(string)); got["poll"] != nil {
		t.Error(got)
	}
	e.want(404, "GET", roomPath("rich", "r")+"/events/"+p["id"].(string)+"/poll", "", nil)
	e.sendTo(403, "rich", e.anon("rich", "c"), vote(p["id"], 0))
}

func emojiPNG(side int) string {
	var b bytes.Buffer
	png.Encode(&b, image.NewGray(image.Rect(0, 0, side, side)))
	return b.String()
}

func TestEmoji(t *testing.T) {
	e := startContent(t, false)
	board, tenant := "/v1/admin/boards/strict/emoji", e.of(e.a, "/emoji")
	put := func(status int, path, token, body string) obj {
		t.Helper()
		return e.want(status, "PUT", path, token, body)
	}
	a := e.anon("strict", "a")
	m := e.post("strict", "r", a, "x")
	react := func(status int, key string) obj {
		t.Helper()
		return e.sendTo(status, "strict", a, related("m.reaction", m, "key", key))
	}
	if out := react(400, ":party:"); reasonOf(out) != "reaction_not_allowed" {
		t.Error(out)
	}
	put(200, tenant+"/party", e.mod, emojiPNG(8))
	mine := put(200, board+"/party", e.mod, emojiPNG(16))
	put(200, tenant+"/wave", e.mod, emojiPNG(8))
	if mine["width"] != 16.0 || mine["shared"] != false || mine["created_by"] != "staff/moe" {
		t.Error(mine)
	}
	out := e.want(200, "GET", "/v1/boards/strict/emoji", a, nil)
	if names(out, "emoji", "name") != "party wave" || names(out, "emoji", "width") != "16 8" || names(out, "emoji", "shared") != "false true" {
		t.Error(out)
	}
	if strings.Contains(fmt.Sprint(out), "moe") {
		t.Error(out)
	}
	res, err := http.Get(out["emoji"].([]any)[0].(obj)["url"].(string))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	if string(raw) != emojiPNG(16) || res.Header.Get("Content-Type") != "image/png" || res.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Error(res.Status, res.Header)
	}
	if n := e.want(200, "GET", e.of(e.a, "/usage"), e.mod, nil)["totals"].(obj)["files"]; n != 1.0 { // that of a board with rooms
		t.Error(n)
	}

	react(400, "👎")
	react(200, "👍")
	e.api.Store.ForgetTenant(e.a) // or it is known in half a minute
	party := react(200, ":party:")["event"].(obj)
	react(400, ":nope:")

	// Removed: what is there stays, and can be taken back.
	e.want(204, "DELETE", board+"/party", e.mod, nil)
	e.want(204, "DELETE", tenant+"/party", e.mod, nil)
	e.want(404, "DELETE", tenant+"/party", e.mod, nil)
	react(400, ":party:")
	if got := e.one("strict", a, m); got["reactions"].(obj)[":party:"] != 1.0 {
		t.Error(got)
	}
	e.sendTo(200, "strict", a, related("m.redaction", party["id"]))
	if n, err := files.NewCleaner(e.api.Store, e.backend, 0, nil, nil).Clean(t.Context()); err != nil || n < 2 {
		t.Error(n, err)
	}
	if res, _ := http.Get(mine["url"].(string)); res.StatusCode != 404 {
		t.Error(res.Status)
	}

	for name, tt := range map[string]struct {
		status     int
		name, body string
	}{
		"svg":        {400, "x1", `<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>`},
		"html":       {400, "x1", "<html>"},
		"empty":      {400, "x1", ""},
		"wide":       {413, "x1", emojiPNG(1025)},
		"large":      {413, "x1", emojiPNG(8) + strings.Repeat("x", maxEmojiBytes)},
		"upper case": {400, "Party", emojiPNG(8)},
		"short":      {400, "x", emojiPNG(8)},
	} {
		if got, out, _ := e.call("PUT", board+"/"+tt.name, e.mod, tt.body); got != tt.status {
			t.Errorf("%s: %d %v", name, got, out)
		}
	}

	// Of another tenant.
	id := e.want(200, "GET", board, e.mod, nil)["emoji"].([]any)[0].(obj)["url"].(string)
	id = id[strings.LastIndex(id, "/")+1:]
	e.want(404, "GET", "/v1/boards/theirs/emoji/"+id, "", nil)
	put(404, board+"/evil", e.stranger, emojiPNG(8))
	put(404, tenant+"/evil", e.stranger, emojiPNG(8))
	if out := e.want(200, "GET", "/v1/admin/boards/theirs/emoji", e.stranger, nil); len(out["emoji"].([]any)) != 0 {
		t.Error(out)
	}
}

func TestSystemMessage(t *testing.T) {
	e := startContent(t, false)
	path := adminRoom("rich", "r") + "/messages"
	who, a := e.whoami("rich", "a")
	c := e.join(a, "rich", "r")
	m := message("Ann joined")
	m["as"], m["silent"], m["mentions"] = obj{"id": "greeter", "name": "Greeter", "avatar": "https://x.example/a.png"}, true, []string{who}
	ev := e.want(200, "POST", path, e.admin, m)["event"].(obj)
	from := ev["sender"].(obj)
	if from["kind"] != "system" || from["id"] != "system:greeter" || from["name"] != "Greeter" || from["avatar"] != "https://x.example/a.png" || ev["silent"] != true {
		t.Error(ev)
	}
	if out := e.want(200, "POST", path, e.admin, m); out["duplicate"] != true {
		t.Error(out)
	}
	// Nobody is told of the silent one, and then of the other.
	m = message("hello")
	m["mentions"] = []string{who}
	if ev := e.want(200, "POST", path, e.admin, m)["event"].(obj); ev["sender"].(obj)["name"] != "system" {
		t.Error(ev)
	}
	if got := c.next("mention")["event"].(obj); got["id"] != m["id"] {
		t.Error(got)
	}
	e.want(200, "PATCH", adminRoom("rich", "r"), e.mod, obj{"closed": true})
	e.want(200, "POST", path, e.admin, message("closed for the night"))
	if n := e.scalar(`SELECT count(*) FROM participants WHERE tenant = $1 AND id LIKE 'system%'`, e.a) +
		e.scalar(`SELECT count(*) FROM read_markers m JOIN rooms r ON r.id = m.room_id WHERE r.tenant = $1 AND m.participant_id LIKE 'system%'`, e.a); n != 0 {
		t.Error(n)
	}
	e.want(403, "POST", path, e.mod, message("x"))
	e.want(404, "POST", path, e.stranger, message("x"))
	for _, as := range []obj{{"id": "A b"}, {"avatar": "http://x.example/a.png"}, {"avatar": "javascript:alert(1)"}} {
		m := message("x")
		m["as"] = as
		e.want(400, "POST", path, e.admin, m)
	}
	// Nobody else says such things of themselves.
	m = message("x")
	m["as"] = obj{"name": "Greeter"}
	if ev := e.sendTo(200, "chat", e.anon("chat", "a"), m)["event"].(obj); ev["sender"].(obj)["kind"] != "anon" {
		t.Error(ev)
	}
}

// An export with all of it goes into another board, as far as it does.
func TestContentMoves(t *testing.T) {
	e := startContent(t, false)
	a := e.anon("rich", "a")
	p := poll()
	e.sendTo(200, "rich", a, p)
	for _, seed := range []string{"b", "c"} {
		v := vote(p["id"], 1)
		e.sendTo(200, "rich", e.anon("rich", seed), v)
		e.sendTo(200, "rich", e.anon("rich", seed), related("m.redaction", v["id"]))
		e.sendTo(200, "rich", e.anon("rich", seed), vote(p["id"], 0))
	}
	e.sendTo(200, "rich", a, related("m.poll_close", p["id"]))
	m := message("Ann joined")
	m["as"] = obj{"id": "greeter", "name": "Greeter"}
	e.want(200, "POST", adminRoom("rich", "r")+"/messages", e.admin, m)
	var lines []string
	for _, l := range e.lines(e.of(e.a, "/export"), e.admin) {
		raw, _ := json.Marshal(l)
		lines = append(lines, string(raw))
	}
	if out := e.want(200, "POST", adminRoom("chat", "r")+"/import", e.admin, strings.Join(lines, "\n")); out["imported"] != 2.0 || out["dangling"] != 0.0 {
		t.Error(out)
	}
	u := e.anon("chat", "x")
	if got := e.one("chat", u, p["id"].(string)); got["body"] != "Shall we?\n\n- yes\n- no\n- maybe" || got["poll"] != nil {
		t.Error(got)
	}
	if from := e.one("chat", u, m["id"].(string))["sender"].(obj); from["kind"] != "system" || from["name"] != "Greeter" {
		t.Error(from)
	}
	if n := e.scalar(`SELECT count(*) FROM participants WHERE tenant = $1 AND (id = 'voter' OR id LIKE 'system%')`, e.a); n != 0 {
		t.Error(n)
	}
}

func TestSilentIsNotPushed(t *testing.T) {
	e := startNotify(t, func(n *directory.Notifications) { n.Snippet = true })
	annID, ann := e.whoami("chat", "ann")
	e.subscribe("chat", ann)
	e.sendTo(200, "chat", e.anon("chat", "bob"), with(message("hush"), "mentions", []string{annID}, "silent", true))
	e.quiet(0)
	e.sendTo(200, "chat", e.anon("chat", "bob"), with(message("hey"), "mentions", []string{annID}))
	if m := e.next(1); m.Data["text"] != "hey" || m.Data["count"] != 1.0 {
		t.Error(m.Data)
	}
}

// On a markdown board nobody is told what is under a spoiler, in whatever tells of it.
func TestNotificationsHideSpoilers(t *testing.T) {
	const body, want = "**the end**: ||everybody dies|| <@p_x> [more](https://x.example/)\n> `||x||`", "the end: ▒▒▒ @… more\n\n> ||x||"
	e := startNotify(t, func(n *directory.Notifications) { n.Snippet = true })
	e.runWebhooks()
	b, err := e.api.Directory.Board(t.Context(), "chat")
	if err != nil {
		t.Fatal(err)
	}
	b.Render.Format = directory.FormatMarkdown
	hook, digest := receive(t, "0123456789abcdef"), receive(t, "0123456789abcdef")
	e.want(200, "POST", e.of(e.a, "/webhooks"), e.admin, obj{"url": hook.URL, "secret": "0123456789abcdef", "kinds": []string{webhook.Notify}})
	e.want(200, "POST", e.of(e.a, "/webhooks"), e.admin, obj{"url": digest.URL, "secret": "0123456789abcdef", "kinds": []string{webhook.NotifyDigest}})
	ann, bob := e.user("chat", "ann"), e.anon("chat", "bob")
	e.subscribe("chat", ann)
	mine := e.post("chat", "r", ann, "well?")
	e.sendTo(200, "chat", bob, with(message(body), "reply_to", mine))
	if m := e.next(1); m.Data["text"] != want {
		t.Errorf("%q", m.Data["text"])
	}
	// The event is as it was sent, for a site that makes its own of it.
	if d := hook.wait(t, 1)["data"].(obj); d["text"] != want || d["event"].(obj)["body"] != body {
		t.Error(d)
	}
	eventually(t, func() bool { return e.scalar(`SELECT count(*) FROM digests WHERE tenant = $1`, e.a) == 1 })
	e.exec(`UPDATE digests SET created_at = now() - interval '25 hours' WHERE tenant = $1`, e.a)
	if d := digest.wait(t, 1)["data"].(obj); d["items"].([]any)[0].(obj)["text"] != want {
		t.Error(d)
	}

	// A plain board has no markup, so all of it is what somebody wrote.
	b.Render.Format = directory.FormatPlain
	e.sendTo(200, "chat", bob, with(message("||a|| **b**"), "mention_users", []string{"cat"}))
	cat := e.user("chat", "cat")
	e.subscribe("chat", cat)
	e.sendTo(200, "chat", bob, with(message("||a|| **b**"), "mention_users", []string{"cat"}))
	if m := e.next(2); m.Data["text"] != "||a|| **b**" {
		t.Errorf("%q", m.Data["text"])
	}
}

func TestExpiry(t *testing.T) {
	e := startContent(t, false)
	a := e.anon("rich", "a")
	m := message("gone soon")
	m["expires_in"] = 3600
	id := m["id"].(string)
	at, err := time.Parse(time.RFC3339, e.sendTo(200, "rich", a, m)["event"].(obj)["expires_at"].(string))
	if left := time.Until(at); err != nil || left < 59*time.Minute || left > time.Hour {
		t.Error(left, err)
	}
	reported := message("reported")
	reported["expires_in"] = 3600
	e.sendTo(200, "rich", a, reported)
	m2 := message("x")
	m2["expires_in"] = 5
	e.sendTo(400, "rich", a, m2)

	sweep := func() {
		t.Helper()
		s := retention.New(retention.Config{Store: e.api.Store, Directory: e.api.Directory})
		if _, err := s.All(t.Context(), nil); err != nil {
			t.Fatal(err)
		}
	}
	sweep()
	if got := e.one("rich", a, id); got["redacted"] != false {
		t.Error(got)
	}
	e.want(200, "POST", roomPath("rich", "r")+"/events/"+reported["id"].(string)+"/report", e.anon("rich", "b"), nil)
	e.exec(`UPDATE expiring SET expires_at = now() WHERE room_id IN (SELECT id FROM rooms WHERE tenant = $1)`, e.a)
	sweep()
	if got := e.one("rich", a, id); got["redacted"] != true || got["body"] != nil || got["expires_at"] != nil {
		t.Error(got)
	}
	if got := e.one("rich", a, reported["id"].(string)); got["redacted"] != false {
		t.Error(got)
	}
	sweep()
	if n := e.scalar(`SELECT count(*) FROM expiring x JOIN rooms r ON r.id = x.room_id WHERE r.tenant = $1`, e.a); n != 1 { // the reported one
		t.Error(n)
	}
	es := e.log("rich", a)
	if last := es[len(es)-1]; last["type"] != "m.redaction" || last["content"].(obj)["reason"] != "expired" {
		t.Error(last)
	}
}

// site is a fake internet.
func site(t *testing.T) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var hits atomic.Int32
	mux := http.NewServeMux()
	page := func(path, typ, body string) {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			w.Header().Set("Content-Type", typ)
			io.WriteString(w, body)
		})
	}
	page("/a", "text/html; charset=utf-8", `<html><head><title>no</title><meta property="og:title" content="A &lt;b&gt;page&lt;/b&gt;">
		<meta property="og:site_name" content="Site"><meta name="description" content="About  it">
		<meta property="og:image" content="https://img.example/p.png"><meta property="og:image:width" content="640"><meta property="og:image:height" content="480"></head>`)
	page("/b", "text/html", `<title>Bee &amp; co</title>`)
	page("/rude", "text/html", `<title>so rude</title>`)
	page("/nothing", "text/html", `<p>x</p>`)
	page("/json", "application/json", `{"title":"x"}`)
	mux.Handle("/to", http.RedirectHandler("/a", 302))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv, &hits
}

func (e *env) until(what string, ok func() bool) {
	e.Helper()
	for range 200 {
		if ok() {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	e.Fatal("not in time: " + what)
}

func (e *contentEnv) idle() {
	e.Helper()
	e.until("no jobs", func() bool {
		return e.scalar(`SELECT count(*) FROM preview_jobs WHERE tenant IN ($1, $2)`, e.a, e.b) == 0
	})
}

func TestPreviews(t *testing.T) {
	e := startContent(t, true)
	srv, hits := site(t)
	a := e.anon("rich", "a")
	c := e.join(a, "rich", "r")

	id := e.post("rich", "r", a, "see "+srv.URL+"/to and [b]("+srv.URL+"/b), not `"+srv.URL+"/nothing` nor "+srv.URL+"/json")
	c.next("event")
	ev := c.next("event")["event"].(obj)
	if ev["type"] != "m.preview" || ev["target"] != id || ev["seq"] != 2.0 || ev["sender"].(obj)["id"] != "staff" {
		t.Fatal(ev)
	}
	ps := e.one("rich", a, id)["previews"].([]any)
	if fmt.Sprint(ps) != fmt.Sprint(ev["content"].(obj)["previews"]) || len(ps) != 2 {
		t.Fatal(ps)
	}
	if p := ps[0].(obj); p["url"] != srv.URL+"/to" || p["title"] != "A <b>page</b>" || p["description"] != "About it" || p["site_name"] != "Site" ||
		p["image"].(obj)["url"] != "https://img.example/p.png" || p["image"].(obj)["width"] != 640.0 {
		t.Error(p)
	}
	if ps[1].(obj)["title"] != "Bee & co" {
		t.Error(ps[1])
	}

	// Asked once, for the whole tenant.
	n := hits.Load()
	e.idle()
	e.post("rich", "other", a, srv.URL+"/b")
	e.idle()
	if hits.Load() != n {
		t.Error("asked again")
	}

	// An edit has them looked at anew, and none is none.
	e.sendTo(200, "rich", a, related("m.edit", id, "body", "just "+srv.URL+"/b"))
	e.idle()
	if ps := e.one("rich", a, id)["previews"].([]any); len(ps) != 1 {
		t.Error(ps)
	}
	// What was said before is not kept.
	if es := e.log("rich", a); es[1]["content"] != nil || es[3]["content"] == nil {
		t.Error(es)
	}
	e.sendTo(200, "rich", a, related("m.edit", id, "body", "nothing"))
	e.idle()
	if got := e.one("rich", a, id); got["previews"] != nil {
		t.Error(got)
	}

	// The sender does not want any, or the board's words are in it.
	m := message(srv.URL + "/a")
	m["previews"] = false
	e.sendTo(200, "rich", a, m)
	e.want(200, "POST", "/v1/admin/boards/rich/filters", e.mod, obj{"patterns": []string{"rude"}, "action": "mask"})
	rude := e.post("rich", "r", a, srv.URL+"/json "+srv.URL+"/nothing "+strings.Replace(srv.URL, "http", "HTTP", 1)+"/to")
	e.idle()
	if e.one("rich", a, m["id"].(string))["previews"] != nil {
		t.Error("previews nobody wanted")
	}
	if got := e.one("rich", a, rude)["previews"].([]any); len(got) != 1 {
		t.Error(got)
	}

	// Staff take them off, and they stay off.
	off := e.post("rich", "r", a, srv.URL+"/a")
	e.idle()
	e.want(404, "POST", adminRoom("rich", "r")+"/events/"+off+"/remove_previews", e.stranger, nil)
	e.want(200, "POST", adminRoom("rich", "r")+"/events/"+off+"/remove_previews", e.mod, nil)
	e.sendTo(200, "rich", a, related("m.edit", off, "body", srv.URL+"/b"))
	e.idle()
	if got := e.one("rich", a, off); got["previews"] != nil {
		t.Error(got)
	}

	// Redacted with the message.
	e.sendTo(200, "rich", a, related("m.redaction", rude))
	for _, ev := range e.log("rich", a) {
		if ev["type"] == "m.preview" && ev["target"] == rude && ev["content"] != nil {
			t.Error(ev)
		}
	}
	// Hidden with it.
	hid := e.post("rich", "r", a, srv.URL+"/a")
	e.idle()
	b := e.anon("rich", "b")
	e.want(200, "POST", roomPath("rich", "r")+"/events/"+hid+"/report", b, nil)
	if got := e.one("rich", b, hid); got["previews"] != nil {
		t.Error(got)
	}
	for _, ev := range e.log("rich", b) {
		if ev["type"] == "m.preview" && ev["target"] == hid && ev["content"] != nil {
			t.Error(ev)
		}
	}

	// A board without them, and the memory of another tenant.
	e.post("chat", "r", e.anon("chat", "a"), srv.URL+"/b")
	n = hits.Load()
	e.post("theirs", "r", e.anon("theirs", "a"), srv.URL+"/b")
	e.idle()
	if hits.Load() != n+1 {
		t.Error("another tenant's memory")
	}
	if len(e.log("chat", e.anon("chat", "a"))) != 1 {
		t.Error("looked at for a board that does not want it")
	}
}

// What was found for a body that is edited by then, or after staff took the previews off,
// is not shown to anybody.
func TestPreviewsThatComeLate(t *testing.T) {
	e := startContent(t, true)
	a := e.anon("rich", "a")
	for name, tt := range map[string]struct {
		meanwhile func(id, url string)
		title     any
	}{
		"edited": {func(id, url string) {
			e.sendTo(200, "rich", a, related("m.edit", id, "body", url+"/new"))
			e.until("the preview of the edit", func() bool { return e.one("rich", a, id)["previews"] != nil })
		}, "new"},
		"edited to none": {func(id, _ string) {
			e.sendTo(200, "rich", a, related("m.edit", id, "body", "nothing"))
			e.idle()
		}, nil},
		"taken off": {func(id, _ string) {
			e.want(200, "POST", adminRoom("rich", "r")+"/events/"+id+"/remove_previews", e.mod, nil)
		}, nil},
	} {
		t.Run(name, func(t *testing.T) {
			asked, answer := make(chan struct{}), make(chan struct{})
			mux := http.NewServeMux()
			mux.HandleFunc("/old", func(w http.ResponseWriter, _ *http.Request) {
				close(asked)
				<-answer
				w.Header().Set("Content-Type", "text/html")
				io.WriteString(w, `<title>old</title>`)
			})
			mux.HandleFunc("/new", func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "text/html")
				io.WriteString(w, `<title>new</title>`)
			})
			srv := httptest.NewServer(mux)
			defer srv.Close()
			release := sync.OnceFunc(func() { close(answer) })
			defer release()

			c := e.join(a, "rich", "r")
			id := e.post("rich", "r", a, srv.URL+"/old")
			<-asked
			tt.meanwhile(id, srv.URL)
			pages := e.scalar(`SELECT count(*) FROM preview_pages WHERE tenant = $1`, e.a)
			release()
			e.until("the late answer", func() bool {
				return e.scalar(`SELECT count(*) FROM preview_pages WHERE tenant = $1`, e.a) > pages
			})
			e.idle()
			time.Sleep(300 * time.Millisecond) // for what must not come: its job may be gone before

			var title any
			if ps, _ := e.one("rich", a, id)["previews"].([]any); len(ps) > 0 {
				title = ps[0].(obj)["title"]
			}
			if title != tt.title {
				t.Errorf("shows %v and not %v", title, tt.title)
			}
			last := e.post("rich", "r", a, "last")
			for {
				ev := c.next("event")["event"].(obj)
				if ev["id"] == last {
					break
				}
				if ev["type"] == "m.preview" && strings.Contains(fmt.Sprint(ev["content"]), "old") {
					t.Errorf("sent to who reads: %v", ev)
				}
			}
		})
	}
}

// Nothing inside is reached, by whatever way.
func TestPreviewsOfInside(t *testing.T) {
	e := startContent(t, false)
	srv, hits := site(t)
	a := e.anon("rich", "a")
	port := srv.URL[strings.LastIndexByte(srv.URL, ':'):]
	for _, u := range []string{
		srv.URL + "/a", "http://localhost" + port + "/a", "http://[::1]" + port + "/a", "http://127.0.0.1/a", "http://[::ffff:127.0.0.1]/",
		"http://169.254.169.254/latest/meta-data/", "http://2130706433/", "http://0x7f.1/", "http://u:p@127.0.0.1/", "http://10.0.0.1:22/",
	} {
		e.post("rich", "r", a, u)
	}
	e.idle()
	if es := e.log("rich", a); len(es) != 10 || hits.Load() != 0 {
		t.Error(len(es), hits.Load())
	}
}

func TestPreviewImage(t *testing.T) {
	e := startContent(t, true)
	mux := http.NewServeMux()
	mux.HandleFunc("/i.png", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		io.WriteString(w, emojiPNG(4))
	})
	mux.HandleFunc("/i.svg", func(w http.ResponseWriter, _ *http.Request) { w.Header().Set("Content-Type", "image/svg+xml") })
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, `<title>x</title><meta property="og:image" content="https://img.example/p.png">`)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	a := e.anon("proxied", "a")
	id := e.post("proxied", "r", a, srv.URL)
	e.idle()
	link := e.one("proxied", a, id)["previews"].([]any)[0].(obj)["image"].(obj)["url"].(string)
	if !strings.HasPrefix(link, e.url+"/v1/boards/proxied/preview-image?") {
		t.Fatal(link)
	}
	if raw, _ := json.Marshal(e.log("proxied", a)); strings.Contains(string(raw), `"https://img.example`) {
		t.Error("readers are sent there")
	}
	get := func(link string) (int, http.Header) {
		res, err := http.Get(link)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res.StatusCode, res.Header
	}
	if st, _ := get(strings.Replace(link, "p.png", "q.png", 1)); st != 403 {
		t.Error(st)
	}
	if st, _ := get(strings.Replace(link, "/proxied/", "/rich/", 1)); st != 404 {
		t.Error(st)
	}
	b, err := e.api.Directory.Board(t.Context(), "proxied")
	if err != nil {
		t.Fatal(err)
	}
	signed := func(path string) string {
		link, err := e.api.Previews.ImageURL(t.Context(), b, srv.URL+path)
		if err != nil {
			t.Fatal(err)
		}
		return link
	}
	// Another tenant's board has another key.
	other := *b
	other.Tenant = e.b
	if link, _ := e.api.Previews.ImageURL(t.Context(), &other, srv.URL+"/i.png"); link == signed("/i.png") {
		t.Error("the same for two tenants")
	}
	if st, h := get(signed("/i.png")); st != 200 || h.Get("Content-Type") != "image/png" || h.Get("X-Content-Type-Options") != "nosniff" {
		t.Error(st, h)
	}
	for _, path := range []string{"/i.svg", "/"} {
		if st, h := get(signed(path)); st != 404 || h.Get("Cache-Control") != "no-store" {
			t.Error(path, st, h)
		}
	}
}

func TestRenderPolicy(t *testing.T) {
	e := startContent(t, false)
	of := func(board string) obj {
		b := e.want(200, "POST", "/v1/session", "", obj{"board": board, "seed": "a"})["board"].(obj)
		if !reflect.DeepEqual(b["render"], b["content"]) {
			t.Errorf("the old name says something else: %v", b)
		}
		return b["render"].(obj)
	}
	if c := of("rich"); c["format"] != "markdown" || c["polls"].(obj)["create"] != true || c["reactions"] != nil {
		t.Error(c)
	}
	if c := of("strict"); c["format"] != "plain" || c["polls"].(obj)["vote"] != false || len(c["reactions"].([]any)) != 2 {
		t.Error(c)
	}
	// This one says nothing of what messages may have.
	if c := of("chat"); c["format"] != "markdown" || c["images"] != false || c["polls"] != nil {
		t.Error(c)
	}
	// Whoever only reads has no session to be told by.
	r := e.want(200, "GET", "/v1/boards/rich/rooms/r", "", nil)
	if c := r["render"].(obj); c["format"] != "markdown" || c["polls"].(obj)["create"] != true || !reflect.DeepEqual(r["content"], r["render"]) {
		t.Error(r)
	}
}

// What retention and a purge take along.
func TestContentIsRemoved(t *testing.T) {
	e := startContent(t, true)
	srv, _ := site(t)
	a := e.anon("rich", "a")
	p := poll()
	p["body"] = srv.URL + "/a ?"
	e.sendTo(200, "rich", a, p)
	e.idle()
	e.sendTo(200, "rich", a, vote(p["id"], 1))
	e.post("rich", "r", a, "stays")
	k := store.RoomKey{Tenant: e.a, Board: "rich", Room: "r"}
	if _, err := e.api.Store.SweepRoom(t.Context(), k, directory.Retention{MaxEvents: 3}, 100); err != nil {
		t.Fatal(err)
	}
	if es := e.log("rich", a); len(es) != 1 {
		t.Error(es)
	}
	e.want(200, "PUT", e.of(e.a, "/emoji/party"), e.mod, emojiPNG(8))
	e.want(200, "DELETE", e.of(e.a, "/data"), e.operator, obj{"tenant": e.a})
	for _, table := range []string{"emoji", "preview_jobs", "preview_pages"} {
		if n := e.scalar(`SELECT count(*) FROM `+table+` WHERE tenant = $1`, e.a); n != 0 {
			t.Error(table, n)
		}
	}
	if n := e.scalar(`SELECT count(*) FROM files WHERE tenant = $1 AND remove_at IS NULL`, e.a); n != 0 {
		t.Error(n)
	}
}
