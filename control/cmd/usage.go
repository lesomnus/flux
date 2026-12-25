package cmd

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/timestamppb"
	"uuid"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/internal/ent"
	enttenant "github.com/lesomnus/flux/control/internal/ent/tenant"
	entusage "github.com/lesomnus/flux/control/internal/ent/usageday"
	"github.com/lesomnus/flux/control/plan"
)

const (
	defaultUsageDays = 90
	defaultUsageList = 100
	maxUsageList     = 1000
	// keptDays is for how long a day of a tenant is kept: a year, and a month to bill
	// the last of it in.
	keptDays = 400
)

// usage answers UsageService.
type usage struct {
	app.UnimplementedUsageServiceServer
	staff
	db *ent.Client
	// walled is where a tenant is looked up that a caller names, so that another's is
	// not there.
	walled   app.Server
	interval time.Duration
}

// operate refuses who does not run the deployment. The policy has done so already for
// a call that came through the gate.
func (s usage) operate(ctx context.Context) error {
	_, c, err := s.caller(ctx)
	if err != nil || s.open {
		return err
	}
	ok, err := s.policy.operator(ctx, c)
	if err == nil && !ok {
		err = status.Error(codes.PermissionDenied, "for whoever runs this deployment")
	}

	return err
}

func (s usage) Get(ctx context.Context, req *app.UsageGetRequest) (*app.TenantUsage, error) {
	f, _, err := s.caller(ctx)
	if err != nil {
		return nil, err
	}
	id := req.GetTenant()
	if len(id) == 0 {
		id = f.Tenant.Bytes()
	}
	v, err := s.walled.Tenant().Get(ctx, app.TenantGetById(id).WithSelect(func(s *app.TenantSelect) { s.SetAll(true) }))
	if err != nil {
		return nil, err
	}
	days := int(req.GetDays())
	if days == 0 {
		days = defaultUsageDays
	}
	if days > keptDays {
		return nil, status.Errorf(codes.InvalidArgument, "days: %d at most", keptDays)
	}

	tenant := uuid.UUID(v.GetId())
	now := time.Now().UTC()
	a, err := (books{s.db}).one(ctx, tenant)
	if err != nil {
		return nil, read(err, "usage")
	}
	o := s.show(now, v.GetId(), v.GetAlias(), v.GetName(), a)
	rows, err := s.db.UsageDay.Query().Where(entusage.TenantIdEQ(tenant), entusage.DayGT(now.AddDate(0, 0, -days).Format(time.DateOnly))).
		Order(entusage.ByDay()).All(ctx)
	if err != nil {
		return nil, read(err, "usage")
	}
	points := make([]*app.UsagePoint, len(rows))
	for i, d := range rows {
		points[i] = app.UsagePoint_builder{
			Day: d.Day, Events: d.Events, Bytes: d.Bytes, Active: d.Active,
			StoredBytes: d.StoredBytes, FileBytes: d.FileBytes, Sampled: d.Sampled,
		}.Build()
	}
	o.SetDays(points)

	return o, nil
}

func (s usage) show(now time.Time, id []byte, alias, name string, a *account) *app.TenantUsage {
	_, month := monthOf(now)
	o := app.TenantUsage_builder{
		Tenant: id, TenantAlias: alias, TenantName: name,
		MonthEvents: app.UsedOf_builder{Used: a.Used.MonthEvents, Quota: a.Quotas.GetMonthEvents(), Standing: a.Events}.Build(),
		StoredBytes: app.UsedOf_builder{Used: a.Used.StoredBytes, Quota: a.Quotas.GetStoredBytes(), Standing: a.Stored}.Build(),
		FileBytes:   app.UsedOf_builder{Used: a.Used.FileBytes, Quota: a.Quotas.GetFileBytes(), Standing: a.Files}.Build(),
		Boards:      app.UsedOf_builder{Used: a.Used.Boards, Quota: a.Quotas.GetBoards(), Standing: a.Boards}.Build(),
		Features:    plan.Features(a.Plan), Standing: a.Standing, Restricted: a.Restricted, Exempt: a.Exempt,
		Overrides: a.Overrides, Month: month, IntervalSeconds: uint32(s.interval / time.Second),
	}.Build()
	if p := a.Plan; p != nil {
		o.SetPlan(p.GetId())
		o.SetPlanName(cmp.Or(p.GetName(), p.GetAlias()))
		o.SetPlanDesc(p.GetDesc())
		o.SetRetentionDefault(p.GetRetentionDefault())
		o.SetRetentionMax(p.GetRetentionMax())
		o.SetEnforce(p.GetEnforce())
		o.SetGracePercent(plan.Grace(p))
	}
	if !a.sampled.IsZero() {
		o.SetDateSampled(timestamppb.New(a.sampled))
	}

	return o
}

