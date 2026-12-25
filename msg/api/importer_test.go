package api

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"testing"

	"github.com/lesomnus/flux/tools/importer"
)

// TestImporters sends what `flux import` makes of the fixtures to a server.
func TestImporters(t *testing.T) {
	e := startAdmin(t)
	to := &importer.Target{URL: e.url, Token: e.admin, Board: "open", HTTP: http.DefaultClient}
	plain, _ := importer.ParseFields("")
	for file, c := range map[string]struct {
		read   func(io.Reader) (*importer.Source, error)
		events int
		roots  int
	}{
		"disqus.xml":    {importer.Disqus, 3, 1},
		"wordpress.xml": {importer.WordPress, 2, 1},
		"remark42.json": {importer.Remark42, 4, 1},
		"commento.json": {importer.Commento, 3, 1},
		"isso.json":     {func(r io.Reader) (*importer.Source, error) { return importer.JSON(r, plain) }, 3, 1},
	} {
		raw, err := os.ReadFile("../../tools/importer/testdata/" + file)
		if err != nil {
			t.Fatal(err)
		}
		src, err := c.read(bytes.NewReader(raw))
		if err != nil {
			t.Fatal(file, err)
		}
		rooms, _ := importer.Plan(src, importer.Options{Rooms: importer.Rooms{Template: file + ":{path}"}, Users: map[string]string{"ada": "u1"}})
		if len(rooms) != 1 {
			t.Fatal(file, rooms)
		}
		for _, want := range []importer.Result{
			{Imported: c.events, HeadSeq: int64(c.events)}, {Duplicates: c.events, HeadSeq: int64(c.events)},
		} {
			if got, err := to.Import(t.Context(), rooms[0].Name, rooms[0].Lines); err != nil || got != want {
				t.Errorf("%s: %+v %v", file, got, err)
			}
		}
		if es := e.events("open", rooms[0].Name, "", "order=old"); len(es) != c.roots || es[0].(obj)["reply_count"] == 0.0 {
			t.Errorf("%s: %v", file, es)
		}
	}
}

func TestMoveABoard(t *testing.T) {
	e := startAdmin(t)
	a := e.user("chat", "u1")
	first := e.post("chat", "글/1", a, "hello")
	e.want(200, "POST", roomPath("chat", "글/1")+"/events", a, related("m.edit", first, "body", "hello there"))
	e.post("chat", "two", e.anon("chat", "x"), "hi")
	e.want(200, "PATCH", adminRoom("chat", "two"), e.admin, obj{"closed": true, "react": "users"})
	var export bytes.Buffer
	for _, l := range e.lines(e.of(e.a, "/export"), e.admin) {
		_ = json.NewEncoder(&export).Encode(l)
	}
	move := func(target *importer.Target) (rooms int) {
		f := &importer.Flux{Target: target, Board: "chat", Rooms: importer.Rooms{Template: "old/{id}"}}
		f.Done = func(from, room string, lines int, got importer.Result, err error) {
			rooms++
			if err != nil || target != nil && got.Imported+got.Duplicates != lines {
				t.Error(from, room, lines, got, err)
			}
		}
		if _, err := f.Move(t.Context(), bytes.NewReader(export.Bytes())); err != nil {
			t.Error(err)
		}
		return rooms
	}
	to := &importer.Target{URL: e.url, Token: e.stranger, Board: "theirs", HTTP: http.DefaultClient}
	// To look, to do, and to do again.
	for _, target := range []*importer.Target{nil, to, to} {
		if n := move(target); n != 2 {
			t.Error(n)
		}
	}
	if r := e.want(200, "GET", adminRoom("theirs", "old/two"), e.stranger, nil); r["closed"] != true || r["react"] != "users" || r["messages"] != 1.0 {
		t.Error(r)
	}
	es := list(e.want(200, "GET", adminRoom("theirs", "old/글/1")+"/events", e.stranger, nil), "events")
	if ev := es[0].(obj); ev["body"] != "hello there" || ev["edited_seq"] != 2.0 {
		t.Error(ev)
	}
}
