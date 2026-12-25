package cmd_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/lesomnus/xli/cfg/ref"
	"google.golang.org/grpc/codes"

	"github.com/lesomnus/payday/auth"
	"github.com/lesomnus/payday/pdid"
	"github.com/lesomnus/payday/pdtest"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/cmd"
)

// plan makes one with the ungated stack, as the operator would.
func (u *up) plan(b app.PlanAddRequest_builder) *app.Plan {
	v, err := u.s.Ungated.Plan().Add(context.Background(), b.Build())
	u.NoError(err)

	return v
}

func (u *up) assign(tenant pdid.Id, p *app.Plan, more ...func(*app.TenantPlanAssignRequest)) *app.TenantPlan {
	r := app.TenantPlanAssignRequest_builder{Tenant: tref(tenant)}.Build()
	if p != nil {
		r.SetPlan(app.PlanById(p.GetId()))
	}
	for _, f := range more {
		f(r)
	}
	v, err := u.s.Ungated.TenantPlan().Assign(context.Background(), r)
	u.NoError(err)

	return v
}

func TestABoardTurnsOnWhatThePlanHas(t *testing.T) {
	u := setup(t)
	ctx := as(t, "@acme/admin")
	add := func(alias string, f *app.Features, m *app.Moderation, r *app.Retention) error {
		_, err := u.app.Board().Add(ctx, app.BoardAddRequest_builder{Alias: alias, Features: f, Moderation: m, Retention: r}.Build())
		return err
	}
	files := app.Features_builder{Files: true}.Build()
	search := app.Features_builder{Search: true}.Build()
	hold := app.Moderation_builder{Mode: app.ModerationMode_MODERATION_MODE_HOLD_ALL}.Build()

	// Without a plan there is everything.
	u.NoError(add("before", app.Features_builder{Files: true, Search: true}.Build(), hold, nil))

	p := u.plan(app.PlanAddRequest_builder{
		Alias: "small", Name: "Small", Features: app.PlanFeatures_builder{Files: true}.Build(),
		RetentionDefault: app.Retention_builder{MaxAgeSeconds: 60}.Build(),
		RetentionMax:     app.Retention_builder{MaxAgeSeconds: 600}.Build(),
	})
	u.EqualValues(150, p.GetGracePercent())
	u.assign(u.acme, p)

	u.NoError(add("a", files, nil, nil))
	err := add("b", search, nil, nil)
	u.code(codes.FailedPrecondition, err)
	u.ErrorContains(err, `the plan "Small" does not include search`)
	u.code(codes.FailedPrecondition, add("c", nil, hold, nil))
	u.code(codes.FailedPrecondition, add("d", nil, nil, app.Retention_builder{MaxAgeSeconds: 601}.Build()))
	u.NoError(add("e", nil, nil, &app.Retention{}))

	b, err := u.app.Board().Get(ctx, app.BoardGetBySlug("a", tref(u.acme)))
	u.NoError(err)
	u.EqualValues(60, b.GetRetention().GetMaxAgeSeconds(), "the default of the plan")
	by := app.BoardById(b.GetId())
	_, err = u.app.Board().Update(ctx, app.BoardUpdateRequest_builder{Ref: by, Features: app.Features_builder{Files: true, Search: true}.Build()}.Build())
	u.code(codes.FailedPrecondition, err)

	// What was on before the plan does not stand in the way of another change, and the
	// message server is told that it is off. What waits goes on waiting.
	b, err = u.app.Board().Get(ctx, app.BoardGetBySlug("before", tref(u.acme)))
	u.NoError(err)
	_, err = u.app.Board().Update(ctx, app.BoardUpdateRequest_builder{
		Ref: app.BoardById(b.GetId()), Features: app.Features_builder{Files: true, Search: true, RoomList: true}.Build(),
		Moderation: app.Moderation_builder{Mode: app.ModerationMode_MODERATION_MODE_HOLD_LINKS}.Build(),
	}.Build())
	u.NoError(err)
	d := u.directory()
	_, v := d.get("GetBoard", `{"id":"`+str(b.GetId())+`"}`)
	u.Equal(map[string]any{"typing": false, "presence": false, "roomList": true, "files": true, "search": false}, v["features"])
	u.Equal("hold_links", v["moderation"].(map[string]any)["mode"])
	u.EqualValues(600, v["retention"].(map[string]any)["maxAgeSeconds"])
	u.Equal(false, v["webhooks"])
	u.Equal("", v["restricted"])

	// Nobody else is held to it.
	_, err = u.app.Board().Add(as(t, "@beta/admin"), app.BoardAddRequest_builder{Alias: "x", Features: search}.Build())
	u.NoError(err)
	_, v = d.get("GetTenant", `{"id":"`+u.beta.String()+`"}`)
	u.Equal(true, v["webhooks"])
}

