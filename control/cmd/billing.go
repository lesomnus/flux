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

	levyanv1 "github.com/lesomnus/levyan/api/levyan/v1"

	"github.com/lesomnus/otx/log"
	"github.com/lesomnus/payday/entitle"
	"github.com/lesomnus/payday/pdid"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/billing"
	"github.com/lesomnus/flux/control/internal/ent"
	entboard "github.com/lesomnus/flux/control/internal/ent/board"
	entusage "github.com/lesomnus/flux/control/internal/ent/tenantusage"
)

const (
	defaultStandings = 100
	maxStandings     = 1000
	// shownStatements is a year of them.
	shownStatements = 12
)

// accounts answers BillingService.
type accounts struct {
	app.UnimplementedBillingServiceServer
	staff
	db *ent.Client
	// walled is where a tenant is looked up that a caller names, so that another's is
	// not there.
	walled app.Server
	mirror *billing.Mirror
	levyan *Levyan
}

func (s accounts) Get(ctx context.Context, req *app.BillingGetRequest) (*app.TenantBilling, error) {
	f, _, err := s.caller(ctx)
	if err != nil {
		return nil, err
	}
	id := req.GetTenant()
	if len(id) == 0 {
		id = f.Tenant.Bytes()
	}
	t, err := s.walled.Tenant().Get(ctx, app.TenantGetById(id).WithSelect(func(s *app.TenantSelect) { s.SetAll(true) }))
	if err != nil {
		return nil, err
	}
	if s.levyan == nil {
		return &app.TenantBilling{}, nil
	}

	tenant := uuid.UUID(t.GetId())
	g, err := s.mirror.Gates(ctx, tenant)
	if err != nil {
		return nil, read(err, "billing")
	}
	row, err := s.db.TenantUsage.Query().Where(entusage.TenantIdEQ(tenant)).Only(ctx)
	if err != nil && !ent.IsNotFound(err) {
		return nil, read(err, "billing")
	}
	boards, err := s.db.Board.Query().Where(entboard.TenantIdEQ(tenant), entboard.DateErasedIsNil()).Count(ctx)
	if err != nil {
		return nil, read(err, "billing")
	}
	o := app.TenantBilling_builder{Enabled: true, Standing: standingOf(t.GetId(), t.GetAlias(), t.GetName(), g, row, boards)}.Build()

	if !req.GetBill() {
		return o, nil
	}

	// What this database knows is answered whether levyan is there or not.
	ctx, stop := context.WithTimeout(ctx, 3*time.Second)
	defer stop()
	if err := s.levyan.fill(ctx, tenant.String(), o); err != nil {
		log.From(ctx).WarnContext(ctx, "levyan was not reached for what a tenant is to pay", "tenant", t.GetAlias(), "err", err)
		return app.TenantBilling_builder{Enabled: true, Standing: o.GetStanding()}.Build(), nil
	}
	o.SetReachable(true)

	return o, nil
}

// fill adds what levyan says of a tenant. One that it does not know owes nothing.
func (l *Levyan) fill(ctx context.Context, workspace string, o *app.TenantBilling) error {
	u, err := l.bills.GetUsage(ctx, levyanv1.GetUsageRequest_builder{Workspace: workspace}.Build())
	if err != nil {
		if absent(err) {
			return nil
		}
		return err
	}
	usage := u.GetUsage()
	o.SetPlanName(cmp.Or(usage.GetPlan().GetName(), usage.GetPlan().GetAlias()))
	o.SetPlanDesc(usage.GetPlan().GetDesc())
	o.SetCurrent(statement("", usage.GetPeriod(), usage.GetCurrency(), usage.GetTotal(), usage.GetLines()))

	ss, err := l.bills.ListStatements(ctx, levyanv1.ListStatementsRequest_builder{Workspace: workspace, PageSize: shownStatements}.Build())
	if err != nil {
		return err
	}
	vs := make([]*app.BillingStatement, len(ss.GetStatements()))
	for i, v := range ss.GetStatements() {
		vs[i] = statement(v.GetId(), v.GetPeriod(), v.GetCurrency(), v.GetTotal(), v.GetLines())
	}
	o.SetStatements(vs)

	p, err := l.workspaces.GetPayer(ctx, levyanv1.GetPayerRequest_builder{Workspace: workspace}.Build())
	if err != nil {
		return err
	}
	payer := p.GetPayer()
	o.SetDatePayerless(payer.GetDatePayerless())
	o.SetDateRestricted(payer.GetDateRestricted())
	o.SetDateReadonly(payer.GetDateReadonly())
	overdue := make([]*app.BillingOverdue, len(payer.GetDunning()))
	for i, d := range payer.GetDunning() {
		overdue[i] = app.BillingOverdue_builder{
			DateFailed: d.GetDateFailed(), DateNextRetried: d.GetDateNextRetried(),
			DateRestricted: d.GetDateRestricted(), DateReadonly: d.GetDateReadonly(),
		}.Build()
	}
	o.SetOverdue(overdue)

	return nil
}

