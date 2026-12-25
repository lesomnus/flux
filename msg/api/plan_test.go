package api

import (
	"context"
	"strconv"
	"sync/atomic"
	"testing"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/msg/webhook"
)

// planned is a directory whose tenants have a plan, as the control plane's do.
type planned struct {
	directory.Directory
	over, bare atomic.Bool
}

func (d *planned) Board(ctx context.Context, id string) (*directory.Board, error) {
	b, err := d.Directory.Board(ctx, id)
	if err != nil || !d.over.Load() {
		return b, err
	}
	v := *b
	v.Restricted = directory.RestrictedQuota
	return &v, nil
}

func (d *planned) Tenant(ctx context.Context, id string) (*directory.Tenant, error) {
	t, err := d.Directory.Tenant(ctx, id)
	if err != nil {
		return nil, err
	}
	v := *t
	v.NoWebhooks = d.bare.Load()
	return &v, nil
}

func startPlanned(t *testing.T) (*adminEnv, *planned) {
	e := startAdmin(t)
	d := &planned{Directory: e.api.Directory}
	e.api.Directory = d
	return e, d
}

func TestARestrictedBoardIsReadOnly(t *testing.T) {
	e, d := startPlanned(t)
	who, ann := e.whoami("open", "ann")
	mod := e.user("open", "mod", "moderator")
	first := e.post("open", "r", ann, "before")
	second := e.post("open", "r", ann, "also before")
	third := e.post("open", "r", ann, "and this")
	_, careful := e.whoami("careful", "ann")
	e.want(200, "POST", roomPath("careful", "r")+"/events", careful, message("wait for me"))
	ws := e.join(ann, "open", "r")

	d.over.Store(true)
	er := e.refused("restricted", "open", "r", ann)
	if er["reason"] != "quota" {
		t.Fatalf("no reason in %v", er)
	}
	e.want(403, "POST", roomPath("open", "r")+"/events", ann, obj{"id": message("")["id"], "type": "m.reaction", "target": first, "key": "+1"})
	e.want(403, "POST", roomPath("open", "r")+"/events", mod, message("not even I"))
	ws.send(obj{"op": "send", "ref": 7, "board": "open", "room": "r", "event": message("x")})
	if f := ws.next("err"); f["code"] != "restricted" || f["reason"] != "quota" {
		t.Fatalf("over the socket: %v", f)
	}
	// Reading goes on, with or without a session, and says how it is.
	if n := len(e.events("open", "r", "", "")); n != 3 {
		t.Fatalf("%d events", n)
	}
	room := e.want(200, "GET", roomPath("open", "r"), ann, nil)
	if r, _ := room["refused"].(obj); room["can_write"] != false || room["can_react"] != false || r["code"] != "restricted" || r["until"] != nil {
		t.Fatalf("the room says %v", room)
	}
	if room = e.want(200, "GET", roomPath("open", "r"), "", nil); room["refused"] != nil {
		t.Fatalf("a reader is refused nothing: %v", room)
	}
	e.want(200, "PUT", roomPath("open", "r")+"/read", ann, obj{"seq": 2})

	// So do taking back, moderating, and leaving with the data.
	redact := func(id string) obj { return obj{"id": message("")["id"], "type": store.TypeRedaction, "target": id} }
	e.want(200, "POST", roomPath("open", "r")+"/events", ann, redact(first))
	e.want(200, "POST", roomPath("open", "r")+"/events", mod, redact(second))
	e.want(200, "POST", adminRoom("open", "r")+"/events/"+third+"/redact", e.mod, nil)
	e.want(200, "POST", e.of(e.a, "/held/approve"), e.mod, obj{"ids": []any{e.queue("board=careful&room=r")[0].(obj)["id"]}})
	if lines := e.lines(e.of(e.a, "/participants/"+who+"/export"), e.admin); len(lines) == 0 {
		t.Fatal("no export")
	}

	d.over.Store(false)
	e.post("open", "r", ann, "again")
	if room = e.want(200, "GET", roomPath("open", "r"), ann, nil); room["can_write"] != true || room["refused"] != nil {
		t.Fatalf("the room says %v", room)
	}
}

func TestARestrictedBoardTakesNoFiles(t *testing.T) {
	e := startFiles(t, "dir", 0)
	d := &planned{Directory: e.api.Directory}
	e.api.Directory = d
	_, ann := e.whoami("pics", "ann")
	id := e.upload("pics", "r", ann, "a.png", "image/png", picture())
	d.over.Store(true)
	for path, body := range map[string]any{
		"/files":  obj{"name": "b.png", "size": 10, "type": "image/png"},
		"/events": carrying("with it", id),
	} {
		out := e.want(403, "POST", roomPath("pics", "r")+path, ann, body)
		if er := out["error"].(obj); er["code"] != "restricted" || er["reason"] != "quota" {
			t.Fatalf("%s: %v", path, out)
		}
	}
	d.over.Store(false)
	e.want(200, "POST", roomPath("pics", "r")+"/events", ann, carrying("with it", id))
}

func TestAPlanWithoutWebhooks(t *testing.T) {
	e, d := startPlanned(t)
	e.api.Webhooks = webhook.New(webhook.Config{Store: e.api.Store, Log: e.api.Log, Private: true, Withheld: directory.NoWebhooks(d)})
	hooks := e.of(e.a, "/webhooks")
	body := obj{"url": "http://127.0.0.1:1/x", "kinds": []string{"message.created"}}
	h := e.want(200, "POST", hooks, e.admin, body)
	one := hooks + "/" + strconv.FormatFloat(h["id"].(float64), 'f', 0, 64)
	_, ann := e.whoami("open", "ann")
	e.post("open", "r", ann, "told")
	waiting := func() int { return len(e.want(200, "GET", one+"/deliveries", e.admin, nil)["deliveries"].([]any)) }
	if n := waiting(); n != 1 {
		t.Fatalf("%d deliveries", n)
	}

	d.bare.Store(true)
	e.want(403, "POST", hooks, e.admin, body)
	e.want(403, "PATCH", one, e.admin, obj{"disabled": false})
	e.post("open", "r", ann, "not told")
	if n := waiting(); n != 1 {
		t.Fatalf("%d deliveries of a tenant without webhooks", n)
	}
	e.want(200, "PATCH", one, e.admin, obj{"disabled": true})
	e.want(204, "DELETE", one, e.admin, nil)
}
