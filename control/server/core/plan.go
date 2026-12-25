package core

import (
	"context"
	"math"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"uuid"

	app "github.com/lesomnus/flux/control"
	appent "github.com/lesomnus/flux/control/internal/ent"
	entboard "github.com/lesomnus/flux/control/internal/ent/board"
	entplan "github.com/lesomnus/flux/control/internal/ent/plan"
	enttenantplan "github.com/lesomnus/flux/control/internal/ent/tenantplan"
	"github.com/lesomnus/flux/control/plan"
)

const (
	minGrace = 100
	maxGrace = 10_000
	// maxQuota is what a page of JavaScript counts exactly.
	maxQuota = 1<<53 - 1
)

type corePlan struct {
	Core
	app.PlanServiceServer
}

func (s Core) Plan() app.PlanServiceServer { return corePlan{s, s.Next().Plan()} }

func (s corePlan) Add(ctx context.Context, req *app.PlanAddRequest) (*app.Plan, error) {
	if req.GetQuotas() == nil {
		req.SetQuotas(&app.Quotas{})
	}
	if req.GetFeatures() == nil {
		req.SetFeatures(&app.PlanFeatures{})
	}
	if req.GetRetentionDefault() == nil {
		req.SetRetentionDefault(&app.Retention{})
	}
	if req.GetRetentionMax() == nil {
		req.SetRetentionMax(&app.Retention{})
	}
	if req.GetGracePercent() == 0 {
		req.SetGracePercent(plan.DefaultGrace)
	}
	if err := alias(req.GetAlias()); err != nil {
		return nil, err
	}
	if err := labels(req.GetName(), req.GetDesc()); err != nil {
		return nil, err
	}
	if err := planNumbers(req.GetQuotas(), req.GetGracePercent(), req.GetRetentionDefault(), req.GetRetentionMax()); err != nil {
		return nil, err
	}

	var v *app.Plan
	err := s.atomically(ctx, func(next app.Server) error {
		var err error
		if req.GetInitial() {
			if err := noInitial(ctx, next); err != nil {
				return err
			}
		}
		v, err = next.Plan().Add(ctx, req)

		return err
	})
	if err != nil {
		return nil, err
	}

	return v, nil
}

func (s corePlan) Patch(ctx context.Context, req *app.PlanPatchRequest) (*app.Plan, error) {
	if req.HasAlias() {
		if err := alias(req.GetAlias()); err != nil {
			return nil, err
		}
	}
	if err := labels(req.GetName(), req.GetDesc()); err != nil {
		return nil, err
	}

	var v *app.Plan
	err := s.atomically(ctx, func(next app.Server) error {
		was, err := next.Plan().Get(ctx, req.GetRef().Pick().WithSelect(func(s *app.PlanSelect) { s.SetAll(true) }))
		if err != nil {
			return err
		}
		grace, least, most := was.GetGracePercent(), was.GetRetentionDefault(), was.GetRetentionMax()
		if req.HasGracePercent() {
			if req.GetGracePercent() == 0 {
				req.SetGracePercent(plan.DefaultGrace)
			}
			grace = req.GetGracePercent()
		}
		if v := req.GetRetentionDefault(); v != nil {
			least = v
		}
		if v := req.GetRetentionMax(); v != nil {
			most = v
		}
		if err := planNumbers(req.GetQuotas(), grace, least, most); err != nil {
			return err
		}
		if req.GetInitial() && !was.GetInitial() {
			if err := noInitial(ctx, next); err != nil {
				return err
			}
		}
		v, err = next.Plan().Patch(ctx, req)

		return err
	})
	if err != nil {
		return nil, err
	}

	return v, nil
}

// Erase refuses while a tenant has the plan: without one it would have everything.
func (s corePlan) Erase(ctx context.Context, req *app.PlanRef) (*app.PlanEraseResponse, error) {
	v, err := s.PlanServiceServer.Get(ctx, req.Pick())
	if err != nil {
		return nil, err
	}
	id, err := uuidOf(v.GetId())
	if err != nil {
		return nil, err
	}
	n, err := s.rows().TenantPlan.Query().Where(enttenantplan.HasPlanWith(entplan.IdEQ(id))).Count(ctx)
	if err != nil {
		return nil, unread(err)
	}
	if n > 0 {
		return nil, status.Errorf(codes.FailedPrecondition, "tenants have this plan, %d of them: give them another first", n)
	}

	return s.PlanServiceServer.Erase(ctx, req)
}

// rows reads what no server lists.
func (s Core) rows() *appent.Client { return appent.NewClient(appent.Driver(s.drv)) }

