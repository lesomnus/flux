package api

import (
	"context"
	"errors"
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
	// told checks that the three places agree, and returns what they say.
	told := func() any {
		t.Helper()
		of := e.want(200, "GET", r, a, nil)
		log := e.want(200, "GET", r+"/events?view=log", a, nil)
		s.send(obj{"op": "sub", "board": "chat", "room": "r"})
		sub := s.next("sub")
		for _, o := range []obj{of, log, sub} {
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