func statement(id string, p *levyanv1.Period, currency string, total int64, lines []*levyanv1.Line) *app.BillingStatement {
	vs := make([]*app.BillingLine, len(lines))
	for i, v := range lines {
		vs[i] = app.BillingLine_builder{
			Meter: v.GetMeter(), Unit: v.GetUnit(),
			Correction: v.GetKind() == levyanv1.LineKind_LINE_KIND_CORRECTION, DateCorrects: v.GetCorrects().GetDateStart(),
			Usage: v.GetUsage(), Included: v.GetIncluded(), Billable: v.GetBillable(), Amount: v.GetAmount(),
		}.Build()
	}

	return app.BillingStatement_builder{
		Id: id, DateStart: p.GetDateStart(), DateEnd: p.GetDateEnd(), Zone: p.GetZone(),
		Currency: currency, Total: total, Lines: vs,
	}.Build()
}

func standingOf(id []byte, alias, name string, g billing.Gates, row *ent.TenantUsage, boards int) *app.BillingStanding {
	if row == nil {
		row = &ent.TenantUsage{}
	}
	events := row.MonthEvents
	if row.Month != time.Now().UTC().Format(monthOnly) {
		events = 0
	}
	use := func(used int64, quota *int64) *app.BillingUse {
		return app.BillingUse_builder{Used: used, Quota: quota}.Build()
	}
	o := app.BillingStanding_builder{
		Tenant: id, TenantAlias: alias, TenantName: name,
		Features:   app.BillingFeatures_builder{Files: g.Files, Search: g.Search, Webhooks: g.Webhooks, Holds: g.Holds}.Build(),
		Restricted: g.Restricted, Readonly: g.Readonly,
		MonthEvents: use(events, g.Events),
		EventBytes:  use(row.EventBytes, g.EventBytes),
		FileBytes:   use(row.FileBytes, g.FileBytes),
		Boards:      use(int64(boards), g.Boards),
	}.Build()
	if row.DateRead != nil {
		o.SetDateRead(timestamppb.New(*row.DateRead))
	}

	return o
}

func (s accounts) List(ctx context.Context, req *app.BillingListRequest) (*app.BillingListResponse, error) {
	_, c, err := s.caller(ctx)
	if err != nil {
		return nil, err
	}
	// The policy has asked so already for a call that came through the gate.
	if !s.open {
		if ok, err := s.policy.operator(ctx, c); err != nil || !ok {
			return nil, cmp.Or(err, status.Error(codes.PermissionDenied, "for whoever runs this deployment"))
		}
	}
	if s.levyan == nil {
		return &app.BillingListResponse{}, nil
	}
	limit := min(cmp.Or(int(req.GetLimit()), defaultStandings), maxStandings)

	tenants, err := s.db.Tenant.Query().All(ctx)
	if err != nil {
		return nil, read(err, "billing")
	}
	usages, err := s.db.TenantUsage.Query().All(ctx)
	if err != nil {
		return nil, read(err, "billing")
	}
	rows := make(map[uuid.UUID]*ent.TenantUsage, len(usages))
	for _, v := range usages {
		rows[v.TenantId] = v
	}
	grants, err := s.db.Entitlement.Query().All(ctx)
	if err != nil {
		return nil, read(err, "billing")
	}
	granted := map[uuid.UUID][]entitle.Row{}
	for _, v := range grants {
		granted[v.TenantId] = append(granted[v.TenantId], grantRow(v))
	}
	// Not counted by the database: ent cannot read a uuid.UUID back from a GroupBy.
	owners, err := s.db.Board.Query().Where(entboard.DateErasedIsNil()).Select(entboard.FieldTenantId).All(ctx)
	if err != nil {
		return nil, read(err, "billing")
	}
	boards := map[uuid.UUID]int{}
	for _, v := range owners {
		boards[v.TenantId]++
	}

	now := time.Now()
	items := make([]*app.BillingStanding, len(tenants))
	need := make(map[*app.BillingStanding]float64, len(tenants))
	for i, t := range tenants {
		g := billing.Open
		if r := rows[t.Id]; r != nil && r.DateArrived != nil {
			g = billing.Of(granted[t.Id], now)
		}
		items[i] = standingOf(t.Id[:], t.Alias, t.Name, g, rows[t.Id], boards[t.Id])
		need[items[i]] = urgency(items[i])
	}
	slices.SortFunc(items, func(a, b *app.BillingStanding) int {
		return cmp.Or(cmp.Compare(need[b], need[a]), strings.Compare(a.GetTenantAlias(), b.GetTenantAlias()))
	})

	return app.BillingListResponse_builder{Enabled: true, Items: items[:min(limit, len(items))], Total: uint32(len(tenants))}.Build(), nil
}

// urgency is by what the operator's list is sorted: who may not write, who is
// restricted, and then by the quota that is used most of.
func urgency(v *app.BillingStanding) float64 {
	most := 0.0
	for _, u := range []*app.BillingUse{v.GetMonthEvents(), v.GetEventBytes(), v.GetFileBytes(), v.GetBoards()} {
		if u.HasQuota() {
			most = max(most, float64(u.GetUsed())/float64(max(u.GetQuota(), 1)))
		}
	}
	switch {
	case v.GetReadonly():
		most += 2e20
	case v.GetRestricted():
		most += 1e20
	}

	return most
}

func grantRow(v *ent.Entitlement) entitle.Row {
	r := entitle.Row{Id: pdid.Id(v.Id), Tenant: pdid.Id(v.TenantId), Key: v.Key, DateExpired: v.DateExpired}
	if v.DateEffective != nil {
		r.DateEffective = *v.DateEffective
	}
	r.Value = entitle.ValueOf(entitle.Kind(v.Value), v.Amount)

	return r
}