// unread keeps the words of the database out of what a caller is told.
func unread(error) error {
	return status.Error(codes.Unavailable, "the database did not answer")
}

func uuidOf(b []byte) (uuid.UUID, error) {
	var id uuid.UUID
	if len(b) != len(id) {
		return id, invalid("not an id")
	}
	copy(id[:], b)

	return id, nil
}

func planNumbers(q *app.Quotas, grace uint32, least, most *app.Retention) error {
	if err := quotas("quotas", q); err != nil {
		return err
	}
	if grace < minGrace || grace > maxGrace {
		return invalid("grace_percent: %d to %d", minGrace, maxGrace)
	}
	for name, r := range map[string]*app.Retention{"retention_default": least, "retention_max": most} {
		if r.GetMaxBytes() < 0 {
			return invalid("%s.max_bytes: negative", name)
		}
	}
	if field := beyond(least, nil, most); field != "" {
		return invalid("retention_default.%s: more than retention_max has", field)
	}

	return nil
}

func quotas(name string, q *app.Quotas) error {
	for field, v := range map[string]int64{
		"month_events": q.GetMonthEvents(), "stored_bytes": q.GetStoredBytes(), "file_bytes": q.GetFileBytes(), "boards": q.GetBoards(),
	} {
		if v < 0 || v > maxQuota {
			return invalid("%s.%s: 0, which is no quota, to %d", name, field, int64(maxQuota))
		}
	}

	return nil
}

// beyond names what of a retention is more than the most there may be, unless it was
// so before. No bound is not more: it is as much as there may be.
func beyond(r, was, most *app.Retention) string {
	over := func(v, was, most int64) bool { return most != 0 && v > most && v != was }
	switch {
	case over(int64(r.GetMaxAgeSeconds()), int64(was.GetMaxAgeSeconds()), int64(most.GetMaxAgeSeconds())):
		return "max_age_seconds"
	case over(int64(r.GetMaxEvents()), int64(was.GetMaxEvents()), int64(most.GetMaxEvents())):
		return "max_events"
	case over(r.GetMaxBytes(), was.GetMaxBytes(), most.GetMaxBytes()):
		return "max_bytes"
	}

	return ""
}

// noInitial takes being the first plan of a tenant from whichever has it.
func noInitial(ctx context.Context, next app.Server) error {
	p, err := initial(ctx, next)
	if err != nil || p == nil {
		return err
	}
	_, err = next.Plan().Patch(ctx, app.PlanPatchRequest_builder{
		Ref: app.PlanById(p.GetId()), Initial: new(false), DateUpdatedForce: new(true),
	}.Build())

	return err
}

// initial is the plan that a new tenant has, or nil.
func initial(ctx context.Context, next app.Server) (*app.Plan, error) {
	after := ""
	for {
		vs, err := next.Plan().List(ctx, app.PlanListRequest_builder{Size: 100, After: after}.Build())
		if err != nil {
			return nil, err
		}
		for _, v := range vs.GetItems() {
			if v.GetInitial() {
				return v, nil
			}
		}
		if after = vs.GetNext(); after == "" {
			return nil, nil
		}
	}
}

type coreTenantPlan struct {
	Core
	app.TenantPlanServiceServer
}

func (s Core) TenantPlan() app.TenantPlanServiceServer {
	return coreTenantPlan{s, s.Next().TenantPlan()}
}

func (s coreTenantPlan) Assign(ctx context.Context, req *app.TenantPlanAssignRequest) (*app.TenantPlan, error) {
	if req.GetTenant() == nil {
		return nil, invalid("tenant: say which")
	}
	if err := quotas("overrides", req.GetOverrides()); err != nil {
		return nil, err
	}
	tenant, err := s.tenant(ctx, req.GetTenant())
	if err != nil {
		return nil, err
	}
	var of *app.PlanRef
	if req.GetPlan() != nil {
		p, err := s.Next().Plan().Get(ctx, req.GetPlan().Pick())
		if err != nil {
			return nil, err
		}
		of = app.PlanById(p.GetId())
	}
	own := req.GetOverrides()
	if own == nil {
		own = &app.Quotas{}
	}

	was, err := s.tenantPlan(ctx, tenant)
	if err != nil {
		return nil, err
	}
	if was == nil {
		_, err = s.TenantPlanServiceServer.Add(ctx, app.TenantPlanAddRequest_builder{
			Tenant: tenant, Plan: of, Overrides: own, Exempt: req.GetExempt(), Standing: app.Standing_STANDING_OK,
		}.Build())
	} else {
		p := app.TenantPlanPatchRequest_builder{
			Ref: app.TenantPlanById(was.GetId()), Plan: of, Overrides: own, Exempt: new(req.GetExempt()), DateUpdatedForce: new(true),
		}.Build()
		if of == nil {
			p.SetPlanNull(true)
		}
		_, err = s.TenantPlanServiceServer.Patch(ctx, p)
	}
	if err != nil {
		return nil, err
	}

	return s.tenantPlan(ctx, tenant)
}

