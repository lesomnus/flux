package importer

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

func fixture(t *testing.T, name string) io.Reader {
	t.Helper()
	f, err := os.Open("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = f.Close() })
	r, err := Plain(f)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// short writes the events of a plan for people to compare, with what they are about by its body.
func short(t *testing.T, rooms []Room) string {
	t.Helper()
	var b strings.Builder
	for _, r := range rooms {
		fmt.Fprintf(&b, "# %s\n", r.Name)
		names := map[string]string{}
		last := time.Time{}
		for _, l := range r.Lines {
			var line struct {
				Kind  string `json:"kind"`
				Event event  `json:"event"`
			}
			if err := json.Unmarshal(l, &line); err != nil || line.Kind != "event" {
				t.Fatal(err, string(l))
			}
			e := line.Event
			if e.TS.Before(last) {
				t.Errorf("back in time: %s", l)
			}
			last = e.TS
			from := e.Sender.Name
			if e.Sender.User != "" {
				from += "=" + e.Sender.User
			}
			names[e.ID] = e.Body
			if e.Redacted {
				names[e.ID] = "(gone)"
			}
			fmt.Fprintf(&b, "%s %s %s: %q", e.TS.Format("0102T1504"), strings.TrimPrefix(e.Type, "m."), from, names[e.ID]+e.Key)
			for _, x := range []struct{ how, id string }{{"on", e.Target}, {"in", e.Thread}, {"to", e.ReplyTo}} {
				if x.id == "" {
					continue
				}
				of, ok := names[x.id]
				if !ok {
					t.Errorf("before what it is about: %s", l)
				}
				fmt.Fprintf(&b, " %s %q", x.how, of)
			}
			b.WriteString("\n")
		}
	}
	return b.String()
}

func same(t *testing.T, got, want string) {
	t.Helper()
	if strings.TrimSpace(got) != strings.TrimSpace(want) {
		t.Errorf("got\n%s\nwant\n%s", got, want)
	}
}

func planOf(t *testing.T, src *Source, err error, o Options) ([]Room, *Report) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
	o.Rooms.Template = "{path}"
	return Plan(src, o)
}

func TestDisqus(t *testing.T) {
	src, err := Disqus(fixture(t, "disqus.xml"))
	rooms, report := planOf(t, src, err, Options{Users: map[string]string{"ada": "u1"}})
	same(t, short(t, rooms), `
# 2019/05/oak-chair
0501T1000 message Ada Example=u1: "Lovely chair, where from?\n\n1 < 2"
0501T1100 message : "(gone)" in "Lovely chair, where from?\n\n1 < 2"
0501T1200 message Guest: "Thanks! See https://shop.example/oak/chairs/1234567890" in "Lovely chair, where from?\n\n1 < 2" to "(gone)"
`)
	same(t, report.String(), `
2 comments (1 of them replies) and 0 reactions in 1 rooms
from 2019-05-01 to 2019-05-01
2 authors, 1 of them users of the site
1 are kept without text and author, for the replies below them
left out: 1 deleted
left out: 1 of a page without a room
left out: 1 spam
no room for "https://chairs.example/?p=77": its URL has no path
`)
	// A name for the one page brings it along.
	rooms, _ = planOf(t, src, err, Options{Rooms: Rooms{Named: map[string]string{"https://chairs.example/?p=77": "77", "post-12": "oak"}}})
	if len(rooms) != 2 || rooms[0].Name != "77" || rooms[1].Name != "oak" {
		t.Error(rooms)
	}
	again, _ := planOf(t, src, err, Options{Rooms: Rooms{Named: map[string]string{"https://chairs.example/?p=77": "77", "post-12": "oak"}}})
	if fmt.Sprint(rooms) != fmt.Sprint(again) {
		t.Error("another run makes other events")
	}
}

func TestWordPress(t *testing.T) {
	src, err := WordPress(fixture(t, "wordpress.xml"))
	rooms, report := planOf(t, src, err, Options{Users: map[string]string{"ada@example.org": "u1", "1": "admin"}})
	same(t, short(t, rooms), `
# 2019/05/oak-chair
0501T1000 message Ada=u1: "First line\nsecond line & more"
0501T1100 message admin=admin: "Thanks" in "First line\nsecond line & more"
`)
	if report.Skipped["waiting for approval"] != 1 || report.Skipped["a pingback, a trackback or something of a plugin"] != 1 {
		t.Error(report)
	}
}

func TestAddressesAreNotSent(t *testing.T) {
	src, err := WordPress(fixture(t, "wordpress.xml"))
	rooms, _ := planOf(t, src, err, Options{})
	for _, l := range rooms[0].Lines {
		if strings.Contains(string(l), "example.org") || strings.Contains(string(l), "192.0.2.1") {
			t.Error(string(l))
		}
	}
}

func TestRemark42(t *testing.T) {
	src, err := Remark42(fixture(t, "remark42.json"))
	rooms, _ := planOf(t, src, err, Options{})
	same(t, short(t, rooms), `
# 2019/05/oak-chair
0501T0800 message Ada: "Hello **there**"
0501T0803 edit Ada: "Hello **there**" on "Hello **there**"
0501T0900 message : "(gone)" in "Hello **there**"
0501T1000 message Guest: "A & B" in "Hello **there**" to "(gone)"
`)
}

func TestCommento(t *testing.T) {
	src, err := Commento(fixture(t, "commento.json"))
	rooms, report := planOf(t, src, err, Options{})
	same(t, short(t, rooms), `
# 2019/05/oak-chair
0501T1000 message Ada: "Hello *there*"
0501T1100 message : "(gone)" in "Hello *there*"
0501T1200 message Anonymous: "Me too" in "Hello *there*" to "(gone)"
`)
	if report.Skipped["waiting for approval"] != 1 {
		t.Error(report)
	}
}

func TestCSV(t *testing.T) {
	f, err := ParseFields("id=nr,parent=answers,page=where,time=when,edited=changed,author=who,author_id=uid,text=message,status=state")
	if err != nil {
		t.Fatal(err)
	}
	src, err := CSV(fixture(t, "comments.csv"), f)
	rooms, report := planOf(t, src, err, Options{Users: map[string]string{"42": "42"}})
	// What was before the one it answers is moved to it.
	same(t, short(t, rooms), `
# oak
0501T1000 message Ada=42: "Hello, \"there\""
0501T1000 message Grace: "Earlier than what it answers,\non two lines" in "Hello, \"there\""
0502T1000 edit Grace: "Earlier than what it answers,\non two lines" on "Earlier than what it answers,\non two lines"
`)
	if report.Skipped["spam"] != 1 {
		t.Error(report)
	}
	if _, err := CSV(strings.NewReader("a,b\n1,2\n"), f); err == nil {
		t.Error("read a table without a time")
	}
	if _, err := ParseFields("texts=b"); err == nil {
		t.Error("took a field that is none")
	}
}

func TestJSON(t *testing.T) {
	f, _ := ParseFields("")
	src, err := JSON(fixture(t, "isso.json"), f)
	rooms, _ := planOf(t, src, err, Options{})
	same(t, short(t, rooms), `
# 2019/05/oak-chair
0501T1000 message Ada: "Hello **there**"
0501T1100 message : "Hi" in "Hello **there**"
0501T1101 edit : "Hi" on "Hi"
`)
	f, _ = ParseFields("author=user.name,text=t,page_id=post,time=at")
	src, err = JSON(strings.NewReader(`{"t":"a","post":7,"at":"2020-01-01","user":{"name":"N"}}
{"t":"b","post":7,"at":1577923200000,"user":{"name":"N"}}`), f)
	if err != nil || len(src.Comments) != 2 || src.Comments[1].Author.Name != "N" || src.Comments[1].Page.ID != "7" ||
		!src.Comments[1].TS.Equal(time.Date(2020, 1, 2, 0, 0, 0, 0, time.UTC)) {
		t.Error(src, err)
	}
	if _, err := JSON(strings.NewReader(`[{"t":"a","post":7,"at":"2020-01-01"}`), f); err == nil {
		t.Error("took half of an array")
	}
}

// github answers as GitHub did, by the query and where it goes on.
func github(t *testing.T) *httptest.Server {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var q struct {
			Query     string            `json:"query"`
			Variables map[string]string `json:"variables"`
		}
		_ = json.NewDecoder(r.Body).Decode(&q)
		if r.Header.Get("Authorization") != "Bearer secret" {
			w.WriteHeader(401)
			fmt.Fprint(w, `{"message":"Bad credentials"}`)
			return
		}
		if n := strings.Count(q.Query, "{") - strings.Count(q.Query, "}"); n != 0 {
			t.Errorf("%d braces are open in %s", n, q.Query)
		}
		v := q.Variables
		name := map[string]string{
			"D_kw1/": "discussion-1.json", "D_kw1/c1": "discussion-2.json", "I_1/": "issue-1.json",
		}[v["id"]+"/"+v["after"]]
		switch {
		case strings.Contains(q.Query, "discussions("):
			name = "discussions.json"
		case strings.Contains(q.Query, "issues("):
			name = "issues.json"
		case v["replies"] == "r1" && v["id"] == "DC_1":
			name = "discussion-replies.json"
		}
		raw, err := os.ReadFile("testdata/" + name)
		if err != nil {
			t.Errorf("not expected: %v", q)
		}
		_, _ = w.Write(raw)
	}))
	t.Cleanup(s.Close)
	return s
}

