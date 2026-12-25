package api

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/png"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/files"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

type filesEnv struct {
	*adminEnv
	clean *files.Cleaner
}

// eachStore runs a test with a directory and, where there is one, with a bucket.
func eachStore(t *testing.T, ttl time.Duration, test func(e *filesEnv)) {
	for _, kind := range []string{"dir", "s3"} {
		t.Run(kind, func(t *testing.T) { test(startFiles(t, kind, ttl)) })
	}
}

func startFiles(t *testing.T, kind string, ttl time.Duration) *filesEnv {
	t.Helper()
	var (
		b   files.Backend
		err error
	)
	if kind == "s3" {
		at := os.Getenv("FLUX_TEST_S3_URL")
		if at == "" {
			t.Skip("FLUX_TEST_S3_URL is not set; run scripts/test.sh")
		}
		b, err = files.NewS3(files.S3Config{URL: at, AccessKey: "flux", SecretKey: "flux-secret-key"})
	} else {
		b, err = files.NewDir(t.TempDir())
	}
	if err == nil {
		err = b.Check(t.Context())
	}
	if err != nil {
		t.Fatal(err)
	}
	e := &filesEnv{adminEnv: startAdmin(t)}
	e.api.Files, err = files.New(files.Config{Backend: b, URL: e.url, TTL: ttl, Secrets: [][]byte{[]byte("secret")}})
	if err != nil {
		t.Fatal(err)
	}
	e.clean = files.NewCleaner(e.api.Store, b, 0, nil, nil)
	return e
}

func picture() string {
	var b bytes.Buffer
	png.Encode(&b, image.NewGray(image.Rect(0, 0, 30, 20)))
	return b.String()
}

// ask is the first step, and returns the file and where to put it.
func (e *filesEnv) ask(board, room, token, name, typ string, size int) (id string, upload obj) {
	e.Helper()
	out := e.want(200, "POST", roomPath(board, room)+"/files", token, obj{"name": name, "type": typ, "size": size})
	return out["file"].(obj)["id"].(string), out["upload"].(obj)
}

func (e *filesEnv) put(upload obj, body string) int {
	e.Helper()
	req, err := http.NewRequest(upload["method"].(string), upload["url"].(string), strings.NewReader(body))
	if err != nil {
		e.Fatal(err)
	}
	for k, v := range upload["headers"].(obj) {
		req.Header.Set(k, v.(string))
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.Fatal(err)
	}
	res.Body.Close()
	return res.StatusCode
}

// upload does the first two steps.
func (e *filesEnv) upload(board, room, token, name, typ, body string) string {
	e.Helper()
	id, to := e.ask(board, room, token, name, typ, len(body))
	if got := e.put(to, body); got/100 != 2 {
		e.Fatalf("upload: %d", got)
	}
	return id
}

func carrying(body string, ids ...string) obj {
	fs := []obj{}
	for _, id := range ids {
		fs = append(fs, obj{"id": id})
	}
	m := message(body)
	m["files"] = fs
	return m
}

func (e *filesEnv) send(board, room, token string, m obj) obj {
	e.Helper()
	return e.want(200, "POST", roomPath(board, room)+"/events", token, m)["event"].(obj)
}

func filesOf(ev any) []any {
	fs, _ := ev.(obj)["files"].([]any)
	return fs
}

func urlOf(ev any) string { return filesOf(ev)[0].(obj)["url"].(string) }

