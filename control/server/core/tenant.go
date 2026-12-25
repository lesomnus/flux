package core

import (
	"context"

	"google.golang.org/protobuf/types/known/timestamppb"

	app "github.com/lesomnus/flux/control"
)

type coreTenant struct {
	Core
	app.TenantServiceServer
}

func (s Core) Tenant() app.TenantServiceServer { return coreTenant{s, s.Next().Tenant()} }

// Add makes the tenant, the secret its anonymous participants are derived with, and the
// plan that a new one has, if there is one; or none of them.
func (s coreTenant) Add(ctx context.Context, req *app.TenantAddRequest) (*app.Tenant, error) {
	var v *app.Tenant
	err := s.atomically(ctx, func(next app.Server) error {
		var err error
		if v, err = next.Tenant().Add(ctx, req); err != nil {
			return err
		}
		_, err = next.TenantSecret().Add(ctx, app.TenantSecretAddRequest_builder{
			Tenant:    app.TenantRef_builder{Id: v.GetId()}.Build(),
			Anonymous: random(32),
		}.Build())
		if err != nil {
			return err
		}
		first, err := initial(ctx, next)
		if err != nil || first == nil {
			return err
		}
		_, err = next.TenantPlan().Add(ctx, app.TenantPlanAddRequest_builder{
			Tenant: app.TenantRef_builder{Id: v.GetId()}.Build(), Plan: app.PlanById(first.GetId()),
			Overrides: &app.Quotas{}, Standing: app.Standing_STANDING_OK,
		}.Build())

		return err
	})
	if err != nil {
		return nil, err
	}

	return v, nil
}

func (s coreTenant) Close(ctx context.Context, req *app.TenantCloseRequest) (*app.Tenant, error) {
	return s.TenantServiceServer.Patch(ctx, app.TenantPatchRequest_builder{
		Ref:              req.GetRef(),
		DateClosed:       timestamppb.Now(),
		DateUpdatedForce: new(true),
	}.Build())
}

func (s coreTenant) Reopen(ctx context.Context, req *app.TenantReopenRequest) (*app.Tenant, error) {
	return s.TenantServiceServer.Patch(ctx, app.TenantPatchRequest_builder{
		Ref:              req.GetRef(),
		DateClosedNull:   new(true),
		DateUpdatedForce: new(true),
	}.Build())
}

type coreTenantSecret struct {
	Core
	app.TenantSecretServiceServer
}

func (s Core) TenantSecret() app.TenantSecretServiceServer {
	return coreTenantSecret{s, s.Next().TenantSecret()}
}

func (s coreTenantSecret) Rotate(ctx context.Context, req *app.TenantSecretRotateRequest) (*app.TenantSecretRotateResponse, error) {
	if req.GetTenant() == nil {
		return nil, invalid("tenant: say which")
	}
	tenant, err := s.tenant(ctx, req.GetTenant())
	if err != nil {
		return nil, err
	}
	_, err = s.TenantSecretServiceServer.Patch(ctx, app.TenantSecretPatchRequest_builder{
		Ref: app.TenantSecretRef_builder{
			Of: app.TenantSecretRefByOf_builder{Tenant: tenant}.Build(),
		}.Build(),
		Anonymous:        random(32),
		DateRotated:      timestamppb.Now(),
		DateUpdatedForce: new(true),
	}.Build())
	if err != nil {
		return nil, err
	}

	return &app.TenantSecretRotateResponse{}, nil
}