func TestGitHub(t *testing.T) {
	s := github(t)
	g := GitHub{API: s.URL, Token: "secret", Repo: "chairs/site", HTTP: s.Client()}
	src, err := g.Read(t.Context())
	rooms, report := planOf(t, src, err, Options{Users: map[string]string{"ada": "u1"}})
	same(t, short(t, rooms), `
# 2019/05/oak-chair
0501T1000 message Ada Example=u1: "Lovely **chair**"
0501T1030 edit Ada Example=u1: "Lovely **chair**" on "Lovely **chair**"
0501T1100 reaction grace: "❤️" on "Lovely **chair**"
0501T1101 reaction ghost: "👍" on "Lovely **chair**"
0501T1200 message grace: "It is" in "Lovely **chair**"
0501T1300 message ghost: "Very" in "Lovely **chair**"
`)
	if report.Skipped["hidden on GitHub"] != 1 || report.Skipped["a discussion or an issue that is not asked for"] != 1 {
		t.Error(report)
	}
	g.Category = "q-a"
	if src, err := g.Read(t.Context()); err != nil || len(src.Comments) != 0 {
		t.Error(src, err)
	}
	g.Issues, g.Label = true, "comments"
	src, err = g.Read(t.Context())
	rooms, _ = planOf(t, src, err, Options{})
	same(t, short(t, rooms), "# 2019/05/oak-chair\n0501T1000 message Ada: \"Hello\"")
	g.Token = "wrong"
	if _, err := g.Read(t.Context()); err == nil || !strings.Contains(err.Error(), "Bad credentials") {
		t.Error(err)
	}
}

