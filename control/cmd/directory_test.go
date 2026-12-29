package cmd_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/lesomnus/xli/cfg/ref"

	"github.com/lesomnus/payday/auth"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/cmd"
)

const directoryToken = "a-directory-token-of-the-deployment"

type directory struct {
	u   *up
	url string
}

func (u *up) directory() *directory {
	var t ref.String
	u.NoError(t.UnmarshalText([]byte(directoryToken)))
	h, err := u.s.Directory(u.t.Context(), cmd.DirectoryConfig{Addr: "127.0.0.1:0", Tokens: []ref.String{t}})
	u.NoError(err)
	s := httptest.NewServer(h)
	u.t.Cleanup(s.Close)

	return &directory{u, s.URL}
}

// ask is a call as the message server makes it: plain HTTP and JSON.
func (d *directory) ask(token, method, body string) (int, map[string]any) {
	return post(d.u, d.url+"/flux.DirectoryService/"+method, body, map[string]string{"authorization": token})
}

func post(u *up, url, body string, header map[string]string) (int, map[string]any) {
	req, err := http.NewRequest("POST", url, bytes.NewBufferString(body))
	u.NoError(err)
	req.Header.Set("content-type", "application/json")
	req.Header.Set("connect-protocol-version", "1")
	for k, v := range header {
		if v != "" {
			req.Header.Set(k, v)
		}
	}
	res, err := http.DefaultClient.Do(req)
	u.NoError(err)
	defer res.Body.Close()
	b, err := io.ReadAll(res.Body)
	u.NoError(err)
	v := map[string]any{}
	_ = json.Unmarshal(b, &v)

	return res.StatusCode, v
}

func (d *directory) get(method, body string) (int, map[string]any) {
	return d.ask("Bearer "+directoryToken, method, body)
}