// get follows a link the way a page does. A body of "" is for a refusal.
func (e *filesEnv) get(link string) (int, string, http.Header) {
	e.Helper()
	res, err := http.Get(link)
	if err != nil {
		e.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 {
		return res.StatusCode, "", res.Header
	}
	return res.StatusCode, string(body), res.Header
}

func (e *filesEnv) gone(link string) {
	e.Helper()
	if got, _, _ := e.get(link); got != 404 {
		e.Errorf("want it gone, got %d", got)
	}
}

func (e *filesEnv) kept(board, id string) bool {
	e.Helper()
	_, err := e.api.Files.Size(e.Context(), files.Key(board, id))
	if err != nil && !errors.Is(err, files.ErrNotFound) {
		e.Fatal(err)
	}
	return err == nil
}

// sweep has the bytes removed of what is to go by now. Other tests share the database,
// so theirs may be tried as well.
func (e *filesEnv) sweep() {
	e.Helper()
	if _, err := e.clean.Clean(e.Context()); err != nil {
		e.Fatal(err)
	}
}

func TestFiles(t *testing.T) {
	eachStore(t, 0, func(e *filesEnv) {
		ann, bob := e.anon("pics", "ann"), e.anon("pics", "bob")
		sock := e.join(bob, "pics", "r")
		img := picture()

		// The session says what may be sent.
		b := e.want(200, "POST", "/v1/session", "", obj{"board": "pics", "seed": "s"})["board"].(obj)
		if b["features"].(obj)["files"] != true || b["files"].(obj)["max_bytes"] != 1000.0 {
			t.Error(b)
		}
		if b := e.want(200, "POST", "/v1/session", "", obj{"board": "chat", "seed": "s"})["board"].(obj); b["features"].(obj)["files"] != false || b["files"] != nil {
			t.Error(b)
		}

		one := e.upload("pics", "r", ann, "/tmp/고양이.png", "image/png", img)
		two := e.upload("pics", "r", ann, "page.html", "text/html", "<script>")
		m := carrying("", two, one) // no text
		ev := e.send("pics", "r", ann, m)
		fs := filesOf(ev)
		if len(fs) != 2 || fs[0].(obj)["id"] != two || fs[1].(obj)["name"] != "고양이.png" || fs[1].(obj)["size"] != float64(len(img)) {
			t.Fatal(ev)
		}
		if out := e.want(200, "POST", roomPath("pics", "r")+"/events", ann, m); out["duplicate"] != true || len(filesOf(out["event"])) != 2 {
			t.Error(out)
		}

		// It is there however the message is read.
		room := roomPath("pics", "r")
		heard := sock.next("event")["event"]
		for name, ev := range map[string]any{
			"socket":   heard,
			"log":      e.events("pics", "r", bob, "view=log")[0],
			"messages": e.events("pics", "r", bob, "")[0],
			"staff":    list(e.want(200, "GET", adminRoom("pics", "r")+"/events", e.mod, nil), "events")[0],
			"file":     obj{"files": []any{nil, e.want(200, "GET", room+"/files/"+one, bob, nil)["file"]}},
		} {
			f := filesOf(ev)[1].(obj)
			got, body, _ := e.get(f["url"].(string))
			if got != 200 || body != img || f["id"] != one {
				t.Errorf("%s: %d %v", name, got, f)
			}
		}

		// A page that somebody uploaded is no page of anybody's.
		got, body, h := e.get(fs[0].(obj)["url"].(string))
		if got != 200 || body != "<script>" || h.Get("Content-Type") != "application/octet-stream" ||
			!strings.HasPrefix(h.Get("Content-Disposition"), "attachment") {
			t.Errorf("%d %v", got, h)
		}
		if _, _, h := e.get(fs[1].(obj)["url"].(string)); h.Get("Content-Type") != "image/png" || !strings.HasPrefix(h.Get("Content-Disposition"), "inline") {
			t.Errorf("%v", h)
		}

		// A link says which file and what for, and the board is not public.
		link := fs[1].(obj)["url"].(string)
		plain, _, _ := strings.Cut(link, "?")
		for _, bad := range []string{plain, strings.Replace(link, one, two, 1), strings.Replace(link, "for=get", "for=held", 1)} {
			if got, _, _ := e.get(bad); got != 403 {
				t.Errorf("%s: %d", bad, got)
			}
		}

		// An edit leaves the files.
		e.send("pics", "r", ann, related("m.edit", ev["id"], "body", "words"))
		if got := e.events("pics", "r", bob, "")[0]; len(filesOf(got)) != 2 || got.(obj)["body"] != "words" {
			t.Error(got)
		}
		usage := e.want(200, "GET", "/v1/admin/boards/pics/usage", e.mod, nil)["totals"].(obj)
		if usage["files"] != 2.0 || usage["file_bytes"] != float64(len(img)+8) {
			t.Error(usage)
		}
		all := e.want(200, "GET", e.of(e.a, "/usage"), e.mod, nil)
		if all["totals"].(obj)["files"] != 2.0 || all["boards"].([]any)[0].(obj)["files"] != 2.0 {
			t.Error(all)
		}

		// A redaction takes them away: first the links, then the bytes.
		e.send("pics", "r", ann, related("m.redaction", ev["id"]))
		if got := e.events("pics", "r", bob, "")[0]; filesOf(got) != nil {
			t.Error(got)
		}
		e.gone(link)
		e.want(404, "GET", room+"/files/"+one, ann, nil)
		if !e.kept("pics", one) {
			t.Error("the sender waited for the store")
		}
		e.sweep()
		if e.kept("pics", one) || e.kept("pics", two) {
			t.Error("still there")
		}
	})
}

func TestFileRefusals(t *testing.T) {
	eachStore(t, 0, func(e *filesEnv) {
		ann, bob := e.anon("pics", "ann"), e.anon("pics", "bob")
		room := roomPath("pics", "r")
		ask := func(kv ...any) obj {
			o := obj{"name": "x.png", "type": "image/png", "size": 10}
			for i := 0; i < len(kv); i += 2 {
				o[kv[i].(string)] = kv[i+1]
			}
			return o
		}
		for name, tt := range map[string]struct {
			status int
			body   obj
		}{
			"too large": {413, ask("size", 1001)}, "empty": {400, ask("size", 0)}, "negative": {400, ask("size", -1)},
			"type": {400, ask("type", "application/zip")}, "no type": {400, ask("type", "png")},
			"long name": {400, ask("name", strings.Repeat("x", 256))},
		} {
			if got, out, _ := e.call("POST", room+"/files", ann, tt.body); got != tt.status {
				t.Errorf("%s: %d %v", name, got, out)
			}
		}
		if er := e.want(400, "POST", room+"/files", ann, ask("type", "application/zip"))["error"].(obj); er["reason"] != "file_type" {
			t.Error(er)
		}
		e.want(401, "POST", room+"/files", "", ask())
		e.want(403, "POST", roomPath("chat", "r")+"/files", e.anon("chat", "ann"), ask())
		e.want(403, "POST", roomPath("signed", "r")+"/files", e.anon("signed", "ann"), ask())
		e.want(200, "POST", roomPath("signed", "r")+"/files", e.user("signed", "uma"), ask())
		muted, token := e.whoami("pics", "muted")
		e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"participant": muted, "kind": "mute", "board": "pics"})
		e.want(403, "POST", room+"/files", token, ask())
		e.want(200, "PATCH", adminRoom("pics", "shut"), e.mod, obj{"closed": true})
		e.want(403, "POST", roomPath("pics", "shut")+"/files", ann, ask())

		// The size is what was asked for, however the request is made up.
		file, to := e.ask("pics", "r", ann, "x.png", "image/png", 10)
		for _, body := range []string{"12345678901", "123456789", strings.Repeat("x", 5000)} {
			if got := e.put(to, body); got < 400 {
				t.Errorf("%d bytes: %d", len(body), got)
			}
		}
		if e.kept("pics", file) {
			t.Error("something was stored")
		}

		refused := func(name, code, board, room, token string, m obj) {
			t.Helper()
			_, out, _ := e.call("POST", roomPath(board, room)+"/events", token, m)
			if er, _ := out["error"].(obj); er["code"] != code {
				t.Errorf("%s: want %s, got %v", name, code, out)
			}
		}
		refused("not uploaded", "invalid", "pics", "r", ann, carrying("x", file))
		if got := e.put(to, "1234567890"); got/100 != 2 {
			t.Fatal(got)
		}
		refused("another's", "not_found", "pics", "r", bob, carrying("x", file))
		refused("another room", "not_found", "pics", "s", ann, carrying("x", file))
		// The same participant, on another board.
		refused("another board", "not_found", "signed", "r", e.user("signed", "uma"), carrying("x", file))
		refused("another board, no feature", "forbidden", "chat", "r", e.anon("chat", "ann"), carrying("x", file))
		refused("unknown", "not_found", "pics", "r", ann, carrying("x", file, uuid.NewString()))
		refused("twice", "invalid", "pics", "r", ann, carrying("x", file, file))
		refused("no id", "invalid", "pics", "r", ann, carrying("x", "1"))
		refused("too many", "too_large", "pics", "r", ann, carrying("x", file, file, file))
		if got := len(e.events("pics", "r", ann, "")); got != 0 {
			t.Errorf("%d messages", got)
		}
		e.send("pics", "r", ann, carrying("x", file))
		refused("taken", "already", "pics", "r", ann, carrying("x", file))
		if _, local := e.api.Files.Backend.(files.Receiver); local { // a bucket does not know
			if got := e.put(to, "0987654321"); got != 409 {
				t.Errorf("replaced a file that was sent: %d", got)
			}
		}

		// Another tenant's staff see nothing, and a file is found under its own board only.
		e.want(404, "GET", adminRoom("pics", "r")+"/events", e.stranger, nil)
		link := urlOf(e.events("pics", "r", ann, "")[0])
		if got, _, _ := e.get(strings.Replace(link, "/pics/", "/gallery/", 1)); got != 404 {
			t.Errorf("under a public board: %d", got)
		}

		// 50 that are not sent.
		for i := range 60 {
			got, out, _ := e.call("POST", room+"/files", bob, ask())
			if got == 200 {
				continue
			}
			if i < 40 || got != 429 {
				t.Fatalf("%d: %d %v", i, got, out)
			}
			return
		}
		t.Error("no end of uploads")
	})
}

