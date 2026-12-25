package cmd_test

import (
	"context"
	"crypto/tls"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lesomnus/xli/cfg/ref"

	"github.com/lesomnus/payday/auth/authoidc/oidctest"
	"github.com/lesomnus/payday/pdid"
	"github.com/lesomnus/payday/pdtest"
	"github.com/lesomnus/payday/spin"

	"github.com/lesomnus/roster/person"
	"github.com/lesomnus/roster/reach"
	"github.com/lesomnus/roster/rstr"
	"github.com/lesomnus/roster/standing"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/cmd"
	"github.com/lesomnus/flux/control/rosterapp"
)

func TestTheDocumentAsksForWhatIsCalled(t *testing.T) {
	doc := string(rosterapp.Document)
	for _, m := range slices.Concat(standing.Methods, reach.Methods, person.Methods, []string{
		rstr.TenantService_Get_FullMethodName,
		"/payday.TokenService/Introspect",
	}) {
		if !strings.Contains(doc, "- "+m+"\n") {
			t.Errorf("flux.yaml: does not allow %s", m)
		}
	}
}

// hosted is flux beside a real roster and an issuer: acme, a customer, at
// acme.flux.test, and beta, whose people run the deployment, at beta.flux.test.
type hosted struct {
	*up
	e      *rosterProc
	is     *oidctest.Issuer
	served *httptest.Server
	roster *cmd.Roster
}

func host(t *testing.T) *hosted {
	if theRoster == nil {
		t.Skip(RosterBin + " names no roster")
	}
	ctx := t.Context()
	e := theRoster
	c, s := build(t)
	h := &hosted{up: &up{X: pdtest.NewX(t), t: t, c: c, s: s, acme: e.acme, beta: e.beta}, e: e, is: oidctest.New(t)}

	h.is.Register(oidctest.Client{
		Id: "flux", Secret: "flux-secret",
		Redirects:  []string{"https://acme.flux.test/oidc/callback", "https://beta.flux.test/oidc/callback"},
		PostLogout: []string{"https://acme.flux.test/", "https://beta.flux.test/"},
	})

	var err error
	h.roster, err = cmd.NewRoster(cmd.RosterConfig{
		Addr: e.addr, Insecure: true, Key: said(h, e.key), Operator: "beta",
		Issuer: h.is.URL, ClientId: "flux", ClientSecret: said(h, "flux-secret"),
		Origin: "https://{name}",
	}, s.Ungated)
	h.NoError(err)
	t.Cleanup(func() { h.roster.Close() })
	s.Roster, s.Auth, s.Policy = h.roster, h.roster.Auth(), h.roster.Policy()

	ctx, stop := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = spin.Run(ctx, slices.Values(h.roster.Spin()), spin.WithLease(spin.Local()))
	}()
	t.Cleanup(func() { stop(); <-done })

	c.Server.Http.AllowWeb = true
	c.Directory = cmd.DirectoryConfig{Addr: "unused", Tokens: []ref.String{said(h, directoryToken)}}
	g, err := s.Grpc(ctx, c)
	h.NoError(err)
	t.Cleanup(g.Stop)
	m, err := s.Http(ctx, c, g)
	h.NoError(err)
	h.served = httptest.NewTLSServer(m)
	t.Cleanup(h.served.Close)

	return h
}

func said(h *hosted, v string) ref.String {
	var r ref.String
	h.NoError(r.UnmarshalText([]byte(v)))
	return r
}

// browser is somebody's: it keeps cookies, and finds every *.flux.test here.
type browser struct {
	h *hosted
	*http.Client
}

func (h *hosted) browser() *browser {
	jar, err := cookiejar.New(nil)
	h.NoError(err)
	at := h.served.Listener.Addr().String()
	d := &net.Dialer{}

	return &browser{h, &http.Client{Jar: jar, Transport: &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if name, _, _ := net.SplitHostPort(addr); name == "acme.flux.test" || name == "beta.flux.test" || name == "nobody.flux.test" {
				addr = at
			}
			return d.DialContext(ctx, network, addr)
		},
	}}}
}