func TestTheDirectoryAnswersABoardWithItsTenant(t *testing.T) {
	u := setup(t)
	d := u.directory()
	b, err := u.app.Board().Add(as(t, "@acme/admin"), app.BoardAddRequest_builder{
		Alias: "lobby", Preset: app.Preset_PRESET_CHAT, Write: app.Who_WHO_WRITERS, PublicRead: true,
		Origins:   app.Origins_builder{Items: []string{"https://a.test"}}.Build(),
		Retention: app.Retention_builder{MaxAgeSeconds: 60, MaxEvents: 10, MaxBytes: 1 << 40}.Build(),
		Features:  app.Features_builder{RoomList: true}.Build(),
		Limits:    app.Limits_builder{Participant: "10/s:3"}.Build(),
	}.Build())
	u.NoError(err)

	code, v := d.get("GetBoard", `{"id":"`+str(b.GetId())+`"}`)
	u.Equal(200, code, "%v", v)
	u.Equal(str(b.GetId()), v["id"])
	u.Equal(u.acme.String(), v["tenant"])
	u.Equal("chat", v["preset"])
	u.Equal("board", v["anonymity"])
	u.Equal("writers", v["write"])
	u.Equal("anyone", v["react"])
	u.Equal(true, v["publicRead"])
	u.Equal("writers", v["pin"])
	u.Equal(false, v["userIds"])
	u.Equal("off", v["presenceList"])
	u.Equal([]any{"https://a.test"}, v["origins"])
	u.Equal(map[string]any{"maxAgeSeconds": 60.0, "maxEvents": 10.0, "maxBytes": "1099511627776"}, v["retention"])
	u.Equal(map[string]any{"typing": true, "presence": true, "roomList": true, "files": false, "search": false, "notifications": false}, v["features"])
	u.Equal(map[string]any{"maxBytes": "10485760", "maxCount": 10.0, "types": []any{"image/*", "audio/*", "video/*", "application/pdf", "text/plain"}, "upload": "users"}, v["files"])
	u.Equal(map[string]any{"level": "all", "autoFollow": false, "windowSeconds": 60.0, "pauseSeconds": 600.0, "daily": 20.0, "snippet": false, "digestHour": 0.0}, v["notifications"])
	u.Equal(map[string]any{"format": "", "images": false, "previews": 0.0, "previewImages": "link", "polls": "off", "vote": "users", "reactions": []any{}}, v["render"])
	u.Equal(v["render"], v["content"]) // its old name, until v0.2.0
	u.Equal("open", v["access"])
	u.Equal(map[string]any{"create": "off", "max": 20.0}, v["memberRooms"])
	u.Equal(map[string]any{"from": "off", "anonymous": false, "maxPeople": 8.0, "staff": "reported"}, v["direct"])
	u.Equal(map[string]any{"participant": "10/s:3", "room": ""}, v["limits"])
	secret, err := base64.StdEncoding.DecodeString(v["anonymousSecret"].(string))
	u.NoError(err)
	u.Len(secret, 32)

	u.Equal(map[string]any{"mode": "none", "reports": "anyone", "hideAfter": 0.0, "maxLinks": 0.0, "repeat": "off"}, v["moderation"])

	by := app.BoardRef_builder{Id: b.GetId()}.Build()
	b, err = u.app.Board().Update(as(t, "@acme/admin"), app.BoardUpdateRequest_builder{Ref: by, Moderation: app.Moderation_builder{
		Mode: app.ModerationMode_MODERATION_MODE_HOLD_ANONYMOUS, Reports: app.Reporters_REPORTERS_OFF, HideAfter: 3, MaxLinks: 2, Repeat: "3/m:3",
	}.Build()}.Build())
	u.NoError(err)
	_, v2 := d.get("GetBoard", `{"id":"`+str(b.GetId())+`"}`)
	u.Equal(map[string]any{"mode": "hold_anonymous", "reports": "off", "hideAfter": 3.0, "maxLinks": 2.0, "repeat": "3/m:3"}, v2["moderation"])
	// Emptied is the defaults again, and a rate that is not said is off.
	_, err = u.app.Board().Update(as(t, "@acme/admin"), app.BoardUpdateRequest_builder{Ref: by, Moderation: &app.Moderation{}}.Build())
	u.NoError(err)
	_, v2 = d.get("GetBoard", `{"id":"`+str(b.GetId())+`"}`)
	u.Equal(v["moderation"], v2["moderation"])
	// And so is a board of before there was moderation, whose column is null.
	_, err = u.s.Db.Exec("UPDATE board SET moderation = NULL, limits = NULL, files = NULL, notifications = NULL, render = NULL, member_rooms = NULL, direct = NULL, pin = NULL, user_ids = NULL, presence_list = NULL")
	u.NoError(err)
	code, v2 = d.get("GetBoard", `{"id":"`+str(b.GetId())+`"}`)
	u.Equal(200, code)
	u.Equal(v["moderation"], v2["moderation"])
	u.Equal(map[string]any{"participant": "", "room": ""}, v2["limits"])
	u.Equal(map[string]any{"maxBytes": "0", "maxCount": 0.0, "types": []any{}, "upload": ""}, v2["files"])
	u.Equal(map[string]any{"level": "", "autoFollow": false, "windowSeconds": 0.0, "pauseSeconds": 0.0, "daily": 0.0, "snippet": false, "digestHour": 0.0}, v2["notifications"])
	u.Equal(map[string]any{"format": "", "images": false, "previews": 0.0, "previewImages": "", "polls": "", "vote": "", "reactions": []any{}}, v2["render"])
	u.Equal("", v2["access"])
	u.Equal("", v2["pin"])
	u.Equal(false, v2["userIds"])
	u.Equal("", v2["presenceList"])
	u.Equal(map[string]any{"create": "", "max": 0.0}, v2["memberRooms"])
	u.Equal(map[string]any{"from": "", "anonymous": false, "maxPeople": 0.0, "staff": ""}, v2["direct"])

	_, err = u.app.Board().Update(as(t, "@acme/admin"), app.BoardUpdateRequest_builder{
		Ref: by, Pin: new(app.Pinners_PINNERS_MODERATORS), UserIds: new(true), PresenceList: new(app.PresenceList_PRESENCE_LIST_OPTIONAL), Features: app.Features_builder{Files: true, Search: true, Notifications: true}.Build(),
		Files:         app.Files_builder{MaxBytes: 5 << 30, MaxCount: 1, Types: []string{"Image/PNG", "*/*"}, Upload: app.Who_WHO_ANYONE}.Build(),
		Notifications: app.Notifications_builder{Level: app.NotifyLevel_NOTIFY_LEVEL_MENTIONS, AutoFollow: true, WindowSeconds: 5, Snippet: true, DigestHour: 23}.Build(),
		MemberRooms:   app.MemberRooms_builder{Access: app.RoomAccess_ROOM_ACCESS_MEMBERS, Create: app.RoomMakers_ROOM_MAKERS_WRITERS, Max: 3}.Build(),
		Direct:        app.Direct_builder{From: app.DirectFrom_DIRECT_FROM_SHARED, Anonymous: true, MaxPeople: 2, Staff: app.DirectStaff_DIRECT_STAFF_ALL}.Build(),
		Render: app.Render_builder{Format: app.BodyFormat_BODY_FORMAT_MARKDOWN, Images: true, Previews: 5, PreviewImages: app.PreviewImages_PREVIEW_IMAGES_PROXY,
			Polls: app.Pollers_POLLERS_ANYONE, Vote: app.Who_WHO_WRITERS, Reactions: []string{"👍", ":*:"}}.Build(),
	}.Build())
	u.NoError(err)
	_, v2 = d.get("GetBoard", `{"id":"`+str(b.GetId())+`"}`)
	u.Equal(map[string]any{"typing": true, "presence": true, "roomList": false, "files": true, "search": true, "notifications": true}, v2["features"])
	u.Equal(map[string]any{"maxBytes": "5368709120", "maxCount": 1.0, "types": []any{"image/png", "*/*"}, "upload": "anyone"}, v2["files"])
	u.Equal(map[string]any{"level": "mentions", "autoFollow": true, "windowSeconds": 5.0, "pauseSeconds": 600.0, "daily": 20.0, "snippet": true, "digestHour": 23.0}, v2["notifications"])
	u.Equal(map[string]any{"format": "markdown", "images": true, "previews": 5.0, "previewImages": "proxy", "polls": "anyone", "vote": "writers", "reactions": []any{"👍", ":*:"}}, v2["render"])
	u.Equal(v2["render"], v2["content"])
	u.Equal("members", v2["access"])
	u.Equal("moderators", v2["pin"])
	u.Equal(true, v2["userIds"])
	u.Equal("optional", v2["presenceList"])
	u.Equal(map[string]any{"create": "writers", "max": 3.0}, v2["memberRooms"])
	u.Equal(map[string]any{"from": "shared", "anonymous": true, "maxPeople": 2.0, "staff": "all"}, v2["direct"])

	// Plain is what somebody asked for, and unsaid is unsaid again.
	for f, want := range map[app.BodyFormat]string{app.BodyFormat_BODY_FORMAT_PLAIN: "plain", app.BodyFormat_BODY_FORMAT_UNSPECIFIED: ""} {
		b, err = u.app.Board().Update(as(t, "@acme/admin"), app.BoardUpdateRequest_builder{Ref: by, Render: app.Render_builder{Format: f}.Build()}.Build())
		u.NoError(err)
		u.Equal(f, b.GetRender().GetFormat())
		_, v2 = d.get("GetBoard", `{"id":"`+str(b.GetId())+`"}`)
		u.Equal(want, v2["render"].(map[string]any)["format"])
	}

	_, tenant := d.get("GetTenant", `{"id":"`+u.acme.String()+`"}`)
	u.Equal(v["anonymousSecret"], tenant["anonymousSecret"])
	_, other := d.get("GetTenant", `{"id":"`+u.beta.String()+`"}`)
	u.NotEqual(v["anonymousSecret"], other["anonymousSecret"])
}

