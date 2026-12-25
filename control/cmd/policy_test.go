package cmd_test

import (
	"context"
	"testing"

	"google.golang.org/grpc/codes"

	"github.com/lesomnus/payday/auth"
	"github.com/lesomnus/payday/pdid"
	"github.com/lesomnus/payday/pdtest"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/cmd"
)

// customers has every role that a customer can have, and nobody who runs flux.
type customers struct{}

func (customers) Covers(context.Context, pdid.Id, pdid.Id, string) (bool, error) { return true, nil }
func (customers) Methods(context.Context, pdid.Id, pdid.Id) ([]string, error)    { return nil, nil }
func (customers) Operates(context.Context, pdid.Id) (bool, error)                { return false, nil }

func TestPeopleAreRostersToWrite(t *testing.T) {
	c, s := build(t)
	u := &up{X: pdtest.NewX(t), t: t, c: c, s: s}
	u.acme, u.beta = u.tenant("acme"), u.tenant("beta")
	s.Auth, s.Policy = auth.PlainInProcess(), &cmd.Policy{People: customers{}}
	g, err := s.Grpc(t.Context(), c, pdtest.Logging(t))
	u.NoError(err)
	u.app = app.NewClient(pdtest.Serve(t, g))
	ctx := as(t, "@acme/admin")

	me, err := u.app.Holder().Get(ctx, app.HolderGetBySlug("admin", tref(u.acme)))
	u.NoError(err)

	// Somebody of beta who has not been here yet. A row of theirs in acme would be
	// found when they sign in, and make them one of acme.
	mine, err := pdid.From(me.GetId())
	u.NoError(err)
	id := pdid.New(mine.Domain())
	_, err = u.app.Holder().Add(ctx, app.HolderAddRequest_builder{Id: id.Bytes(), Tenant: tref(u.acme), Alias: "bob"}.Build())
	u.code(codes.PermissionDenied, err)
}

func TestPlainIsForThisMachine(t *testing.T) {
	x := pdtest.NewX(t)
	for addr, ok := range map[string]bool{
		"127.0.0.1:1": true, "127.9.9.9:1": true, "[::1]:1": true, "localhost:1": true, "[::ffff:127.0.0.1]:1": true,
		":1": false, "0.0.0.0:1": false, "[::]:1": false, "10.0.0.1:1": false, "flux.example:1": false, "localhost.example:1": false, "": false,
	} {
		c := cmd.Config{}
		c.Server.Addr = "127.0.0.1:1"
		c.Server.Http.Addr = addr
		x.Equal(ok || addr == "", c.PlainStaysHere() == nil, "http %q", addr)
		if addr != "" { // which is payday's default
			c.Server.Addr, c.Server.Http.Addr = addr, ""
			x.Equal(ok, c.PlainStaysHere() == nil, "grpc %q", addr)
		}
	}
}

// The answer is not told apart from that for a board that is not there.
func TestErasingWhatIsAnothersDoesNothing(t *testing.T) {
	u := setup(t)
	acme, beta := as(t, "@acme/admin"), as(t, "@beta/admin")
	b, err := u.app.Board().Add(acme, app.BoardAddRequest_builder{Alias: "blog"}.Build())
	u.NoError(err)
	k, err := u.app.OperatorKey().Issue(acme, app.OperatorKeyIssueRequest_builder{Alg: new(app.KeyAlg_KEY_ALG_HS256)}.Build())
	u.NoError(err)
	board, key := app.BoardRef_builder{Id: b.GetId()}.Build(), app.OperatorKeyRef_builder{Id: k.GetKey().GetId()}.Build()
	_, _ = u.app.Board().Erase(beta, board)
	_, _ = u.app.OperatorKey().Erase(beta, key)

	got, err := u.app.Board().Get(acme, app.BoardGetRequest_builder{Ref: board}.Build())
	u.NoError(err)
	u.Nil(got.GetDateErased())
	d := u.directory()
	code, _ := d.get("GetBoard", `{"id":"`+str(b.GetId())+`"}`)
	u.Equal(200, code)
	code, _ = d.get("GetKey", `{"kid":"`+str(k.GetKey().GetId())+`"}`)
	u.Equal(200, code)
}
