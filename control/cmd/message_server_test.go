package cmd_test

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
	"uuid"

	"github.com/lesomnus/payday/pdtest"

	app "github.com/lesomnus/flux/control"
)

// MessageServerBin names a build of the message server (`go build ./cmd/flux` at the root
// of the repository), which is a module of its own. Its test needs PostgreSQL as well.
const MessageServerBin = "FLUX_TEST_MESSAGE_SERVER"

// What the directory says is what the message server does: this one asks a real one.
func TestAMessageServerHoldsToTheDirectory(t *testing.T) {
	bin := os.Getenv(MessageServerBin)
	if bin == "" || os.Getenv(pdtest.Postgres) == "" {
		t.Skipf("no %s, or no %s", MessageServerBin, pdtest.Postgres)
	}
	u := setup(t)
	d := u.directory()
	acme := as(t, "@acme/admin")
	add := func(alias string, pin app.Pinners, ids bool, list app.PresenceList) string {
		b, err := u.app.Board().Add(acme, app.BoardAddRequest_builder{Alias: alias, Pin: &pin, UserIds: &ids, PresenceList: &list}.Build())
		u.NoError(err)
		return str(b.GetId())
	}
	strict := add("strict", app.Pinners_PINNERS_MODERATORS, true, app.PresenceList_PRESENCE_LIST_REQUIRED)
	id, err := uuid.Parse(strict)
	u.NoError(err)
	_, err = u.app.Board().Update(acme, app.BoardUpdateRequest_builder{Ref: app.BoardRef_builder{Id: id[:]}.Build(), Render: app.Render_builder{Format: app.BodyFormat_BODY_FORMAT_PLAIN}.Build()}.Build())
	u.NoError(err)
	loose := add("loose", app.Pinners_PINNERS_UNSPECIFIED, false, app.PresenceList_PRESENCE_LIST_UNSPECIFIED)
	issue := func(boards ...string) *app.OperatorKeyIssueResponse {
		k, err := u.app.OperatorKey().Issue(acme, app.OperatorKeyIssueRequest_builder{Alg: new(app.KeyAlg_KEY_ALG_HS256), Boards: boards}.Build())
		u.NoError(err)
		return k
	}
	limited, whole := issue(strict), issue()

	l, err := net.Listen("tcp", "127.0.0.1:0")
	u.NoError(err)
	addr := l.Addr().String()
	l.Close()
	_, dsn := pdtest.DB(t)
	c := exec.Command(bin, "serve")
	c.Env = append(os.Environ(), "FLUX_DATABASE_URL="+dsn, "FLUX_LISTEN="+addr, "FLUX_DIRECTORY=remote", "FLUX_DIRECTORY_URL="+d.url,
		"FLUX_DIRECTORY_TOKEN="+directoryToken, "FLUX_DIRECTORY_INTERVAL=200ms", "FLUX_SESSION_SECRETS=test:0123456789abcdef0123456789abcdef")
	var said strings.Builder
	c.Stdout, c.Stderr = &said, &said
	u.NoError(c.Start())
	t.Cleanup(func() {
		_ = c.Process.Kill()
		_ = c.Wait()
		if t.Failed() {
			t.Log(said.String())
		}
	})

	call := func(method, path, token string, in any) (int, map[string]any) {
		body, _ := json.Marshal(in)
		req, err := http.NewRequest(method, "http://"+addr+path, strings.NewReader(string(body)))
		u.NoError(err)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			return 0, nil
		}
		defer res.Body.Close()
		raw, _ := io.ReadAll(res.Body)
		v := map[string]any{}
		_ = json.Unmarshal(raw, &v)
		return res.StatusCode, v
	}
	u.Eventually(func() bool { code, _ := call("GET", "/healthz", "", nil); return code == 200 }, 20*time.Second, 100*time.Millisecond)

	session := func(board string, k *app.OperatorKeyIssueResponse, role string) (int, map[string]any) {
		return call("POST", "/v1/session", "", map[string]any{"board": board, "user_token": userToken(k, "u-"+role, role)})
	}
	// The key signs in to its board and to no other, and one without boards to all.
	code, v := session(loose, limited, "writer")
	u.Equal(401, code, "%v", v)
	code, v = session(loose, whole, "writer")
	u.Equal(200, code, "%v", v)
	free := v["token"].(string)
	listed := func(v map[string]any) any {
		return v["board"].(map[string]any)["presence"].(map[string]any)["list"]
	}
	u.Equal("off", listed(v))
	u.Equal("markdown", v["board"].(map[string]any)["render"].(map[string]any)["format"])
	code, v = session(strict, limited, "writer")
	u.Equal(200, code, "%v", v)
	writer := v["token"].(string)
	u.Equal("required", listed(v))
	u.Equal("plain", v["board"].(map[string]any)["render"].(map[string]any)["format"])
	code, v = session(strict, limited, "moderator")
	u.Equal(200, code, "%v", v)
	moderator := v["token"].(string)

	send := func(board, token, typ, body, target string) (int, map[string]any) {
		in := map[string]any{"id": uuid.New().String(), "type": typ}
		if body != "" {
			in["body"] = body
		}
		if target != "" {
			in["target"] = target
		}
		return call("POST", "/v1/boards/"+board+"/rooms/r/events", token, in)
	}
	message := func(board, token string) (string, map[string]any) {
		code, v := send(board, token, "m.message", "hi", "")
		u.Equal(200, code, "%v", v)
		e := v["event"].(map[string]any)
		return e["id"].(string), e["sender"].(map[string]any)
	}
	m, sender := message(strict, writer)
	u.Equal("u-writer", sender["user"])
	code, v = send(strict, writer, "m.pin", "", m)
	u.Equal(403, code, "%v", v)
	code, v = send(strict, moderator, "m.pin", "", m)
	u.Equal(200, code, "%v", v)
	m, sender = message(loose, free)
	u.NotContains(sender, "user")
	code, v = send(loose, free, "m.pin", "", m)
	u.Equal(200, code, "%v", v)

	// A change gets there too.
	id = uuid.MustParse(strict)
	_, err = u.app.Board().Update(acme, app.BoardUpdateRequest_builder{Ref: app.BoardRef_builder{Id: id[:]}.Build(), Pin: new(app.Pinners_PINNERS_WRITERS)}.Build())
	u.NoError(err)
	m, _ = message(strict, writer)
	u.Eventually(func() bool { code, _ := send(strict, writer, "m.pin", "", m); return code == 200 }, 10*time.Second, 200*time.Millisecond)
}

func userToken(k *app.OperatorKeyIssueResponse, sub, role string) string {
	part := base64.RawURLEncoding.EncodeToString
	t := part(fmt.Appendf(nil, `{"alg":"HS256","kid":%q}`, k.GetKid())) + "." +
		part(fmt.Appendf(nil, `{"sub":%q,"roles":[%q],"exp":%d}`, sub, role, time.Now().Add(time.Minute).Unix()))
	h := hmac.New(sha256.New, []byte(k.GetSecret()))
	h.Write([]byte(t))
	return t + "." + part(h.Sum(nil))
}