func TestTheDirectoryAnswersAKeyAcrossTenants(t *testing.T) {
	u := setup(t)
	d := u.directory()
	k, err := u.app.OperatorKey().Issue(as(t, "@beta/admin"), app.OperatorKeyIssueRequest_builder{Alg: new(app.KeyAlg_KEY_ALG_HS256)}.Build())
	u.NoError(err)

	code, v := d.get("GetKey", `{"kid":"`+k.GetKid()+`"}`)
	u.Equal(200, code, "%v", v)
	u.Equal(k.GetKid(), v["kid"])
	u.Equal(u.beta.String(), v["tenant"])
	u.Equal("HS256", v["alg"])
	u.Equal([]any{}, v["boards"])
	secret, _ := base64.StdEncoding.DecodeString(v["secret"].(string))
	u.Equal(k.GetSecret(), string(secret))

	_, err = u.app.OperatorKey().Erase(as(t, "@beta/admin"), app.OperatorKeyRef_builder{Id: k.GetKey().GetId()}.Build())
	u.NoError(err)
	code, v = d.get("GetKey", `{"kid":"`+k.GetKid()+`"}`)
	u.Equal(404, code)
	u.Equal("not_found", v["code"])
}

func TestWhatIsGoneIsNotInTheDirectory(t *testing.T) {
	u := setup(t)
	d := u.directory()
	ctx := as(t, "@acme/admin")
	b, err := u.app.Board().Add(ctx, app.BoardAddRequest_builder{Alias: "blog"}.Build())
	u.NoError(err)
	k, err := u.app.OperatorKey().Issue(ctx, app.OperatorKeyIssueRequest_builder{Alg: new(app.KeyAlg_KEY_ALG_HS256)}.Build())
	u.NoError(err)
	id := `{"id":"` + str(b.GetId()) + `"}`

	is := func(want int) {
		t.Helper()
		code, _ := d.get("GetBoard", id)
		u.Equal(want, code)
		code, _ = d.get("GetKey", `{"kid":"`+k.GetKid()+`"}`)
		u.Equal(want, code)
		code, _ = d.get("GetTenant", `{"id":"`+u.acme.String()+`"}`)
		u.Equal(want, code)
	}
	is(200)
	_, err = u.s.Ungated.Tenant().Close(t.Context(), app.TenantCloseRequest_builder{Ref: tref(u.acme)}.Build())
	u.NoError(err)
	is(404)
	_, err = u.s.Ungated.Tenant().Reopen(t.Context(), app.TenantReopenRequest_builder{Ref: tref(u.acme)}.Build())
	u.NoError(err)
	is(200)

	_, err = u.app.Board().Erase(ctx, app.BoardRef_builder{Id: b.GetId()}.Build())
	u.NoError(err)
	code, _ := d.get("GetBoard", id)
	u.Equal(404, code)

	for _, bad := range []string{`{}`, `{"id":"demo"}`, `{"id":"' or 1=1"}`} {
		code, _ := d.get("GetBoard", bad)
		u.Equal(404, code, bad)
	}
}

