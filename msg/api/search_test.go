package api

import (
	"context"
	"fmt"
	"net/url"
	"strings"
	"testing"

	"golang.org/x/text/unicode/norm"

	"github.com/lesomnus/flux/msg/ratelimit"
	"github.com/lesomnus/flux/msg/store"
)

func bodies(out obj) string {
	var s []string
	for _, v := range list(out, "results") {
		s = append(s, fmt.Sprint(v.(obj)["event"].(obj)["body"]))
	}
	return strings.Join(s, "|")
}

func (e *env) search(path, token, q string) obj {
	e.Helper()
	return e.want(200, "GET", path+"?q="+url.QueryEscape(q), token, nil)
}

func TestSearch(t *testing.T) {
	e := start(t, 0)
	const board = "/v1/boards/found/search"
	room := roomPath("found", "글/1") + "/search"
	out := e.want(200, "POST", "/v1/session", "", obj{"board": "found", "seed": "a"})
	if out["board"].(obj)["features"].(obj)["search"] != true {
		t.Error(out)
	}
	a := out["token"].(string)
	first := e.post("found", "글/1", a, "😂 회의실의자를 Meeting 뒤에")
	e.post("found", "other", a, norm.NFD.String("의자"))
	e.want(200, "POST", roomPath("found", "글/1")+"/events", a, related("m.reaction", first, "key", "👍"))

	for _, c := range []struct{ path, q, want string }{
		{board, "의자", norm.NFD.String("의자") + "|😂 회의실의자를 Meeting 뒤에"},
		{board, norm.NFD.String("의자를"), "😂 회의실의자를 Meeting 뒤에"},
		{board, "의", norm.NFD.String("의자") + "|😂 회의실의자를 Meeting 뒤에"},
		{board, "ｍeeting 회의", "😂 회의실의자를 Meeting 뒤에"},
		{board, `"의자를 meeting"`, "😂 회의실의자를 Meeting 뒤에"},
		{board, `"meeting 의자를"`, ""},
		{board, "😂", "😂 회의실의자를 Meeting 뒤에"},
		{board, "의자 없다", ""},
		{room, "의자", "😂 회의실의자를 Meeting 뒤에"},
	} {
		for _, token := range []string{a, ""} {
			if got := bodies(e.search(c.path, token, c.q)); got != c.want {
				t.Errorf("%s %s: %q", c.path, c.q, got)
			}
		}
	}
	got := list(e.search(room, "", "의자 meet"), "results")[0].(obj)
	if got["room"] != "글/1" || fmt.Sprint(got["matches"]) != "[[6 8] [10 14]]" || got["event"].(obj)["score"] != 1.0 {
		t.Error(got)
	}
	if out := e.want(200, "GET", board+"?q="+url.QueryEscape("의자")+"&room=other&limit=1", "", nil); len(list(out, "results")) != 1 || out["next"] != nil || out["complete"] != false {
		t.Error(out)
	}
	page := e.want(200, "GET", board+"?q="+url.QueryEscape("의자")+"&limit=1", "", nil)
	e.post("found", "other", a, "새 의자")
	if out := e.want(200, "GET", board+"?q="+url.QueryEscape("의자")+"&limit=1&before="+page["next"].(string), "", nil); bodies(out) != "😂 회의실의자를 Meeting 뒤에" || out["next"] != nil {
		t.Error(out)
	}

	for path, status := range map[string]int{
		board:                                    401, // not public, below
		roomPath("closed", "r") + "/search":      401,
		"/v1/boards/open/search":                 403,
		roomPath("lobby", "r") + "/search":       403,
		"/v1/boards/nowhere/search":              404,
		board + "?q=%20":                         400,
		board + "?q=x&before=junk":               400,
		board + "?q=x&limit=0":                   400,
		board + "?q=x&room=..":                   400,
		board + "?q=" + strings.Repeat("a", 101): 413,
	} {
		if path == board {
			path = "/v1/boards/closed/search"
		}
		if !strings.Contains(path, "?") {
			path += "?q=x"
		}
		e.want(status, "GET", path, "", nil)
	}
	e.want(403, "GET", "/v1/boards/closed/search?q=x", a, nil) // a session of another board
}

