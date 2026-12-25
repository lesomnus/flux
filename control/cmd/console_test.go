package cmd_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/lesomnus/payday/auth"
	"github.com/lesomnus/payday/pdtest"
	"github.com/lesomnus/xli/cfg/ref"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/cmd"
)

func pages(t *testing.T, conf func(*cmd.Config)) *httptest.Server {
	x := pdtest.NewX(t)
	c, s := build(t)
	conf(&c)
	s.Auth = auth.PlainInProcess()
	g, err := s.Grpc(t.Context(), c, pdtest.Logging(t))
	x.NoError(err)
	t.Cleanup(g.Stop)
	m, err := s.Http(t.Context(), c, g)
	x.NoError(err)
	v := httptest.NewServer(m)
	t.Cleanup(v.Close)

	return v
}

func get(t *testing.T, url string) (*http.Response, string) {
	x := pdtest.NewX(t)
	res, err := http.Get(url)
	x.NoError(err)
	defer res.Body.Close()
	b, err := io.ReadAll(res.Body)
	x.NoError(err)

	return res, string(b)
}

func TestTheConsoleIsServedFromItsDirectory(t *testing.T) {
	x := pdtest.NewX(t)
	dir := t.TempDir()
	x.NoError(os.WriteFile(filepath.Join(dir, "index.html"), []byte("the console"), 0o644))
	v := pages(t, func(c *cmd.Config) {
		c.Console = cmd.ConsoleConfig{Dir: dir, MessageServer: "https://msg.example.com/flux/", Roster: "https://{tenant}.id.example.com", Files: []string{"https://files.example.com/bucket"}}
	})

	// A path is the console's own router's.
	for _, p := range []string{"/", "/boards/some-id/rooms"} {
		res, body := get(t, v.URL+p)
		x.Equal(200, res.StatusCode)
		x.Equal("the console", body)
		x.Contains(res.Header.Get("Content-Security-Policy"), "connect-src 'self' https://msg.example.com wss://msg.example.com;")
		x.Contains(res.Header.Get("Content-Security-Policy"), "img-src 'self' data: blob: https://msg.example.com https://files.example.com;")
		x.Contains(res.Header.Get("Content-Security-Policy"), "frame-ancestors 'none'")
		x.Equal("nosniff", res.Header.Get("X-Content-Type-Options"))
	}

	// Sites load parts of the tags from here, and nothing else.
	x.NoError(os.WriteFile(filepath.Join(dir, "flux-elements.chat.js"), []byte("export {}"), 0o644))
	res, body := get(t, v.URL+"/flux-elements.chat.js")
	x.Equal("export {}", body)
	x.Equal("*", res.Header.Get("Access-Control-Allow-Origin"))
	res, _ = get(t, v.URL+"/")
	x.Empty(res.Header.Get("Access-Control-Allow-Origin"))

	res, body = get(t, v.URL+"/console.json")
	x.Equal("application/json", res.Header.Get("Content-Type"))
	var info map[string]any
	x.NoError(json.Unmarshal([]byte(body), &info))
	x.Equal("https://msg.example.com/flux", info["messageServer"])
	x.Equal("https://{tenant}.id.example.com", info["roster"])
	x.Equal(false, info["signIn"])
}

func TestAConsoleMayOpenASocketWithoutTLSWhereTheServerHasNone(t *testing.T) {
	x := pdtest.NewX(t)
	v := pages(t, func(c *cmd.Config) { c.Console.MessageServer = "http://localhost:8080" })
	res, _ := get(t, v.URL)
	x.Contains(res.Header.Get("Content-Security-Policy"), "connect-src 'self' http://localhost:8080 ws://localhost:8080;")
}

func TestWithoutAConsoleAPageSaysSo(t *testing.T) {
	x := pdtest.NewX(t)
	v := pages(t, func(*cmd.Config) {})
	res, body := get(t, v.URL)
	x.Equal(200, res.StatusCode)
	x.Contains(body, "console.dir")
}

func TestAConsoleAddressThatIsNoneIsRefused(t *testing.T) {
	x := pdtest.NewX(t)
	for _, conf := range []cmd.ConsoleConfig{
		{MessageServer: "msg.example.com"},
		{MessageServer: "https://msg.example.com; script-src *"},
		{MessageServer: "https://msg.example.com?x=1"},
		{Files: []string{"*"}},
		{Roster: "javascript:alert(1)"},
	} {
		c, s := build(t)
		c.Console = conf
		s.Auth = auth.PlainInProcess()
		g, err := s.Grpc(t.Context(), c)
		x.NoError(err)
		_, err = s.Http(t.Context(), c, g)
		x.Error(err, "%+v", conf)
		g.Stop()
	}
}

func TestWhereNobodyIsAskedEverybodyMay(t *testing.T) {
	u := setup(t)
	me, err := app.NewStaffServiceClient(u.conn).Me(as(t, "@acme/admin"), &app.StaffMeRequest{})
	u.NoError(err)
	u.Equal([]string{"/*.*/*"}, me.GetMethods())
	u.False(me.GetOperator())

	c, s := build(t)
	var token ref.String
	u.NoError(token.UnmarshalText([]byte(directoryToken)))
	c.Directory = cmd.DirectoryConfig{Addr: "unused", Tokens: []ref.String{token}}
	v := &up{X: u.X, t: t, c: c, s: s}
	v.tenant("acme")
	s.Auth = auth.PlainInProcess()
	g, err := s.Grpc(t.Context(), c)
	u.NoError(err)
	p, err := app.NewStaffServiceClient(pdtest.Serve(t, g)).Pass(as(t, "@acme/admin"), &app.StaffPassRequest{})
	u.NoError(err)
	u.NotEmpty(p.GetPass())

	code, staff := v.directory().get("GetStaff", `{"pass":"`+p.GetPass()+`"}`)
	u.Equal(200, code, "%v", staff)
	u.Equal("admin", staff["holderAlias"])
	u.Equal("", staff["holderName"])
}
