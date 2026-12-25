package cmd_test

import (
	"context"
	"testing"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/lesomnus/payday/auth"
	"github.com/lesomnus/payday/config"
	"github.com/lesomnus/payday/pdid"
	"github.com/lesomnus/payday/pdtest"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/cli"
	"github.com/lesomnus/flux/control/cmd"
)

// up is a control plane with two tenants, acme and beta, an `admin` in each,
// where a caller is whoever they say.
type up struct {
	*pdtest.X
	t    *testing.T
	c    cmd.Config
	s    *cmd.Server
	conn *grpc.ClientConn
	app  app.Client

	acme, beta pdid.Id
}

func build(t *testing.T) (cmd.Config, *cmd.Server) {
	x := pdtest.NewX(t)
	c := cmd.Config{Watch: config.WatchConfig{Broker: config.BrokerMemory}}
	c.Db.Driver, c.Db.Dsn = pdtest.DB(t)

	s, err := cmd.Build(t.Context(), c)
	x.NoError(err)
	t.Cleanup(func() { s.Close() })
	x.NoError(cli.Migrate(t.Context(), s))

	return c, s
}

func setup(t *testing.T) *up {
	c, s := build(t)
	u := &up{X: pdtest.NewX(t), t: t, c: c, s: s}
	u.acme, u.beta = u.tenant("acme"), u.tenant("beta")

	s.Auth = auth.PlainInProcess()
	g, err := s.Grpc(t.Context(), c, pdtest.Logging(t))
	u.NoError(err)
	u.conn = pdtest.Serve(t, g)
	u.app = app.NewClient(u.conn)

	return u
}

func (u *up) tenant(alias string) pdid.Id {
	v, err := u.s.Ungated.Tenant().Add(context.Background(), app.TenantAddRequest_builder{Alias: alias}.Build())
	u.NoError(err)
	_, err = u.s.Ungated.Holder().Add(context.Background(), app.HolderAddRequest_builder{
		Tenant: app.TenantRef_builder{Id: v.GetId()}.Build(),
		Alias:  "admin",
	}.Build())
	u.NoError(err)
	id, err := pdid.From(v.GetId())
	u.NoError(err)

	return id
}

func as(t *testing.T, who string) context.Context {
	return auth.PlainProvider(who).Provide(t.Context())
}

func (u *up) code(want codes.Code, err error) {
	u.t.Helper()
	u.Equal(want.String(), status.Code(err).String(), "%v", err)
}

func tref(id pdid.Id) *app.TenantRef { return app.TenantRef_builder{Id: id.Bytes()}.Build() }

func str(b []byte) string {
	id, err := pdid.From(b)
	if err != nil {
		panic(err)
	}

	return id.String()
}