func TestBoardsPastThePlan(t *testing.T) {
	u := setup(t)
	ctx := as(t, "@acme/admin")
	p := u.plan(app.PlanAddRequest_builder{Alias: "two", Enforce: true, Quotas: app.Quotas_builder{Boards: new(int64(2))}.Build()})
	u.assign(u.acme, p)
	add := func(alias string) error {
		_, err := u.app.Board().Add(ctx, app.BoardAddRequest_builder{Alias: alias}.Build())
		return err
	}
	u.NoError(add("a"))
	u.NoError(add("b"))
	u.code(codes.FailedPrecondition, add("c"))
	u.assign(u.acme, p, func(r *app.TenantPlanAssignRequest) { r.SetExempt(true) })
	u.NoError(add("c"))
}

func TestPlans(t *testing.T) {
	u := setup(t)
	bg := context.Background()
	for name, b := range map[string]app.PlanAddRequest_builder{
		"alias":     {Alias: "No"},
		"negative":  {Alias: "a", Quotas: app.Quotas_builder{Boards: new(int64(-1))}.Build()},
		"grace":     {Alias: "a", GracePercent: 99},
		"retention": {Alias: "a", RetentionDefault: app.Retention_builder{MaxEvents: 2}.Build(), RetentionMax: app.Retention_builder{MaxEvents: 1}.Build()},
	} {
		_, err := u.s.Ungated.Plan().Add(bg, b.Build())
		u.code(codes.InvalidArgument, err)
		u.Error(err, name)
	}

	a := u.plan(app.PlanAddRequest_builder{Alias: "a", Initial: true})
	b := u.plan(app.PlanAddRequest_builder{Alias: "b", Initial: true})
	get := func(p *app.Plan) *app.Plan {
		v, err := u.s.Ungated.Plan().Get(bg, app.PlanGetById(p.GetId()))
		u.NoError(err)
		return v
	}
	u.False(get(a).GetInitial(), "one plan is the first of a tenant")
	u.True(get(b).GetInitial())

	gamma := u.tenant("gamma")
	row, err := u.s.Ungated.TenantPlan().Get(bg, app.TenantPlanGetByOf(tref(gamma)).WithSelect(func(s *app.TenantPlanSelect) { s.SetPlan(app.PlanSelect_builder{Alias: new(true)}.Build()) }))
	u.NoError(err)
	u.Equal("b", row.GetPlan().GetAlias())

	_, err = u.s.Ungated.Plan().Erase(bg, app.PlanById(b.GetId()))
	u.code(codes.FailedPrecondition, err)
	_, err = u.s.Ungated.Plan().Erase(bg, app.PlanById(a.GetId()))
	u.NoError(err)
	u.assign(gamma, nil)
	_, err = u.s.Ungated.Plan().Erase(bg, app.PlanById(b.GetId()))
	u.NoError(err)
}

func TestACustomerNeitherSeesNorChangesPlans(t *testing.T) {
	c, s := build(t)
	u := &up{X: pdtest.NewX(t), t: t, c: c, s: s}
	u.acme, u.beta = u.tenant("acme"), u.tenant("beta")
	p := u.plan(app.PlanAddRequest_builder{Alias: "small", Name: "Small", Quotas: app.Quotas_builder{Boards: new(int64(1))}.Build()})
	u.assign(u.acme, p)
	s.Auth, s.Policy = auth.PlainInProcess(), &cmd.Policy{People: customers{}}
	g, err := s.Grpc(t.Context(), c, pdtest.Logging(t))
	u.NoError(err)
	conn := pdtest.Serve(t, g)
	u.app = app.NewClient(conn)
	usage := app.NewUsageServiceClient(conn)
	ctx := as(t, "@acme/admin")

	_, err = u.app.Plan().List(ctx, &app.PlanListRequest{})
	u.code(codes.PermissionDenied, err)
	_, err = u.app.Plan().Patch(ctx, app.PlanPatchRequest_builder{Ref: app.PlanById(p.GetId()), Enforce: new(false), DateUpdatedForce: new(true)}.Build())
	u.code(codes.PermissionDenied, err)
	_, err = u.app.TenantPlan().Assign(ctx, app.TenantPlanAssignRequest_builder{Tenant: tref(u.acme)}.Build())
	u.code(codes.PermissionDenied, err)
	_, err = usage.List(ctx, &app.UsageListRequest{})
	u.code(codes.PermissionDenied, err)
	_, err = usage.Export(ctx, &app.UsageExportRequest{})
	u.code(codes.PermissionDenied, err)

	v, err := usage.Get(ctx, &app.UsageGetRequest{})
	u.NoError(err)
	u.Equal("Small", v.GetPlanName())
	u.EqualValues(1, v.GetBoards().GetQuota())
	_, err = usage.Get(ctx, app.UsageGetRequest_builder{Tenant: u.beta.Bytes()}.Build())
	u.code(codes.NotFound, err)
}

