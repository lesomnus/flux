// Package core is what flux means by its rows, above the generated servers and
// below the gate: the checks on a board, the making of a key, the secret a
// tenant is born with.
package core

import (
	"context"

	"github.com/protobuf-orm/ent/dialect"
	"github.com/protobuf-orm/protoc-gen-orm-ent/runtime/enttx"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/lesomnus/payday/frame"
	"github.com/lesomnus/payday/pdid"
	"github.com/lesomnus/payday/tx"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/billing"
)

// Build is the layer. It goes on both stacks: a tenant the deployment makes for
// itself gets its secret as well. The mirror says what a board may turn on, and is nil
// where nobody bills.
func Build(drv dialect.Driver, mirror *billing.Mirror) app.Builder {
	return app.BuilderFunc(func(next app.Server) (app.Server, error) {
		return Core{app.NewOverlay(next), drv, mirror}, nil
	})
}

type Core struct {
	app.Overlay
	drv    dialect.Driver
	mirror *billing.Mirror
}

// WithDriver puts the layer, and what is under it, in somebody's transaction.
func (s Core) WithDriver(drv dialect.Driver) (app.Server, error) {
	next, err := enttx.Rebind(s.Next(), drv)
	if err != nil {
		return nil, err
	}

	return Core{app.NewOverlay(next), drv, s.mirror}, nil
}

func (s Core) atomically(ctx context.Context, f func(next app.Server) error) error {
	return tx.Do(ctx, s.drv, s.Next(), func(next app.Server, _ dialect.Driver) error { return f(next) })
}

// tenant is the tenant a write is for: the one asked for, read through the wall
// so that somebody else's is not there, or else the caller's own.
func (s Core) tenant(ctx context.Context, ref *app.TenantRef) (*app.TenantRef, error) {
	if ref != nil {
		v, err := s.Next().Tenant().Get(ctx, app.TenantGetRequest_builder{Ref: ref}.Build())
		if err != nil {
			return nil, err
		}

		return app.TenantRef_builder{Id: v.GetId()}.Build(), nil
	}

	f, ok := frame.From(ctx)
	if !ok || f.Tenant == pdid.Nil {
		return nil, status.Error(codes.InvalidArgument, "tenant: say which")
	}

	return app.TenantRef_builder{Id: f.Tenant.Bytes()}.Build(), nil
}

func invalid(format string, args ...any) error {
	return status.Errorf(codes.InvalidArgument, format, args...)
}