func TestFileLinks(t *testing.T) {
	eachStore(t, 2*time.Second, func(e *filesEnv) {
		ann := e.anon("pics", "ann")
		e.send("pics", "r", ann, carrying("x", e.upload("pics", "r", ann, "x.png", "image/png", "12345")))
		link := urlOf(e.events("pics", "r", ann, "")[0])
		if got, _, _ := e.get(link); got != 200 {
			t.Error(got)
		}
		time.Sleep(2100 * time.Millisecond)
		if got, _, _ := e.get(link); got != 403 {
			t.Errorf("an old link: %d", got)
		}
		if got, _, _ := e.get(urlOf(e.events("pics", "r", ann, "")[0])); got != 200 {
			t.Error(got)
		}

		// A public board has links that stay, until somebody reports the message.
		zoe := e.anon("gallery", "zoe")
		ev := e.send("gallery", "r", zoe, carrying("x", e.upload("gallery", "r", zoe, "x.png", "image/png", "12345")))
		link = urlOf(e.events("gallery", "r", "", "")[0])
		if strings.Contains(link, "?") || link != urlOf(ev) {
			t.Error(link)
		}
		if got, _, h := e.get(link); got != 200 || !strings.HasPrefix(h.Get("Cache-Control"), "public") {
			t.Errorf("%d %v", got, h)
		}
		e.want(200, "POST", roomPath("gallery", "r")+"/events/"+ev["id"].(string)+"/report", e.anon("gallery", "bob"), nil)
		e.gone(link)
		if fs := filesOf(e.events("gallery", "r", "", "")[0]); fs != nil {
			t.Error(fs)
		}
		e.want(404, "GET", roomPath("gallery", "r")+"/files/"+filesOf(ev)[0].(obj)["id"].(string), "", nil)
		reported := list(e.want(200, "GET", e.of(e.a, "/reports"), e.mod, nil), "reports")[0].(obj)["event"]
		for name, l := range map[string]string{"sender": urlOf(e.events("gallery", "r", zoe, "")[0]), "staff": urlOf(reported)} {
			if got, _, h := e.get(l); got != 200 || !strings.HasPrefix(h.Get("Cache-Control"), "private") {
				t.Errorf("%s: %d %v", name, got, h)
			}
		}
		e.want(200, "POST", adminRoom("gallery", "r")+"/events/"+ev["id"].(string)+"/dismiss", e.mod, nil)
		if got, _, _ := e.get(link); got != 200 {
			t.Errorf("after the reports were dismissed: %d", got)
		}
	})
}

