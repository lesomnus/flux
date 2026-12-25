package cmd

import (
	"context"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/lesomnus/payday/frame"
	"github.com/lesomnus/payday/gate"
	"github.com/lesomnus/payday/pdid"
	"github.com/lesomnus/payday/pdpb"

	app "github.com/lesomnus/flux/control"
)

// People is what the policy asks about who is calling.
type People interface {
	// Covers reports whether a role of somebody's names the method.
	Covers(ctx context.Context, tenant, holder pdid.Id, method string) (bool, error)
	// Methods is every method and pattern their roles name.
	Methods(ctx context.Context, tenant, holder pdid.Id) ([]string, error)
	// Operates reports whether the tenant is the one that runs the deployment.
	Operates(ctx context.Context, tenant pdid.Id) (bool, error)
}

// Policy is what somebody may do: what their roles at roster say, in their own
// tenant -- or, for the people of the operator's tenant who hold
// [PermissionEveryTenant], in every one.
type Policy struct {
	People People
}

var _ gate.Policy = (*Policy)(nil)

// anybody is what whoever is signed in may call: who they are, and the resource
// stream, each row of which is put to this policy as a `Get` of its type.
var anybody = map[string]bool{
	app.StaffService_Me_FullMethodName:        true,
	pdpb.ResourceService_Watch_FullMethodName: true,
	app.StaffService_Pass_FullMethodName:      true,
}

// operators is what only the operator may call, whatever a role says: a
// customer's administrator holds `/flux.*/*` in their own tenant.
var operators = map[string]bool{
	app.TenantService_Add_FullMethodName:          true,
	app.TenantService_Patch_FullMethodName:        true,
	app.TenantService_Erase_FullMethodName:        true,
	app.TenantService_Close_FullMethodName:        true,
	app.TenantService_Reopen_FullMethodName:       true,
	app.TenantSecretService_Rotate_FullMethodName: true,

	app.PlanService_Add_FullMethodName:          true,
	app.PlanService_Get_FullMethodName:          true,
	app.PlanService_List_FullMethodName:         true,
	app.PlanService_Patch_FullMethodName:        true,
	app.PlanService_Erase_FullMethodName:        true,
	app.TenantPlanService_Get_FullMethodName:    true,
	app.TenantPlanService_Assign_FullMethodName: true,
	app.UsageService_List_FullMethodName:        true,
	app.UsageService_Export_FullMethodName:      true,

	// The people here are roster's, written down as they come. One that a customer
	// wrote first, under an identifier of somebody of another tenant, would be who
	// that somebody signs in as.
	app.HolderService_Add_FullMethodName:   true,
	app.HolderService_Patch_FullMethodName: true,
	app.HolderService_Erase_FullMethodName: true,
}

func (p *Policy) May(ctx context.Context, c gate.Call) error {
	if anybody[c.Action] {
		return nil
	}
	if operators[c.Action] {
		ok, err := p.operator(ctx, c)
		if err != nil {
			return err
		}
		if !ok {
			return status.Error(codes.PermissionDenied, "for whoever runs this deployment")
		}
	}

	ok, err := p.People.Covers(ctx, c.Tenant, c.Actor, c.Action)
	if err != nil {
		return err
	}
	if !ok {
		return status.Error(codes.PermissionDenied, "no role of yours says you may call that")
	}

	return nil
}

func (p *Policy) Where(ctx context.Context, c gate.Call) (frame.Tenants, error) {
	ok, err := p.operator(ctx, c)
	if err != nil {
		return frame.Nothing, err
	}
	if ok {
		return frame.Everything, nil
	}

	return frame.Only(c.Tenant), nil
}

// operator reports whether the caller runs the deployment.
func (p *Policy) operator(ctx context.Context, c gate.Call) (bool, error) {
	if p == nil {
		return false, nil
	}
	ok, err := p.People.Operates(ctx, c.Tenant)
	if err != nil || !ok {
		return false, err
	}

	return p.holds(ctx, c, PermissionEveryTenant)
}

// holds reports whether the caller has a permission no method stands for. The
// gate holds a method that is called to the credential's grant; nothing is
// called here, so this does.
func (p *Policy) holds(ctx context.Context, c gate.Call, permission string) (bool, error) {
	if p == nil {
		return false, nil
	}
	if f, ok := frame.From(ctx); ok && !f.Grant.Allows(permission) {
		return false, nil
	}

	return p.People.Covers(ctx, c.Tenant, c.Actor, permission)
}

func (p *Policy) methods(ctx context.Context, c gate.Call) ([]string, error) {
	if p == nil {
		return nil, nil
	}

	return p.People.Methods(ctx, c.Tenant, c.Actor)
}