func (s usage) List(ctx context.Context, req *app.UsageListRequest) (*app.UsageListResponse, error) {
	if err := s.operate(ctx); err != nil {
		return nil, err
	}
	limit := int(req.GetLimit())
	if limit == 0 {
		limit = defaultUsageList
	}
	limit = min(limit, maxUsageList)

	tenants, err := s.db.Tenant.Query().All(ctx)
	if err != nil {
		return nil, read(err, "usage")
	}
	accounts, err := (books{s.db}).of(ctx, time.Now())
	if err != nil {
		return nil, read(err, "usage")
	}
	for _, v := range tenants {
		if accounts[v.Id] == nil {
			accounts[v.Id] = &account{Account: plan.Of(nil, plan.Used{})}
		}
	}
	slices.SortFunc(tenants, func(a, b *ent.Tenant) int {
		x, y := accounts[a.Id], accounts[b.Id]
		return cmp.Or(cmp.Compare(y.Ratio, x.Ratio), strings.Compare(a.Alias, b.Alias))
	})

	now := time.Now()
	o := app.UsageListResponse_builder{Total: uint32(len(tenants))}
	for _, v := range tenants[:min(limit, len(tenants))] {
		o.Items = append(o.Items, s.show(now, v.Id[:], v.Alias, v.Name, accounts[v.Id]))
	}

	return o.Build(), nil
}

func (s usage) Export(ctx context.Context, req *app.UsageExportRequest) (*app.UsageExportResponse, error) {
	if err := s.operate(ctx); err != nil {
		return nil, err
	}
	first, _ := monthOf(time.Now())
	from, err := time.Parse(time.DateOnly, first)
	if err != nil {
		return nil, err
	}
	from = from.AddDate(0, -1, 0)
	if m := req.GetMonth(); m != "" {
		if from, err = time.Parse("2006-01", m); err != nil {
			return nil, status.Error(codes.InvalidArgument, "month: not YYYY-MM")
		}
	}

	rows, err := s.db.UsageDay.Query().Where(
		entusage.DayGTE(from.Format(time.DateOnly)), entusage.DayLT(from.AddDate(0, 1, 0).Format(time.DateOnly)),
	).All(ctx)
	if err != nil {
		return nil, read(err, "usage")
	}
	of := map[uuid.UUID]*app.UsageExportRow{}
	for _, d := range rows {
		v := of[d.TenantId]
		if v == nil {
			v = &app.UsageExportRow{}
			of[d.TenantId] = v
		}
		v.SetEvents(v.GetEvents() + d.Events)
		v.SetBytes(v.GetBytes() + d.Bytes)
		if d.Sampled {
			v.SetStoredBytesPeak(max(v.GetStoredBytesPeak(), d.StoredBytes))
			v.SetFileBytesPeak(max(v.GetFileBytesPeak(), d.FileBytes))
			v.SetBoardsPeak(max(v.GetBoardsPeak(), d.Boards))
			v.SetDaysSampled(v.GetDaysSampled() + 1)
		}
	}

	tenants, err := s.db.Tenant.Query().Order(enttenant.ByAlias()).All(ctx)
	if err != nil {
		return nil, read(err, "usage")
	}
	plans, err := s.db.TenantPlan.Query().WithPlan().All(ctx)
	if err != nil {
		return nil, read(err, "usage")
	}
	alias := map[uuid.UUID]string{}
	for _, v := range plans {
		if p := v.Edges.Plan; p != nil {
			alias[v.TenantId] = p.Alias
		}
	}
	o := app.UsageExportResponse_builder{Month: from.Format("2006-01")}
	for _, t := range tenants {
		v := of[t.Id]
		if v == nil {
			continue
		}
		v.SetTenant(t.Id[:])
		v.SetTenantAlias(t.Alias)
		v.SetTenantName(t.Name)
		v.SetPlanAlias(alias[t.Id])
		o.Rows = append(o.Rows, v)
	}

	return o.Build(), nil
}
