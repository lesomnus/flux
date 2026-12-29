package cmd_test

import (
	"testing"

	"github.com/lesomnus/payday/pdid"
	"github.com/lesomnus/payday/pdtest"

	"github.com/lesomnus/roster/cli"
	"github.com/lesomnus/roster/embedded"
	"github.com/lesomnus/roster/rostertest"
	"github.com/lesomnus/roster/rstr"

	"github.com/lesomnus/flux/control/rosterapp"
)

// rosterUp is a roster of the test's own, with flux installed from its document
// as an operator does it: in acme, a customer, and in beta, whose people run flux.
type rosterUp struct {
	*rostertest.External

	// key is flux's deployment key, allowed what docs/control.md says.
	key string
	// people of acme's: the administrator, a moderator, two with no role; and
	// beta's administrator.
	admin, mia, nora, sam, op pdid.Id
}

func rosterFor(t *testing.T) *rosterUp {
	t.Helper()
	x := pdtest.NewX(t)
	ctx := t.Context()

	doc, err := embedded.ParseDocument("flux.yaml", rosterapp.Document)
	x.NoError(err)
	// Which installs flux in acme and nowhere else, and whose own key is
	// allowed nothing.
	r := &rosterUp{External: rostertest.NewExternal(t, rostertest.Document(doc))}

	box := r.Config
	box.Client.As = "admin"
	s, err := cli.Controlled(ctx, &box)
	x.NoError(err)
	_, err = cli.InstallApp(ctx, s, cli.AppInstall{Tenant: "beta", Document: doc, Administer: []string{"admin"}})
	x.NoError(err)
	x.NoError(s.Close())
	r.key, _, err = cli.ControlKey(ctx, &box, "flux", "test", []string{
		rstr.NominationService_List_FullMethodName,
		rstr.FrontService_WhoseHost_FullMethodName,
		rstr.SyncService_Watch_FullMethodName,
	}, nil)
	x.NoError(err)

	for name, tenant := range map[string]pdid.Id{acme: r.Acme, beta: r.Beta} {
		_, err = r.Server.Ungated.Host().Add(ctx, rstr.HostAddRequest_builder{
			Tenant: rstr.TenantRef_builder{Id: tenant.Bytes()}.Build(), Name: name,
		}.Build())
		x.NoError(err)
	}

	r.admin, r.op = r.holder(t, r.Acme, "admin"), r.holder(t, r.Beta, "admin")
	r.mia, r.nora, r.sam = r.Person(t, r.Acme, "mia"), r.Person(t, r.Acme, "nora"), r.Person(t, r.Acme, "sam")
	moderator := "flux-moderator"
	r.Bind(t, rstr.RoleRef_builder{Slug: rstr.RoleRefBySlug_builder{
		Alias: &moderator, Tenant: rstr.TenantRef_builder{Id: r.Acme.Bytes()}.Build(),
	}.Build()}.Build(), r.mia, nil)

	return r
}

// holder is somebody of a tenant, by alias.
func (r *rosterUp) holder(t *testing.T, tenant pdid.Id, alias string) pdid.Id {
	t.Helper()
	x := pdtest.NewX(t)
	v, err := r.Server.Ungated.Holder().Get(t.Context(), rstr.HolderGetRequest_builder{
		Ref: rstr.HolderRef_builder{Slug: rstr.HolderRefBySlug_builder{
			Alias: &alias, Tenant: rstr.TenantRef_builder{Id: tenant.Bytes()}.Build(),
		}.Build()}.Build(),
	}.Build())
	x.NoError(err)
	id, err := pdid.From(v.GetId())
	x.NoError(err)

	return id
}