func TestHeldFiles(t *testing.T) {
	eachStore(t, 0, func(e *filesEnv) {
		ann, bob := e.anon("vetted", "ann"), e.anon("vetted", "bob")
		room := roomPath("vetted", "r")
		send := func() (file, link string, m obj) {
			file = e.upload("vetted", "r", ann, "x.png", "image/png", "12345")
			m = carrying("x", file)
			ev := e.send("vetted", "r", ann, m)
			if ev["held"] != true {
				t.Fatal(ev)
			}
			return file, urlOf(ev), m
		}
		file, link, m := send()
		if got, _, _ := e.get(link); got != 200 {
			t.Errorf("the sender's own: %d", got)
		}
		e.want(404, "GET", room+"/files/"+file, bob, nil)
		e.want(200, "GET", room+"/files/"+file, ann, nil)
		if got := e.heldBy("vetted", "r", ann); len(filesOf(got[0])) != 1 {
			t.Error(got)
		}
		q := e.queue("")[0].(obj)
		if got, _, _ := e.get(urlOf(q["event"])); got != 200 {
			t.Errorf("staff: %d", got)
		}
		e.want(200, "POST", e.of(e.a, "/held/approve"), e.mod, obj{"ids": []any{q["id"]}})
		if got, _, _ := e.get(urlOf(e.events("vetted", "r", bob, "")[0])); got != 200 {
			t.Errorf("approved: %d", got)
		}
		if out := e.want(200, "POST", room+"/events", ann, m); out["duplicate"] != true {
			t.Error(out)
		}

		// Rejected, and taken back.
		rejected, link, _ := send()
		e.want(200, "POST", e.of(e.a, "/held/reject"), e.mod, obj{"ids": []any{e.queue("")[0].(obj)["id"]}})
		e.gone(link)
		withdrawn, link, m := send()
		e.send("vetted", "r", ann, related("m.redaction", m["id"]))
		e.gone(link)
		e.sweep()
		if !e.kept("vetted", file) || e.kept("vetted", rejected) || e.kept("vetted", withdrawn) {
			t.Error("the wrong ones were removed")
		}

		// The blocklist reads names, and has nothing to mask there.
		e.want(200, "POST", "/v1/admin/boards/pics/filters", e.mod, obj{"patterns": []any{"bad"}, "action": "reject"})
		e.want(200, "POST", "/v1/admin/boards/pics/filters", e.mod, obj{"patterns": []any{"odd"}, "action": "mask"})
		ann = e.anon("pics", "ann")
		if er := e.want(400, "POST", roomPath("pics", "r")+"/events", ann,
			carrying("x", e.upload("pics", "r", ann, "BAD.png", "image/png", "1")))["error"].(obj); er["reason"] != "blocked_word" {
			t.Error(er)
		}
		if ev := e.send("pics", "r", ann, carrying("x", e.upload("pics", "r", ann, "odd.png", "image/png", "1"))); ev["held"] != true {
			t.Error(ev)
		}
	})
}