func (b *browser) signIn(who pdid.Id, at string) int {
	b.h.is.SignInAs(who.String())
	res, err := b.Get("https://" + at + "/oidc/login?next=/")
	b.h.NoError(err)
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, res.Body)

	return res.StatusCode
}

func (b *browser) call(at, method, body string, bearer ...string) (int, map[string]any) {
	was := http.DefaultClient
	http.DefaultClient = b.Client
	defer func() { http.DefaultClient = was }()
	header := map[string]string{}
	for _, v := range bearer {
		header["authorization"] = "Bearer " + v
	}

	return post(b.h.up, "https://"+at+"/flux."+method, body, header)
}

const acme, beta = "acme.flux.test", "beta.flux.test"

func TestATenantsAdministratorSignsInAndRunsTheirTenant(t *testing.T) {
	h := host(t)
	b := h.browser()

	code, v := b.call(acme, "StaffService/Me", `{}`)
	h.Equal(401, code, "%v", v)
	h.Equal(200, b.signIn(h.e.admin, acme))

	code, v = b.call(acme, "StaffService/Me", `{}`)
	h.Equal(200, code, "%v", v)
	h.Equal("admin", v["holderAlias"])
	h.Equal("acme", v["tenantAlias"])
	h.NotEqual(true, v["operator"])
	h.Contains(v["methods"], "/flux.*/*")

	code, v = b.call(acme, "BoardService/Add", `{"alias":"blog"}`)
	h.Equal(200, code, "%v", v)
	code, v = b.call(acme, "OperatorKeyService/Issue", `{"alg":"KEY_ALG_HS256"}`)
	h.Equal(200, code, "%v", v)
	h.NotEmpty(v["secret"])

	// Theirs to run, and not the deployment.
	for _, m := range []string{"TenantService/Close", "TenantService/Reopen"} {
		code, _ = b.call(acme, m, `{"ref":{"alias":"acme"}}`)
		h.Equal(403, code, m)
	}
	code, _ = b.call(acme, "TenantSecretService/Rotate", `{"tenant":{"alias":"acme"}}`)
	h.Equal(403, code)
	// The session is acme's wherever it is carried: another name has another cookie.
	code, _ = b.call(beta, "StaffService/Me", `{}`)
	h.Equal(401, code)
}

func TestSomebodyIsNotSignedInAtAnotherTenantsName(t *testing.T) {
	h := host(t)
	b := h.browser()
	h.NotEqual(200, b.signIn(h.e.admin, beta))
	code, _ := b.call(beta, "StaffService/Me", `{}`)
	h.Equal(401, code)
	h.Equal(404, b.signIn(h.e.admin, "nobody.flux.test"))
}

func TestAModeratorReadsBoardsAndChangesNothing(t *testing.T) {
	h := host(t)
	b := h.browser()
	h.Equal(200, b.signIn(h.e.mia, acme))

	code, v := b.call(acme, "BoardService/List", `{}`)
	h.Equal(200, code, "%v", v)
	for m, body := range map[string]string{
		"BoardService/Add":           `{"alias":"mine"}`,
		"BoardService/Update":        `{"ref":{"slug":{"alias":"blog"}},"name":"x"}`,
		"BoardService/Erase":         `{}`,
		"OperatorKeyService/List":    `{}`,
		"OperatorKeyService/Issue":   `{"alg":"KEY_ALG_HS256"}`,
		"TenantSecretService/Rotate": `{}`,
	} {
		code, v := b.call(acme, m, body)
		h.Equal(403, code, "%s: %v", m, v)
	}

	// And to the message server they are a moderator and no more.
	code, v = b.call(acme, "StaffService/Pass", `{}`)
	h.Equal(200, code, "%v", v)
	code, v = h.directory().get("GetStaff", `{"pass":"`+v["pass"].(string)+`"}`)
	h.Equal(200, code, "%v", v)
	h.Equal(h.acme.String(), v["tenant"])
	h.Equal(h.e.mia.String(), v["holder"])
	h.Equal("mia", v["holderAlias"])
	h.Equal(true, v["moderate"])
	h.NotEqual(true, v["administer"])
	h.NotEqual(true, v["operator"])
}

