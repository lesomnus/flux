package plan_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/plan"
)

const (
	ok   = app.Standing_STANDING_OK
	near = app.Standing_STANDING_NEAR
	over = app.Standing_STANDING_OVER
	far  = app.Standing_STANDING_FAR_OVER
)

func small() *app.Plan {
	return app.Plan_builder{Enforce: true, Quotas: app.Quotas_builder{
		MonthEvents: new(int64(100)), StoredBytes: new(int64(1000)), Boards: new(int64(2)),
	}.Build()}.Build()
}

func on(p *app.Plan) *app.TenantPlan { return app.TenantPlan_builder{Plan: p}.Build() }

func TestStanding(t *testing.T) {
	for _, c := range []struct {
		used int64
		want app.Standing
	}{{0, ok}, {79, ok}, {80, near}, {100, near}, {101, over}, {149, over}, {150, far}, {9e18, far}} {
		a := plan.Of(on(small()), plan.Used{MonthEvents: c.used})
		require.Equal(t, c.want, a.Events, "%d", c.used)
		require.Equal(t, c.want, a.Standing, "%d", c.used)
		require.Equal(t, c.want == far, a.Restricted, "%d", c.used)
	}

	p := small()
	p.SetGracePercent(300)
	require.Equal(t, over, plan.Of(on(p), plan.Used{MonthEvents: 299}).Standing)
	require.Equal(t, far, plan.Of(on(p), plan.Used{MonthEvents: 300}).Standing)
	p.SetGracePercent(100)
	require.Equal(t, near, plan.Of(on(p), plan.Used{MonthEvents: 100}).Standing, "all of a quota is not over it")
	require.Equal(t, far, plan.Of(on(p), plan.Used{MonthEvents: 101}).Standing)
}

func TestTheWorstCounts(t *testing.T) {
	a := plan.Of(on(small()), plan.Used{MonthEvents: 90, StoredBytes: 1100, FileBytes: 1 << 40})
	require.Equal(t, []app.Standing{near, over, ok, ok, over}, []app.Standing{a.Events, a.Stored, a.Files, a.Boards, a.Standing})
	require.InDelta(t, 1.1, a.Ratio, 1e-9)
}

func TestOnlyAPlanThatSaysSoRestricts(t *testing.T) {
	used := plan.Used{MonthEvents: 1e6}
	p := small()
	p.SetEnforce(false)
	a := plan.Of(on(p), used)
	require.Equal(t, far, a.Standing)
	require.False(t, a.Restricted)

	row := on(small())
	row.SetExempt(true)
	a = plan.Of(row, used)
	require.Equal(t, far, a.Standing)
	require.False(t, a.Restricted)

	for _, row := range []*app.TenantPlan{nil, {}} {
		a = plan.Of(row, used)
		require.Equal(t, ok, a.Standing)
		require.False(t, a.Restricted)
		require.True(t, a.MoreBoards())
	}
}

func TestATenantsOwnQuotas(t *testing.T) {
	row := on(small())
	row.SetOverrides(app.Quotas_builder{MonthEvents: new(int64(1000)), StoredBytes: new(int64(0))}.Build())
	a := plan.Of(row, plan.Used{MonthEvents: 200, StoredBytes: 1 << 40})
	require.Equal(t, ok, a.Standing, "more of one, and no quota of the other")
	require.EqualValues(t, 2, a.Quotas.GetBoards(), "the plan's")
}

func TestBoards(t *testing.T) {
	a := plan.Of(on(small()), plan.Used{Boards: 2})
	require.Equal(t, ok, a.Standing, "having all of them is no matter")
	require.False(t, a.MoreBoards(), "3 of 2 is far over")

	p := small()
	p.SetGracePercent(200)
	require.True(t, plan.Of(on(p), plan.Used{Boards: 2}).MoreBoards())

	a = plan.Of(on(small()), plan.Used{Boards: 9})
	require.Equal(t, far, a.Standing)
	require.False(t, a.Restricted, "boards stop no writing")
	a.Exempt = true
	require.True(t, a.MoreBoards())
}

func TestWhatIsKept(t *testing.T) {
	p := app.Plan_builder{RetentionMax: app.Retention_builder{MaxAgeSeconds: 100, MaxBytes: 50}.Build()}.Build()
	k := plan.Keep(p, app.Retention_builder{MaxAgeSeconds: 200, MaxEvents: 7}.Build())
	require.EqualValues(t, 100, k.GetMaxAgeSeconds())
	require.EqualValues(t, 7, k.GetMaxEvents())
	require.EqualValues(t, 50, k.GetMaxBytes())
	k = plan.Keep(nil, app.Retention_builder{MaxAgeSeconds: 200}.Build())
	require.EqualValues(t, 200, k.GetMaxAgeSeconds())
}

func TestFeatures(t *testing.T) {
	require.True(t, plan.Features(nil).GetSearch())
	require.False(t, plan.Features(&app.Plan{}).GetSearch())
}
