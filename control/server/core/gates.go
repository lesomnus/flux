package core

import (
	"context"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/lesomnus/payday/pdid"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/billing"
)

func (s Core) gates(ctx context.Context, tenant []byte) (billing.Gates, error) {
	id, err := pdid.From(tenant)
	if err != nil {
		return billing.Gates{}, status.Error(codes.Internal, "a tenant with no id")
	}
	g, err := s.mirror.Gates(ctx, id.Uuid())
	if err != nil {
		return g, status.Error(codes.Unavailable, "what the tenant may do cannot be read: try again")
	}

	return g, nil
}

func refuse(format string, args ...any) error {
	return status.Errorf(codes.FailedPrecondition, format, args...)
}

// allowed refuses to turn on what the tenant was not given. `was` is the board as it
// is, or nil: what is on already may stay in the row, and it is the directory that has
// it off.
func allowed(g billing.Gates, was *app.Board, f *app.Features, m *app.Moderation) error {
	holds := func(m *app.Moderation) bool { return m.GetMode() > app.ModerationMode_MODERATION_MODE_NONE }
	for _, v := range []struct {
		on, has bool
		what    string
	}{
		{f.GetFiles() && !was.GetFeatures().GetFiles(), g.Files, "files (features.files)"},
		{f.GetSearch() && !was.GetFeatures().GetSearch(), g.Search, "search (features.search)"},
		{holds(m) && !holds(was.GetModeration()), g.Holds, "messages that wait for approval (moderation.mode)"},
	} {
		switch {
		case v.on && !v.has:
			return refuse("the plan of this tenant does not include %s", v.what)
		case v.on && g.Restricted:
			return refuse("the bill of this tenant is not paid, and until it is nothing is turned on: %s", v.what)
		}
	}

	return nil
}

func (s Core) mayAdd(ctx context.Context, req *app.BoardAddRequest) error {
	if s.mirror == nil {
		return nil
	}
	v, err := s.Next().Tenant().Get(ctx, app.TenantGetRequest_builder{Ref: req.GetTenant()}.Build())
	if err != nil {
		return err
	}
	g, err := s.gates(ctx, v.GetId())
	if err != nil {
		return err
	}
	if g.Restricted || g.Readonly {
		return refuse("the bill of this tenant is not paid, and until it is no board is added")
	}

	return allowed(g, nil, req.GetFeatures(), req.GetModeration())
}

func (s Core) mayUpdate(ctx context.Context, req *app.BoardUpdateRequest) error {
	if s.mirror == nil || (req.GetFeatures() == nil && req.GetModeration() == nil) {
		return nil
	}
	was, err := s.Next().Board().Get(ctx, req.GetRef().Pick().WithSelect(func(s *app.BoardSelect) {
		s.SetAll(true)
		s.SetTenant(app.TenantSelect_builder{Alias: new(true)}.Build())
	}))
	if err != nil {
		return err
	}
	g, err := s.gates(ctx, was.GetTenant().GetId())
	if err != nil {
		return err
	}

	return allowed(g, was, req.GetFeatures(), req.GetModeration())
}