// tenantPlan is the plan of a tenant with all that is in it, or nil.
func (s Core) tenantPlan(ctx context.Context, tenant *app.TenantRef) (*app.TenantPlan, error) {
	v, err := s.Next().TenantPlan().Get(ctx, app.TenantPlanGetByOf(tenant).WithSelect(func(s *app.TenantPlanSelect) {
		s.SetAll(true)
		s.SetPlan(app.PlanSelect_builder{All: new(true)}.Build())
	}))
	if status.Code(err) == codes.NotFound {
		return nil, nil
	}

	return v, err
}

func not(p *app.Plan, what string) error {
	name := p.GetName()
	if name == "" {
		name = p.GetAlias()
	}

	return status.Errorf(codes.FailedPrecondition, "the plan %q does not include %s", name, what)
}

// allowed refuses to turn on what the plan does not have. `was` is the board as it is,
// or nil: what is on already may stay in the row, and it is the directory that has it
// off.
func allowed(p *app.Plan, was *app.Board, f *app.Features, m *app.Moderation, r *app.Retention) error {
	has := plan.Features(p)
	holds := func(m *app.Moderation) bool { return m.GetMode() > app.ModerationMode_MODERATION_MODE_NONE }
	switch {
	case f.GetFiles() && !was.GetFeatures().GetFiles() && !has.GetFiles():
		return not(p, "files (features.files)")
	case f.GetSearch() && !was.GetFeatures().GetSearch() && !has.GetSearch():
		return not(p, "search (features.search)")
	case holds(m) && !holds(was.GetModeration()) && !has.GetHolds():
		return not(p, "messages that wait for approval (moderation.mode)")
	}
	if field := beyond(r, was.GetRetention(), p.GetRetentionMax()); field != "" {
		return not(p, "keeping as much as that (retention."+field+")")
	}

	return nil
}

// mayAdd holds a new board to the plan of its tenant, and fills in what the plan says
// that a board keeps.
func (s Core) mayAdd(ctx context.Context, req *app.BoardAddRequest) error {
	row, err := s.tenantPlan(ctx, req.GetTenant())
	if err != nil {
		return err
	}
	p := row.GetPlan()
	if req.GetRetention() == nil {
		r := p.GetRetentionDefault()
		if r == nil {
			r = &app.Retention{}
		}
		req.SetRetention(r)
	}
	if err := allowed(p, nil, req.GetFeatures(), req.GetModeration(), req.GetRetention()); err != nil {
		return err
	}
	if p == nil || !p.GetEnforce() {
		return nil
	}
	v, err := s.Next().Tenant().Get(ctx, app.TenantGetRequest_builder{Ref: req.GetTenant()}.Build())
	if err != nil {
		return err
	}
	id, err := uuidOf(v.GetId())
	if err != nil {
		return err
	}
	n, err := s.rows().Board.Query().Where(entboard.TenantIdEQ(id), entboard.DateErasedIsNil()).Count(ctx)
	if err != nil {
		return unread(err)
	}
	a := plan.Of(row, plan.Used{Boards: int64(min(n, math.MaxInt32))})
	if !a.MoreBoards() {
		return status.Errorf(codes.FailedPrecondition, "the plan %q is for %d boards, and there are %d", p.GetName(), a.Quotas.GetBoards(), n)
	}

	return nil
}

// mayUpdate holds a change of a board to the plan of its tenant.
func (s Core) mayUpdate(ctx context.Context, req *app.BoardUpdateRequest) error {
	if req.GetFeatures() == nil && req.GetModeration() == nil && req.GetRetention() == nil {
		return nil
	}
	was, err := s.Next().Board().Get(ctx, req.GetRef().Pick().WithSelect(func(s *app.BoardSelect) {
		s.SetAll(true)
		s.SetTenant(app.TenantSelect_builder{Alias: new(true)}.Build())
	}))
	if err != nil {
		return err
	}
	row, err := s.tenantPlan(ctx, was.GetTenant().Ref())
	if err != nil {
		return err
	}

	return allowed(row.GetPlan(), was, req.GetFeatures(), req.GetModeration(), req.GetRetention())
}