func TestOtherFilesAreRefused(t *testing.T) {
	for name, read := range map[string]func(io.Reader) (*Source, error){
		"disqus": Disqus, "wordpress": WordPress, "remark42": Remark42, "commento": Commento,
	} {
		for _, s := range []string{"", "{}", "<html></html>", "[]"} {
			if _, err := read(strings.NewReader(s)); err == nil {
				t.Errorf("%s took %q", name, s)
			}
		}
	}
}

func TestTree(t *testing.T) {
	at := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	c := func(id, parent, text string) Comment {
		return Comment{Page: Page{URL: "https://x.example/a"}, ID: id, Parent: parent, Text: text, TS: at, Author: Author{Key: "k", Name: "K"}}
	}
	long := c("long", "", strings.Repeat("가", maxBody))
	src := &Source{Name: "x", Comments: []Comment{
		c("1", "2", "a circle"), c("2", "1", "of two"), c("5", "4", "deep"), c("4", "3", "below"), c("3", "", "top"),
		c("6", "nobody", "an orphan"), c("3", "", "the same id"), long,
	}}
	rooms, report := Plan(src, Options{Rooms: Rooms{Template: "{host}/{slug}"}})
	if report.Comments != 7 || report.Truncated != 1 || report.Skipped["without an id of its own"] != 1 || rooms[0].Name != "x.example/a" {
		t.Error(report)
	}
	if got := short(t, rooms); !strings.Contains(got, `"deep" in "top" to "below"`) || !strings.Contains(got, "\"an orphan\"\n") {
		t.Error(got)
	}
}