func TestTheDirectoryIsTheMessageServersAlone(t *testing.T) {
	u := setup(t)
	d := u.directory()
	id := `{"id":"` + u.acme.String() + `"}`

	for name, cred := range map[string]string{
		"nothing":           "",
		"a staff member":    auth.MethodPlain + " @acme/admin",
		"another token":     "Bearer another-token-that-is-long-enough-too",
		"a prefix":          "Bearer " + directoryToken[:20],
		"another scheme":    "Basic " + directoryToken,
		"a staff key":       "Bearer rt_whatever",
		"the token, unsaid": directoryToken,
	} {
		t.Run(name, func(t *testing.T) {
			for _, m := range []string{"GetBoard", "GetTenant", "GetKey", "GetChanges", "GetStaff"} {
				code, v := d.ask(cred, m, id)
				u.Equal(401, code, "%s: %v", m, v)
			}
		})
	}

	// And the listener people call does not have the service at all.
	_, err := app.NewDirectoryServiceClient(u.conn).GetTenant(as(t, "@acme/admin"), app.DirectoryGetTenantRequest_builder{Id: u.acme.String()}.Build())
	u.Error(err)
	_, err = app.NewDirectoryServiceClient(u.conn).GetTenant(auth.BearerProvider(directoryToken).Provide(t.Context()), app.DirectoryGetTenantRequest_builder{Id: u.acme.String()}.Build())
	u.Error(err)
	// Nor does the directory have anything else.
	code, _ := post(u, d.url+"/flux.BoardService/List", `{}`, map[string]string{"authorization": "Bearer " + directoryToken})
	u.Equal(404, code)
}

func TestChangesSayWhatToDrop(t *testing.T) {
	u := setup(t)
	d := u.directory()
	ctx := as(t, "@acme/admin")

	code, v := d.get("GetChanges", `{}`)
	u.Equal(200, code)
	u.NotEmpty(v["next"])
	u.Empty(v["tenants"])

	b, err := u.app.Board().Add(ctx, app.BoardAddRequest_builder{Alias: "blog"}.Build())
	u.NoError(err)
	k, err := u.app.OperatorKey().Issue(ctx, app.OperatorKeyIssueRequest_builder{Alg: new(app.KeyAlg_KEY_ALG_HS256)}.Build())
	u.NoError(err)
	time.Sleep(5 * time.Millisecond)
	since := `{"since":"` + time.Now().UTC().Format(time.RFC3339Nano) + `"}`
	_, v = d.get("GetChanges", since)
	u.Empty(v["boards"])

	_, err = u.app.Board().Erase(ctx, app.BoardRef_builder{Id: b.GetId()}.Build())
	u.NoError(err)
	_, err = u.app.OperatorKey().Erase(ctx, app.OperatorKeyRef_builder{Id: k.GetKey().GetId()}.Build())
	u.NoError(err)
	_, err = u.s.Ungated.TenantSecret().Rotate(context.Background(), app.TenantSecretRotateRequest_builder{Tenant: tref(u.beta)}.Build())
	u.NoError(err)

	_, v = d.get("GetChanges", since)
	u.Equal([]any{str(b.GetId())}, v["boards"])
	u.Equal([]any{k.GetKid()}, v["keys"])
	u.Equal([]any{u.beta.String()}, v["tenants"])
}

func TestARotationChangesTheSecret(t *testing.T) {
	u := setup(t)
	d := u.directory()
	id := `{"id":"` + u.acme.String() + `"}`
	_, was := d.get("GetTenant", id)
	_, err := u.s.Ungated.TenantSecret().Rotate(t.Context(), app.TenantSecretRotateRequest_builder{Tenant: tref(u.acme)}.Build())
	u.NoError(err)
	_, is := d.get("GetTenant", id)
	u.NotEqual(was["anonymousSecret"], is["anonymousSecret"])
}