// messages is a message server with what each tenant used, by the day.
type messages struct {
	*httptest.Server
	u      *up
	stored map[string]int64
	days   map[string]map[string]int64
	from   []string
	down   bool
}

func (u *up) messages() *messages {
	m := &messages{u: u, stored: map[string]int64{}, days: map[string]map[string]int64{}}
	d := u.directory()
	m.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if m.down {
			http.Error(w, "away", http.StatusBadGateway)
			return
		}
		tenant := strings.Split(r.URL.Path, "/")[4]
		// It asks the directory who this is, as the message server would.
		code, staff := d.get("GetStaff", fmt.Sprintf(`{"pass":%q}`, strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")))
		if code != 200 || staff["tenant"] != tenant || staff["moderate"] != true || staff["operator"] != false || staff["administer"] != false {
			http.Error(w, "who is it?", http.StatusUnauthorized)
			return
		}
		m.from = append(m.from, r.URL.Query().Get("from"))
		days := []map[string]any{}
		for day, n := range m.days[tenant] {
			if day >= r.URL.Query().Get("from") {
				days = append(days, map[string]any{"day": day, "events": n, "bytes": n * 10, "active": 1})
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"totals": map[string]any{"events": 1, "bytes": m.stored[tenant], "file_bytes": 7}, "days": days,
		})
	}))
	u.t.Cleanup(m.Close)

	return m
}

func (m *messages) sampler() *cmd.Sampler {
	var tok ref.String
	m.u.NoError(tok.UnmarshalText([]byte(directoryToken)))
	c := m.u.c
	c.Directory = cmd.DirectoryConfig{Addr: "unused", Tokens: []ref.String{tok}}
	c.Usage = cmd.UsageConfig{MessageServer: m.URL}
	s, err := m.u.s.Sampler(c)
	m.u.NoError(err)
	m.u.NotNil(s)

	return s
}