func TestSomebodyWithNoRoleSignsInToNothing(t *testing.T) {
	h := host(t)
	b := h.browser()
	h.Equal(200, b.signIn(h.e.nora, acme))
	code, _ := b.call(acme, "StaffService/Me", `{}`)
	h.Equal(200, code)
	code, _ = b.call(acme, "BoardService/List", `{}`)
	h.Equal(403, code)
	code, _ = b.call(acme, "StaffService/Pass", `{}`)
	h.Equal(403, code)
}

func TestTheOperatorSeesEveryTenant(t *testing.T) {
	h := host(t)
	a, o := h.browser(), h.browser()
	h.Equal(200, a.signIn(h.e.admin, acme))
	code, v := a.call(acme, "BoardService/Add", `{"alias":"blog"}`)
	h.Equal(200, code, "%v", v)

	h.Equal(200, o.signIn(h.e.op, beta))
	_, v = o.call(beta, "StaffService/Me", `{}`)
	h.Equal(true, v["operator"])
	code, v = o.call(beta, "BoardService/List", `{}`)
	h.Equal(200, code, "%v", v)
	h.Len(v["items"], 1)
	code, v = o.call(beta, "TenantService/List", `{}`)
	h.Equal(200, code)
	h.Len(v["items"], 2)
	code, v = o.call(beta, "TenantService/Close", `{"ref":{"alias":"acme"}}`)
	h.Equal(200, code, "%v", v)
	h.NotEmpty(v["dateClosed"])
	code, v = o.call(beta, "TenantSecretService/Rotate", `{"tenant":{"alias":"acme"}}`)
	h.Equal(200, code, "%v", v)

	// The customer's own administrator sees one.
	_, v = a.call(acme, "TenantService/List", `{}`)
	h.Len(v["items"], 1)
}

func TestAStaffKeyIsItsPersonsAtTheirTenantsName(t *testing.T) {
	h := host(t)
	b := h.browser()
	key := h.e.staffKey(t, "admin", "test", app.BoardService_List_FullMethodName, app.StaffService_Pass_FullMethodName)

	code, v := b.call(acme, "BoardService/List", `{}`, key)
	h.Equal(200, code, "%v", v)
	// Held to what it names, whoever its person is -- in a pass too.
	code, _ = b.call(acme, "BoardService/Add", `{"alias":"x"}`, key)
	h.Equal(403, code)
	code, _ = b.call(acme, "StaffService/Pass", `{}`, key)
	h.Equal(403, code)
	// Nobody's anywhere else, and no key to the directory.
	code, _ = b.call(beta, "BoardService/List", `{}`, key)
	h.Equal(401, code)
	code, _ = b.call(acme, "BoardService/List", `{}`, key+"x")
	h.Equal(401, code)
	code, _ = h.directory().ask("Bearer "+key, "GetTenant", `{"id":"`+h.acme.String()+`"}`)
	h.Equal(401, code)
}

func TestSuspendingSomebodyEndsTheirSession(t *testing.T) {
	h := host(t)
	b := h.browser()
	h.Equal(200, b.signIn(h.e.sam, acme))
	_, err := h.e.run("holder", "disable", "@acme/sam")
	h.NoError(err)
	h.Eventually(func() bool {
		code, _ := b.call(acme, "StaffService/Me", `{}`)
		return code == 401
	}, 35*time.Second, 100*time.Millisecond)
	h.NotEqual(200, b.signIn(h.e.sam, acme))
}

func TestSigningOutEndsTheSession(t *testing.T) {
	h := host(t)
	b := h.browser()
	h.Equal(200, b.signIn(h.e.nora, acme))
	req, err := http.NewRequest("POST", "https://"+acme+"/oidc/logout", nil)
	h.NoError(err)
	req.Header.Set("Origin", "https://"+acme)
	res, err := b.Do(req)
	h.NoError(err)
	res.Body.Close()
	code, _ := b.call(acme, "StaffService/Me", `{}`)
	h.Equal(401, code)
}