func TestSearchRate(t *testing.T) {
	e := start(t, 0)
	e.api.Limits.Searches = ratelimit.MustParse("1/h:2")
	const path = "/v1/boards/found/search?q=x"
	for _, token := range []string{"", e.anon("found", "a"), e.anon("found", "b")} {
		e.want(200, "GET", path, token, nil)
		e.want(200, "GET", path, token, nil)
		e.want(429, "GET", path, token, nil)
	}
}

// stuck is an engine that takes too long.
type stuck struct{}

func (stuck) Search(context.Context, store.SearchQuery) (*store.SearchPage, error) {
	return nil, &store.Refusal{Code: "unavailable", Message: "slow"}
}

func TestSearchTooSlow(t *testing.T) {
	e := start(t, 0)
	e.api.Search = stuck{}
	status, out, h := e.call("GET", "/v1/boards/found/search?q=x", "", nil)
	if status != 503 || out["error"].(obj)["message"] != "slow" || h.Get("Retry-After") == "" || h.Get("Cache-Control") != "no-store" {
		t.Error(status, out, h)
	}
}

func TestSearchHidesWhatIsHeld(t *testing.T) {
	e := startAdmin(t)
	annID, ann := e.whoami("found", "ann")
	bob := e.anon("found", "bob")
	const board = "/v1/boards/found/search"
	id := e.post("found", "r", ann, "나쁜 의자")
	e.post("found", "r", bob, "좋은 의자")
	e.want(200, "POST", roomPath("found", "r")+"/events/"+id+"/report", bob, nil)
	all := e.of(e.a, "/search")
	for _, c := range []struct{ path, token string }{{board, ""}, {board, bob}, {board, ann}, {all, e.mod}} {
		if got := bodies(e.search(c.path, c.token, "의자")); got != "좋은 의자" {
			t.Errorf("%s: %q", c.path, got)
		}
	}
	e.want(200, "POST", adminRoom("found", "r")+"/events/"+id+"/dismiss", e.mod, nil)
	if got := bodies(e.search(board, bob, "의자")); got != "좋은 의자|나쁜 의자" {
		t.Error(got)
	}

	// What waits is found once it is approved.
	waits := e.anon("found2", "ann")
	e.post("found2", "r", waits, "기다린 의자")
	if got := bodies(e.search("/v1/boards/found2/search", waits, "기다린")); got != "" {
		t.Error(got)
	}
	e.want(200, "POST", e.of(e.a, "/held/approve"), e.mod, obj{"ids": []any{e.queue("board=found2")[0].(obj)["id"]}})
	if got := bodies(e.search("/v1/boards/found2/search", waits, "기다린")); got != "기다린 의자" {
		t.Error(got)
	}

	// Staff look through all boards of their tenant, or less.
	theirs := e.anon("theirs", "x")
	e.post("theirs", "r", theirs, "남의 의자")
	for query, want := range map[string]string{
		"":                                  "기다린 의자|좋은 의자|나쁜 의자",
		"&board=found&room=r":               "좋은 의자|나쁜 의자",
		"&participant=" + annID:             "기다린 의자|나쁜 의자",
		"&board=found&participant=" + annID: "나쁜 의자",
	} {
		if got := bodies(e.want(200, "GET", all+"?q="+url.QueryEscape("의자")+query, e.mod, nil)); got != want {
			t.Errorf("%s: %q", query, got)
		}
	}
	if got := bodies(e.search(e.of(e.b, "/search"), e.operator, "의자")); got != "남의 의자" {
		t.Error(got)
	}
	e.want(404, "GET", e.of(e.b, "/search?q=x"), e.mod, nil)
	e.want(404, "GET", all+"?q=x&board=theirs", e.mod, nil)
	e.want(403, "GET", all+"?q=x&board=chat", e.mod, nil)
	e.want(400, "GET", all+"?q=x&room=r", e.mod, nil)
	e.want(401, "GET", all+"?q=x", ann, nil)
}
