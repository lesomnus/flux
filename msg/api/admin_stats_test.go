package api

import (
	"testing"
	"time"

	"github.com/lesomnus/flux/msg/stats"
	"github.com/lesomnus/flux/msg/store"
)

func TestAnalytics(t *testing.T) {
	e := startAdmin(t)
	st := e.api.Store
	e.post("chat", "r", e.anon("chat", "s"), "one")
	e.post("open", "q", e.anon("open", "s"), "two")
	e.post("open", "q", e.anon("open", "s"), "three")
	stranger := e.post("theirs", "secret", e.anon("theirs", "s"), "theirs")
	c := e.dial() // nobody yet
	if got := e.api.Sockets(); len(got) != 0 {
		t.Error(got)
	}
	c.send(obj{"op": "hello", "token": e.anon("chat", "s")})
	c.next("ready")
	if got := e.api.Sockets(); got[store.BoardKey{Tenant: e.a, Board: "chat"}] != 1 || len(got) != 1 {
		t.Error(got)
	}
	if _, err := stats.New(stats.Config{Store: st}).All(t.Context()); err != nil {
		t.Fatal(err)
	}

	sum := func(out obj) (n float64) {
		for _, d := range out["days"].([]any) {
			n += d.(obj)["messages"].(float64)
		}
		return n
	}
	board := func(id, path string) string { return "/v1/admin/boards/" + id + "/analytics" + path }
	out := e.want(200, "GET", e.of(e.a, "/analytics"), e.mod, nil)
	if sum(out) != 3 || out["tenant"] != e.a || out["as_of"] == nil || len(out["hours"].([]any)) != 7 || out["board"] != nil {
		t.Error(out)
	}
	if out := e.want(200, "GET", board("open", ""), e.mod, nil); sum(out) != 2 || out["board"] != "open" {
		t.Error(out)
	}
	if out := e.want(200, "GET", e.of(e.a, "/analytics/rooms?limit=1"), e.mod, nil); names(out, "rooms", "room") != "q" {
		t.Error(out)
	}
	if out := e.want(200, "GET", board("chat", "/rooms"), e.mod, nil); names(out, "rooms", "room") != "r" {
		t.Error(out)
	}
	// Anonymous people are nobody in particular.
	if out := e.want(200, "GET", e.of(e.a, "/analytics/writers"), e.mod, nil); len(out["writers"].([]any)) != 0 {
		t.Error(out)
	}
	if out := e.want(200, "GET", e.of(e.a, "/analytics?from=2020-01-01&to=2020-01-31"), e.mod, nil); sum(out) != 0 {
		t.Error(out)
	}
	e.want(400, "GET", e.of(e.a, "/analytics?from=yesterday"), e.mod, nil)
	e.want(400, "GET", e.of(e.a, "/analytics/rooms?limit=x"), e.mod, nil)

	// The staff of one tenant and what is another's.
	for _, path := range []string{"", "/rooms", "/writers"} {
		e.want(404, "GET", e.of(e.a, "/analytics"+path), e.stranger, nil)
		e.want(404, "GET", board("chat", path), e.stranger, nil)
		e.want(401, "GET", board("chat", path), "", nil)
	}
	if out := e.want(200, "GET", e.of(e.b, "/analytics/rooms"), e.stranger, nil); names(out, "rooms", "room") != "secret" {
		t.Error(out, stranger)
	}

	from := "?from=" + time.Now().UTC().AddDate(0, 0, -1).Format(time.DateOnly)
	for _, path := range []string{"/v1/admin/analytics", "/v1/admin/analytics/tenants"} {
		e.want(403, "GET", path, e.admin, nil)
	}
	if out := e.want(200, "GET", "/v1/admin/analytics"+from, e.operator, nil); sum(out) < 4 {
		t.Error(out)
	}
	found := false
	for _, v := range e.want(200, "GET", "/v1/admin/analytics/tenants"+from+"&limit=200", e.operator, nil)["tenants"].([]any) {
		found = found || v.(obj)["tenant"] == e.a && v.(obj)["messages"] == 3.0
	}
	if !found {
		t.Error("the ranking has not the tenant")
	}
}