func TestFilesGoWithTheirMessages(t *testing.T) {
	eachStore(t, 0, func(e *filesEnv) {
		ann := e.anon("pics", "ann")
		send := func(room string) string {
			f := e.upload("pics", room, ann, "x.png", "image/png", "12345")
			e.send("pics", room, ann, carrying("x", f))
			return f
		}
		old, young, other := send("r"), send("r"), send("doomed")
		k := store.RoomKey{Tenant: e.a, Board: "pics", Room: "r"}
		if _, err := e.api.Store.SweepRoom(e.Context(), k, directory.Retention{MaxEvents: 1}, 100); err != nil {
			t.Fatal(err)
		}
		e.want(204, "DELETE", adminRoom("pics", "doomed"), e.admin, nil)

		// The store is away for a while: nothing is forgotten.
		broken := files.NewCleaner(e.api.Store, brokenStore{e.api.Files.Backend}, 0, nil, nil)
		if _, err := broken.Clean(e.Context()); err == nil {
			t.Error("no error")
		}
		e.exec(`UPDATE files SET remove_at = now() WHERE tenant = $1 AND remove_at IS NOT NULL`, e.a)
		e.sweep()
		if e.kept("pics", old) || !e.kept("pics", young) || e.kept("pics", other) {
			t.Error("the wrong ones were removed")
		}

		// Uploads that nobody sends, a day later.
		loose, late := e.upload("pics", "r", ann, "x.png", "image/png", "1"), e.upload("pics", "r", ann, "x.png", "image/png", "1")
		e.sweep()
		if !e.kept("pics", loose) {
			t.Error("removed too early")
		}
		e.exec(`UPDATE files SET created_at = now() - interval '25 hours', remove_at = now() - interval '1 hour' WHERE id = $1`, loose)
		e.want(404, "POST", roomPath("pics", "r")+"/events", ann, carrying("x", loose))
		e.sweep()
		if e.kept("pics", loose) || !e.kept("pics", late) {
			t.Error("the wrong ones were removed")
		}
		// What is known of a file goes once nobody can upload it any more, and not before.
		count := func(id string) (n int) {
			if _, err := e.api.Store.File(e.Context(), e.a, "pics", id); err == nil {
				t.Error("a removed file is found")
			}
			e.query(&n, `SELECT count(*) FROM files WHERE id = $1`, id)
			return n
		}
		if count(loose) != 0 || count(old) != 1 {
			t.Error(count(loose), count(old))
		}
		e.exec(`UPDATE files SET created_at = now() - interval '1 hour', remove_at = now() WHERE id = $1`, old)
		e.sweep()
		if count(old) != 0 {
			t.Error("still known")
		}
	})
}

