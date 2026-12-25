package cmd_test

import (
	"testing"

	"google.golang.org/protobuf/types/known/timestamppb"

	app "github.com/lesomnus/flux/control"
)

// What the console's page of changes stands on.
func TestATenantReadsWhoChangedItsBoardsAndKeys(t *testing.T) {
	u := setup(t)
	acme, beta := as(t, "@acme/admin"), as(t, "@beta/admin")
	b, err := u.app.Board().Add(acme, app.BoardAddRequest_builder{Alias: "blog"}.Build())
	u.NoError(err)
	_, err = u.app.Board().Update(acme, app.BoardUpdateRequest_builder{
		Ref: app.BoardRef_builder{Id: b.GetId()}.Build(), PublicRead: new(true), UserIds: new(true), Pin: new(app.Pinners_PINNERS_MODERATORS), Limits: app.Limits_builder{Room: "off"}.Build(),
	}.Build())
	u.NoError(err)
	k, err := u.app.OperatorKey().Issue(acme, app.OperatorKeyIssueRequest_builder{Alg: new(app.KeyAlg_KEY_ALG_HS256)}.Build())
	u.NoError(err)

	ask := app.AuditListRequest_builder{Filters: []*app.AuditFilter{
		app.AuditFilter_builder{TenantId: u.acme.Bytes(), Domain: new(uint32(7))}.Build(),
		app.AuditFilter_builder{TenantId: u.acme.Bytes(), Domain: new(uint32(8))}.Build(),
	}}.Build()
	v, err := u.app.Audit().List(acme, ask)
	u.NoError(err)
	vs := v.GetItems()
	u.Len(vs, 3)

	// The newest first, each by the call that was made and who made it.
	u.Equal(app.OperatorKeyService_Issue_FullMethodName, vs[0].GetAction())
	u.Equal(k.GetKey().GetId(), vs[0].GetObjectId())
	u.Equal(app.BoardService_Update_FullMethodName, vs[1].GetAction())
	u.Equal(b.GetId(), vs[1].GetObjectId())
	u.Equal(app.BoardService_Add_FullMethodName, vs[2].GetAction())
	who, err := u.app.Holder().Get(acme, app.HolderGetRequest_builder{Ref: app.HolderRef_builder{Id: vs[1].GetActorId()}.Build()}.Build())
	u.NoError(err)
	u.Equal("admin", who.GetAlias())
	// By their numbers: public_read, limits, pin and user_ids, and the stamp.
	u.Subset(vs[1].GetFields(), []uint32{10, 19, 26, 27})
	u.NotContains(vs[1].GetFields(), uint32(5))
	u.WithinDuration(timestamppb.Now().AsTime(), vs[1].GetDateCreated().AsTime(), 60e9)
	// A secret is not in it, though that there is one is.
	u.NotContains(string(vs[0].GetPatch()), k.GetSecret())
	u.NotContains(string(vs[0].GetValue()), k.GetSecret())

	v, err = u.app.Audit().List(beta, ask)
	u.NoError(err)
	u.Empty(v.GetItems())
}
