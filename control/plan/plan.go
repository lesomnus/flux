// Package plan says how a tenant stands to the plan it has, and what the plan lets
// its boards do. It reads nothing and keeps nothing: the numbers are given to it.
package plan

import (
	app "github.com/lesomnus/flux/control"
)

const (
	// NearPercent is how much of a quota is near it.
	NearPercent = 80
	// DefaultGrace is how much of a quota is far over it, in percent, for a plan that
	// does not say.
	DefaultGrace = 150
)

// Used is what a tenant uses.
type Used struct {
	MonthEvents, StoredBytes, FileBytes, Boards int64
}

// Account is a tenant and its plan, with what comes of them.
type Account struct {
	Plan   *app.Plan // nil is none
	Quotas *app.Quotas
	// Overrides are those of Quotas that are the tenant's own; never nil.
	Overrides *app.Quotas
	Exempt    bool
	Used      Used

	Events, Stored, Files, Boards app.Standing
	// Standing is the worst of them.
	Standing app.Standing
	// Ratio is the largest part of a quota that is used; 1 is all of it.
	Ratio float64
	// Restricted is whether nothing may be written.
	Restricted bool
}

// Of is where a tenant stands. A nil row is a tenant without a plan.
func Of(row *app.TenantPlan, used Used) Account {
	a := Account{Exempt: row.GetExempt(), Used: used, Overrides: row.GetOverrides()}
	if a.Overrides == nil {
		a.Overrides = &app.Quotas{}
	}
	if row.GetPlan() != nil {
		a.Plan = row.GetPlan()
	}
	a.Quotas = quotas(a.Plan.GetQuotas(), row.GetOverrides())

	grace := Grace(a.Plan)
	a.Standing = app.Standing_STANDING_OK
	of := func(used, quota int64) app.Standing {
		s, ratio := stand(used, quota, grace)
		a.Standing, a.Ratio = max(a.Standing, s), max(a.Ratio, ratio)

		return s
	}
	a.Events = of(used.MonthEvents, a.Quotas.GetMonthEvents())
	a.Stored = of(used.StoredBytes, a.Quotas.GetStoredBytes())
	a.Files = of(used.FileBytes, a.Quotas.GetFileBytes())

	// Boards do not make a tenant read-only: it would take the comments away from the
	// sites that have them already.
	far := a.Standing == app.Standing_STANDING_FAR_OVER
	a.Restricted = far && a.Plan.GetEnforce() && !a.Exempt

	// All the boards that a plan has are what it is for, and nothing to warn of.
	if n, quota := used.Boards, a.Quotas.GetBoards(); quota > 0 && n <= quota {
		a.Boards = app.Standing_STANDING_OK
	} else {
		a.Boards = of(n, quota)
	}

	return a
}

// MoreBoards is whether a tenant may add a board to those it has. What is over the
// quota is let through as far as the grace goes.
func (a Account) MoreBoards() bool {
	s, _ := stand(a.Used.Boards+1, a.Quotas.GetBoards(), Grace(a.Plan))
	return s != app.Standing_STANDING_FAR_OVER || !a.Plan.GetEnforce() || a.Exempt
}

// Grace is how much of a quota is far over it, in percent.
func Grace(p *app.Plan) uint32 {
	if g := p.GetGracePercent(); g != 0 {
		return g
	}

	return DefaultGrace
}

func stand(used, quota int64, grace uint32) (app.Standing, float64) {
	if quota <= 0 {
		return app.Standing_STANDING_OK, 0
	}
	ratio := float64(used) / float64(quota)
	switch {
	case used <= quota && ratio*100 < NearPercent:
		return app.Standing_STANDING_OK, ratio
	case used <= quota:
		return app.Standing_STANDING_NEAR, ratio
	case ratio*100 < float64(grace):
		return app.Standing_STANDING_OVER, ratio
	default:
		return app.Standing_STANDING_FAR_OVER, ratio
	}
}

// quotas are the plan's, and in place of each what the tenant has of its own.
func quotas(plan, own *app.Quotas) *app.Quotas {
	o := app.Quotas_builder{
		MonthEvents: new(plan.GetMonthEvents()), StoredBytes: new(plan.GetStoredBytes()),
		FileBytes: new(plan.GetFileBytes()), Boards: new(plan.GetBoards()),
	}.Build()
	if own.HasMonthEvents() {
		o.SetMonthEvents(own.GetMonthEvents())
	}
	if own.HasStoredBytes() {
		o.SetStoredBytes(own.GetStoredBytes())
	}
	if own.HasFileBytes() {
		o.SetFileBytes(own.GetFileBytes())
	}
	if own.HasBoards() {
		o.SetBoards(own.GetBoards())
	}

	return o
}

// Features are what a tenant has of flux: all of it without a plan.
func Features(p *app.Plan) *app.PlanFeatures {
	if p == nil {
		return app.PlanFeatures_builder{Files: true, Search: true, Webhooks: true, Holds: true}.Build()
	}
	if f := p.GetFeatures(); f != nil {
		return f
	}

	return &app.PlanFeatures{}
}

// Keep is what a board keeps under a plan: what it says, and no more than the plan's
// most.
func Keep(p *app.Plan, r *app.Retention) *app.Retention {
	most := p.GetRetentionMax()

	return app.Retention_builder{
		MaxAgeSeconds: least(r.GetMaxAgeSeconds(), most.GetMaxAgeSeconds()),
		MaxEvents:     least(r.GetMaxEvents(), most.GetMaxEvents()),
		MaxBytes:      least(r.GetMaxBytes(), most.GetMaxBytes()),
	}.Build()
}

// least is the smaller of two bounds, of which 0 is none.
func least[T uint32 | int64](a, b T) T {
	if a == 0 || b != 0 && b < a {
		return b
	}

	return a
}