type brokenStore struct{ files.Backend }

func (brokenStore) Delete(context.Context, string) error { return errors.New("away") }

func TestImageShape(t *testing.T) {
	e := startFiles(t, "dir", 0)
	ann := e.anon("pics", "ann")
	img := picture() // 30 by 20
	for name, tt := range map[string]struct{ sent, want [2]float64 }{
		"found":  {[2]float64{0, 0}, [2]float64{30, 20}},
		"wrong":  {[2]float64{1, 1}, [2]float64{30, 20}},
		"turned": {[2]float64{20, 30}, [2]float64{20, 30}},
	} {
		out := e.want(200, "POST", roomPath("pics", "r")+"/files", ann,
			obj{"name": "x.png", "type": "image/png", "size": len(img), "width": tt.sent[0], "height": tt.sent[1]})
		if got := e.put(out["upload"].(obj), img); got != 204 {
			t.Fatal(got)
		}
		f := filesOf(e.send("pics", "r", ann, carrying("", out["file"].(obj)["id"].(string))))[0].(obj)
		if f["width"] != tt.want[0] || f["height"] != tt.want[1] {
			t.Errorf("%s: %v", name, f)
		}
		_, _, h := e.get(f["url"].(string))
		if h.Get("X-Content-Type-Options") != "nosniff" || !strings.Contains(h.Get("Content-Security-Policy"), "sandbox") {
			t.Error(h)
		}
	}
	// A video is sought in.
	f := filesOf(e.events("pics", "r", ann, "")[0])[0].(obj)
	req, _ := http.NewRequest("GET", f["url"].(string), nil)
	req.Header.Set("Range", "bytes=1-3")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if body, _ := io.ReadAll(res.Body); res.StatusCode != 206 || string(body) != img[1:4] {
		t.Errorf("%d %q", res.StatusCode, body)
	}

	// Without a store it is as if the board did not have the feature.
	if err := e.api.Flush(t.Context()); err != nil { // what is being published has links made
		t.Fatal(err)
	}
	e.api.Files = nil
	e.api.pages.drop(store.RoomKey{Tenant: e.a, Board: "pics", Room: "r"}) // it has the links of before
	e.want(403, "POST", roomPath("pics", "r")+"/files", ann, obj{"name": "x.png", "type": "image/png", "size": 1})
	if got := filesOf(e.events("pics", "r", ann, "")[0])[0].(obj); got["url"] != nil {
		t.Error(got)
	}
	e.gone(f["url"].(string))
}

// Both messages looked before either was written.
func TestOneFileTwoMessages(t *testing.T) {
	e := startFiles(t, "dir", 0)
	id, ann := e.whoami("pics", "ann")
	f := store.File{ID: e.upload("pics", "r", ann, "x.png", "image/png", "1"), Name: "x.png", Size: 1, Type: "image/png"}
	k := store.RoomKey{Tenant: e.a, Board: "pics", Room: "r"}
	from := &session.Participant{ID: id, Kind: session.KindAnon, Name: "ann"}
	draft := func() store.Draft {
		return store.Draft{ID: uuid.NewString(), Type: store.TypeMessage, Files: []store.File{f}}
	}
	if _, _, err := e.api.Store.Append(t.Context(), k, from, draft()); err != nil {
		t.Fatal(err)
	}
	var refusal *store.Refusal
	if _, _, err := e.api.Store.Append(t.Context(), k, from, draft()); !errors.As(err, &refusal) || refusal.Code != "already" {
		t.Errorf("the second: %v", err)
	}
	if es := e.events("pics", "r", ann, "view=log"); len(es) != 1 {
		t.Errorf("%d events", len(es))
	}
}
