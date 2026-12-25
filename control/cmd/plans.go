package cmd

import (
	"context"
	"time"

	"uuid"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/internal/ent"
	entboard "github.com/lesomnus/flux/control/internal/ent/board"
	entplan "github.com/lesomnus/flux/control/internal/ent/plan"
	enttenantplan "github.com/lesomnus/flux/control/internal/ent/tenantplan"
	entusage "github.com/lesomnus/flux/control/internal/ent/usageday"
	"github.com/lesomnus/flux/control/plan"
)

// staleUsage is for how long what a tenant stored is believed after the message server
// was last asked.
const staleUsage = 7 * 24 * time.Hour

// books are what tenants use against their plans. It reads the database with no wall in
// between, so whoever asks it decides whose they may see.
type books struct {
	db *ent.Client
}

// account is a tenant's, with when the message server was last asked of it.
type account struct {
	plan.Account
	sampled time.Time
}

// monthOf is the first day of the month and the month, of UTC.
func monthOf(at time.Time) (first, month string) {
	month = at.UTC().Format("2006-01")
	return month + "-01", month
}

// of answers for the tenants named, or for all when none is. Each named is in the
// answer; of all, those that have a plan or were ever sampled are.
//
// The standing is worked out here each time and not read from the row, so that a plan
// that was changed holds at once.
func (b books) of(ctx context.Context, now time.Time, tenants ...uuid.UUID) (map[uuid.UUID]*account, error) {
	first, _ := monthOf(now)
	from := min(first, now.UTC().Add(-staleUsage).Format(time.DateOnly))

	plans := b.db.TenantPlan.Query().WithPlan()
	days := b.db.UsageDay.Query().Where(entusage.DayGTE(from)).Order(entusage.ByDay())
	boards := b.db.Board.Query().Where(entboard.DateErasedIsNil())
	if len(tenants) > 0 {
		plans.Where(enttenantplan.TenantIdIn(tenants...))
		days.Where(entusage.TenantIdIn(tenants...))
		boards.Where(entboard.TenantIdIn(tenants...))
	}

	rows, err := plans.All(ctx)
	if err != nil {
		return nil, err
	}
	used := map[uuid.UUID]*plan.Used{}
	at := func(id uuid.UUID) *plan.Used {
		if used[id] == nil {
			used[id] = &plan.Used{}
		}
		return used[id]
	}
	for _, id := range tenants {
		at(id)
	}

	readings, err := days.All(ctx)
	if err != nil {
		return nil, err
	}
	sampled := map[uuid.UUID]time.Time{}
	for _, d := range readings {
		u := at(d.TenantId)
		if d.Day >= first {
			u.MonthEvents += d.Events
		}
		if d.Sampled { // the last of them is the latest
			u.StoredBytes, u.FileBytes = d.StoredBytes, d.FileBytes
			sampled[d.TenantId] = d.DateUpdated
		}
	}

	// Not grouped by the database: ent cannot read a uuid.UUID back from a GroupBy.
	owners, err := boards.Select(entboard.FieldTenantId).All(ctx)
	if err != nil {
		return nil, err
	}
	for _, v := range owners {
		at(v.TenantId).Boards++
	}

	has := map[uuid.UUID]*app.TenantPlan{}
	for _, v := range rows {
		at(v.TenantId)
		has[v.TenantId] = v.Proto()
	}
	out := make(map[uuid.UUID]*account, len(used))
	for id, u := range used {
		out[id] = &account{Account: plan.Of(has[id], *u), sampled: sampled[id]}
	}

	return out, nil
}

// one is of a tenant as [books.of] has it.
func (b books) one(ctx context.Context, tenant uuid.UUID) (*account, error) {
	vs, err := b.of(ctx, time.Now(), tenant)
	if err != nil {
		return nil, err
	}

	return vs[tenant], nil
}

// changed are the tenants whose plan is another since then: their own row was written,
// or the plan was.
func (b books) changed(ctx context.Context, since time.Time, most int) ([]uuid.UUID, error) {
	rows, err := b.db.TenantPlan.Query().Where(enttenantplan.Or(
		enttenantplan.DateUpdatedGTE(since),
		enttenantplan.HasPlanWith(entplan.DateUpdatedGTE(since)),
	)).Limit(most).Select(enttenantplan.FieldTenantId).All(ctx)
	if err != nil {
		return nil, err
	}
	ids := make([]uuid.UUID, len(rows))
	for i, v := range rows {
		ids[i] = v.TenantId
	}

	return ids, nil
}