func TestATenantFarOverIsReadOnlyUntilItIsNot(t *testing.T) {
	u := setup(t)
	d, m := u.directory(), u.messages()
	s := m.sampler()
	usage := app.NewUsageServiceClient(u.conn)
	ctx := as(t, "@acme/admin")
	b, err := u.app.Board().Add(ctx, app.BoardAddRequest_builder{Alias: "blog"}.Build())
	u.NoError(err)

	quota := func(n int64) *app.Quotas { return app.Quotas_builder{MonthEvents: &n}.Build() }
	p := u.plan(app.PlanAddRequest_builder{Alias: "small", Enforce: true, Quotas: quota(100)})
	u.assign(u.acme, p)

	today := time.Now().UTC().Format(time.DateOnly)
	first := today[:8] + "01"
	acme := u.acme.String()
	restricted := func() string {
		_, v := d.get("GetBoard", `{"id":"`+str(b.GetId())+`"}`)
		return v["restricted"].(string)
	}
	// changed is whether the message server is told to ask again.
	since := ""
	mark := func() {
		time.Sleep(5 * time.Millisecond)
		since = time.Now().UTC().Format(time.RFC3339Nano)
	}
	changed := func() bool {
		_, v := d.get("GetChanges", `{"since":"`+since+`"}`)
		for _, id := range v["tenants"].([]any) {
			if id == acme {
				return true
			}
		}
		return false
	}
	stands := func() *app.TenantUsage {
		v, err := usage.Get(ctx, &app.UsageGetRequest{})
		u.NoError(err)
		return v
	}

	m.days[acme] = map[string]int64{today: 101}
	m.stored[acme] = 5000
	mark()
	u.NoError(s.Pass(t.Context()))
	v := stands()
	u.Equal(app.Standing_STANDING_OVER, v.GetStanding())
	u.False(v.GetRestricted(), "over is a matter of telling")
	u.EqualValues(101, v.GetMonthEvents().GetUsed())
	u.EqualValues(5000, v.GetStoredBytes().GetUsed())
	u.EqualValues(7, v.GetFileBytes().GetUsed())
	u.EqualValues(1, v.GetBoards().GetUsed())
	u.Len(v.GetDays(), 1)
	u.True(v.HasDateSampled())
	u.Empty(restricted())
	u.True(changed())

	// Nothing new is nothing written, or every tenant would be read anew each time.
	mark()
	u.NoError(s.Pass(t.Context()))
	u.False(changed())

	m.days[acme] = map[string]int64{today: 100, first: 50}
	if today == first {
		m.days[acme] = map[string]int64{today: 150}
	}
	u.NoError(s.Pass(t.Context()))
	u.True(stands().GetRestricted())
	u.Equal("quota", restricted())
	u.True(changed())
	_, t1 := d.get("GetTenant", `{"id":"`+acme+`"}`)
	u.Equal("quota", t1["restricted"])

	// A plan that is raised holds at once, and the message server hears of it.
	mark()
	u.False(changed())
	_, err = u.s.Ungated.Plan().Patch(context.Background(), app.PlanPatchRequest_builder{Ref: app.PlanById(p.GetId()), Quotas: quota(10_000), DateUpdatedForce: new(true)}.Build())
	u.NoError(err)
	u.Empty(restricted())
	u.True(changed())

	// As does what the tenant alone is given.
	u.assign(u.acme, p, func(r *app.TenantPlanAssignRequest) { r.SetOverrides(quota(10)) })
	u.Equal("quota", restricted())
	mark()
	u.assign(u.acme, p, func(r *app.TenantPlanAssignRequest) { r.SetOverrides(quota(10)); r.SetExempt(true) })
	u.Empty(restricted())
	u.True(changed())
	u.Equal(app.Standing_STANDING_FAR_OVER, stands().GetStanding())
	u.True(stands().GetOverrides().HasMonthEvents())
	u.False(stands().GetOverrides().HasBoards(), "what is the plan's is not said to be the tenant's")

	list, err := usage.List(ctx, &app.UsageListRequest{})
	u.NoError(err)
	u.EqualValues(2, list.GetTotal())
	u.Equal("acme", list.GetItems()[0].GetTenantAlias(), "the furthest over first")
	out, err := usage.Export(ctx, app.UsageExportRequest_builder{Month: today[:7]}.Build())
	u.NoError(err)
	u.Len(out.GetRows(), 2)
	u.EqualValues(150, out.GetRows()[0].GetEvents())
	u.Equal("small", out.GetRows()[0].GetPlanAlias())
	u.EqualValues(5000, out.GetRows()[0].GetStoredBytesPeak())
	_, err = usage.Export(ctx, app.UsageExportRequest_builder{Month: "soon"}.Build())
	u.code(codes.InvalidArgument, err)
}

func TestWhatWasReadStays(t *testing.T) {
	u := setup(t)
	m := u.messages()
	s := m.sampler()
	usage := app.NewUsageServiceClient(u.conn)
	acme := u.acme.String()
	day := func(ago int) string { return time.Now().UTC().AddDate(0, 0, -ago).Format(time.DateOnly) }
	days := func() map[string]int64 {
		v, err := usage.Get(as(t, "@acme/admin"), &app.UsageGetRequest{})
		u.NoError(err)
		o := map[string]int64{}
		for _, d := range v.GetDays() {
			o[d.GetDay()] = d.GetEvents()
		}
		return o
	}

	m.days[acme] = map[string]int64{day(0): 1, day(1): 2, day(60): 3, day(100): 4}
	u.NoError(s.Pass(t.Context()))
	u.Equal(map[string]int64{day(0): 1, day(1): 2, day(60): 3}, days(), "the first time, all of a chart")
	u.Equal(day(89), m.from[0])

	// The message server was put back to a day ago, and forgot.
	m.from = nil
	m.days[acme] = map[string]int64{day(1): 1}
	u.NoError(s.Pass(t.Context()))
	u.Equal(map[string]int64{day(0): 1, day(1): 1, day(60): 3}, days())
	u.Greater(m.from[0], day(32))

	// It is away: said, and nothing is changed.
	m.down = true
	u.Error(s.Pass(t.Context()))
	u.Equal(map[string]int64{day(0): 1, day(1): 1, day(60): 3}, days())
}

func TestNobodyToAsk(t *testing.T) {
	u := setup(t)
	s, err := u.s.Sampler(u.c)
	u.NoError(err)
	u.Nil(s)
}
