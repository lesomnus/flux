package cmd

import (
	"context"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/lesomnus/payday/frame"
	"github.com/lesomnus/payday/gate"

	app "github.com/lesomnus/flux/control"
)

// Methods that no server serves: permissions a role gives by name.
const (
	// PermissionEveryTenant is, in the operator's tenant, running the deployment.
	// In any other it says nothing.
	PermissionEveryTenant = "/flux.Permission/EveryTenant"
	// PermissionModerate and PermissionAdminister are asked for the message
	// server, whose administration is not served here.
	PermissionModerate   = "/flux.Permission/Moderate"
	PermissionAdminister = "/flux.Permission/Administer"
)

// staff answers StaffService.
type staff struct {
	app.UnimplementedStaffServiceServer
	policy *Policy
	// open is a deployment that asks nobody what a caller may do (`auth_plain`), so
	// that whoever calls may do anything in their tenant.
	open bool
	// pass is nil where there is no directory to read one back.
	pass *passes
}

func (s staff) caller(ctx context.Context) (*frame.Frame, gate.Call, error) {
	f, ok := frame.From(ctx)
	if !ok {
		return nil, gate.Call{}, status.Error(codes.Unauthenticated, "who is asking?")
	}

	return f, gate.Call{Actor: f.Actor, Tenant: f.Tenant}, nil
}

func (s staff) Me(ctx context.Context, _ *app.StaffMeRequest) (*app.StaffMeResponse, error) {
	f, c, err := s.caller(ctx)
	if err != nil {
		return nil, err
	}

	o := app.StaffMeResponse_builder{Holder: f.Actor.Bytes(), Tenant: f.Tenant.Bytes()}
	if v, ok := f.Row.(*app.Holder); ok {
		o.HolderAlias, o.HolderName = v.GetAlias(), v.GetName()
		o.TenantAlias, o.TenantName = v.GetTenant().GetAlias(), v.GetTenant().GetName()
	}
	if o.Operator, err = s.policy.operator(ctx, c); err != nil {
		return nil, err
	}
	if o.Methods, err = s.policy.methods(ctx, c); err != nil {
		return nil, err
	}

	if s.open {
		o.Methods = []string{"/*.*/*"}
	}

	return o.Build(), nil
}

func (s staff) Pass(ctx context.Context, _ *app.StaffPassRequest) (*app.StaffPassResponse, error) {
	if s.pass == nil {
		return nil, status.Error(codes.Unimplemented, "this deployment serves no directory, which is what reads a pass")
	}
	f, c, err := s.caller(ctx)
	if err != nil {
		return nil, err
	}

	at := time.Now().Add(passLife)
	v := pass{Holder: f.Actor.String(), Tenant: f.Tenant.String(), Expires: at.Unix()}
	if h, ok := f.Row.(*app.Holder); ok {
		v.Alias, v.Name = h.GetAlias(), h.GetName()
	}
	if v.Operator, err = s.policy.operator(ctx, c); err != nil {
		return nil, err
	}
	if v.Moderate, err = s.policy.holds(ctx, c, PermissionModerate); err != nil {
		return nil, err
	}
	if v.Administer, err = s.policy.holds(ctx, c, PermissionAdminister); err != nil {
		return nil, err
	}
	if s.open {
		v.Moderate, v.Administer = true, true
	}
	if !v.Moderate && !v.Administer {
		return nil, status.Error(codes.PermissionDenied, "nothing on the message server is yours to do")
	}

	return app.StaffPassResponse_builder{Pass: s.pass.sign(v), DateExpired: timestamppb.New(at)}.Build(), nil
}