func TestRooms(t *testing.T) {
	for _, c := range []struct {
		template, url, want string
	}{
		{"{path}", "https://x.example/a/%EA%B8%80/?utm=1#c", "a/글"},
		{"{path}", "https://x.example/", ""},
		{"{path}", "/only/a/path", "only/a/path"},
		{"blog:{slug}", "https://x.example/a/post.html", "blog:post"},
		{"{url}", "https://x.example/" + strings.Repeat("a", 200), ""},
		{"{id}", "https://x.example/a", ""},
	} {
		if got, err := (Rooms{Template: c.template}).Name(Page{URL: c.url}); got != c.want || (err != nil) != (c.want == "") {
			t.Errorf("%s of %s: %q %v", c.template, c.url, got, err)
		}
	}
	if (Rooms{Template: "{pth}"}).Check() == nil {
		t.Error("took {pth}")
	}
}

func TestText(t *testing.T) {
	for in, want := range map[string]string{
		"a<br>b<br/>c":                                         "a\nb\nc",
		"<p>a</p>\n<p>b\n c</p>":                               "a\n\nb c",
		"<ul><li>one</li><li>two</li></ul>":                    "- one\n- two",
		"<pre><code>if a {\n    b\n}</code></pre>":             "if a {\n    b\n}",
		`<a href="https://x.example/?a=1&amp;b=2">here</a>.`:   "here (https://x.example/?a=1&b=2).",
		`<a href="javascript:x">here</a>`:                      "here",
		"a <!-- <b> --> b<script>x()</script> &lt;b&gt; 1 < 2": "a b <b> 1 < 2",
		`<img alt="cat" src="https://x.example/c.png">`:        "cat https://x.example/c.png",
	} {
		if got := Text(in); got != want {
			t.Errorf("%q\nbecame %q\nwant   %q", in, got, want)
		}
	}
}

func TestSending(t *testing.T) {
	var got []int
	fails := 2
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fails > 0 {
			fails--
			w.WriteHeader(503)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		if strings.Contains(string(raw), "bad") {
			w.WriteHeader(400)
			fmt.Fprint(w, `{"error":{"code":"invalid","message":"line 1: bad"}}`)
			return
		}
		if r.URL.EscapedPath() != "/v1/admin/boards/b/rooms/a%2Fb/import" {
			t.Error(r.URL.EscapedPath())
		}
		got = append(got, strings.Count(string(raw), "\n"))
		fmt.Fprintf(w, `{"imported":%d}`, got[len(got)-1])
	}))
	defer s.Close()
	target := &Target{URL: s.URL + "/", Token: "x", Board: "b", HTTP: s.Client(), Wait: time.Millisecond}
	lines := slices.Repeat([][]byte{[]byte("{}")}, 1100)
	if out, err := target.Import(t.Context(), "a/b", lines); err != nil || out.Imported != 1100 || !slices.Equal(got, []int{500, 500, 100}) {
		t.Error(out, err, got)
	}
	if _, err := target.Import(t.Context(), "a/b", [][]byte{[]byte("bad")}); err == nil || !strings.Contains(err.Error(), "line 1: bad") {
		t.Error(err)
	}
}

func TestFluxIsCutShort(t *testing.T) {
	f := &Flux{Board: "b", Rooms: Rooms{Template: "{id}"}, Done: func(string, string, int, Result, error) {}}
	if _, err := f.Move(t.Context(), strings.NewReader(`{"kind":"room","board":"b","room":"r"}`+"\n")); !errors.Is(err, ErrCut) {
		t.Error(err)
	}
}
