package cmd_test

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lesomnus/xli/cfg/ref"
	metrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/timestamppb"

	levyanv1 "github.com/lesomnus/levyan/api/levyan/v1"

	"github.com/lesomnus/payday/auth"
	"github.com/lesomnus/payday/config"
	"github.com/lesomnus/payday/pdid"
	"github.com/lesomnus/payday/pdpb"
	"github.com/lesomnus/payday/pdtest"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/billing"
	"github.com/lesomnus/flux/control/cli"
	"github.com/lesomnus/flux/control/cmd"
)

// biller is a levyan that remembers what it was told, and grants what it is asked to.
type biller struct {
	levyanv1.UnimplementedWorkspaceServiceServer
	levyanv1.UnimplementedMeteringServiceServer
	levyanv1.UnimplementedBillingServiceServer
	metrics.UnimplementedMetricsServiceServer
	pdpb.UnimplementedGrantServiceServer

	mu       sync.Mutex
	calls    []string
	points   []string
	readings map[string]int64
	grants   map[string]*pdpb.EntitlementGrant
	wake     chan *pdpb.EntitlementGrant
	down     bool
}

func (b *biller) call(what, workspace string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.down {
		return status.Error(codes.Unavailable, "away")
	}
	b.calls = append(b.calls, what+" "+workspace)

	return nil
}

func (b *biller) Arrive(_ context.Context, r *levyanv1.ArriveRequest) (*levyanv1.ArriveResponse, error) {
	return &levyanv1.ArriveResponse{}, b.call("arrive", r.GetWorkspace())
}

func (b *biller) Close(_ context.Context, r *levyanv1.CloseRequest) (*levyanv1.CloseResponse, error) {
	return &levyanv1.CloseResponse{}, b.call("close", r.GetWorkspace())
}

func (b *biller) Restore(_ context.Context, r *levyanv1.RestoreRequest) (*levyanv1.RestoreResponse, error) {
	return &levyanv1.RestoreResponse{}, b.call("restore", r.GetWorkspace())
}

func (b *biller) GetPayer(context.Context, *levyanv1.GetPayerRequest) (*levyanv1.GetPayerResponse, error) {
	return levyanv1.GetPayerResponse_builder{Payer: levyanv1.Payer_builder{
		Dunning: []*levyanv1.Dunning{levyanv1.Dunning_builder{DateFailed: timestamppb.Now()}.Build()},
	}.Build()}.Build(), nil
}

func (b *biller) Record(_ context.Context, r *levyanv1.RecordRequest) (*levyanv1.RecordResponse, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	o := levyanv1.RecordResponse_builder{}
	for _, v := range r.GetReadings() {
		b.readings[v.GetWorkspace()+" "+v.GetMeter()+" "+v.GetUnit()] = v.GetValue()
		o.Results = append(o.Results, levyanv1.Recorded_builder{Outcome: levyanv1.Outcome_OUTCOME_KEPT}.Build())
	}

	return o.Build(), nil
}

func (b *biller) Export(_ context.Context, r *metrics.ExportMetricsServiceRequest) (*metrics.ExportMetricsServiceResponse, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	m := r.ResourceMetrics[0].ScopeMetrics[0].Metrics[0]
	for _, p := range m.GetSum().DataPoints {
		b.points = append(b.points, fmt.Sprintf("%s %s %s %d", m.Name, p.Attributes[0].Value.GetStringValue(), time.Unix(0, int64(p.TimeUnixNano)).UTC().Format("2006-01"), p.GetAsInt()))
	}

	return &metrics.ExportMetricsServiceResponse{}, nil
}

func (b *biller) GetUsage(_ context.Context, r *levyanv1.GetUsageRequest) (*levyanv1.GetUsageResponse, error) {
	if err := b.call("usage", r.GetWorkspace()); err != nil {
		return nil, err
	}

	return levyanv1.GetUsageResponse_builder{Usage: levyanv1.Usage_builder{
		Plan: levyanv1.Plan_builder{Alias: "pro"}.Build(), Currency: "KRW", Total: 1200, Period: levyanv1.Period_builder{Zone: "Asia/Seoul"}.Build(),
		Lines: []*levyanv1.Line{levyanv1.Line_builder{Meter: billing.MeterEvents, Usage: "12", Amount: "1200"}.Build()},
	}.Build()}.Build(), nil
}

func (b *biller) ListStatements(context.Context, *levyanv1.ListStatementsRequest) (*levyanv1.ListStatementsResponse, error) {
	return levyanv1.ListStatementsResponse_builder{Statements: []*levyanv1.Statement{levyanv1.Statement_builder{Id: "s1", Total: 900}.Build()}}.Build(), nil
}

func (b *biller) List(_ context.Context, r *pdpb.GrantListRequest) (*pdpb.GrantListResponse, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	o := pdpb.GrantListResponse_builder{}
	for _, v := range b.grants {
		if len(r.GetTenantId()) == 0 || string(r.GetTenantId()) == string(v.GetTenantId()) {
			o.Items = append(o.Items, v)
		}
	}

	return o.Build(), nil
}

func (b *biller) Watch(_ *pdpb.GrantWatchRequest, s pdpb.GrantService_WatchServer) error {
	if err := s.Send(pdpb.GrantWatchResponse_builder{Ready: &pdpb.GrantWatchReady{}}.Build()); err != nil {
		return err
	}
	for {
		select {
		case <-s.Context().Done():
			return nil
		case g := <-b.wake:
			if err := s.Send(pdpb.GrantWatchResponse_builder{Grant: g}.Build()); err != nil {
				return err
			}
		}
	}
}

// grant gives a tenant a key, on or up to a limit, for an hour, or ends it.
func (b *biller) grant(tenant pdid.Id, key string, limit int64, ended bool) *pdpb.EntitlementGrant {
	b.mu.Lock()
	defer b.mu.Unlock()
	at := tenant.String() + key
	id, version := pdid.New(200).Bytes(), uint64(1)
	if v := b.grants[at]; v != nil {
		id, version = v.GetId(), v.GetVersion()+1
	}
	g := pdpb.EntitlementGrant_builder{Id: id, TenantId: tenant.Bytes(), Key: key, Version: version,
		DateEffective: timestamppb.New(time.Now().Add(-time.Hour)), DateExpired: timestamppb.New(time.Now().Add(time.Hour))}.Build()
	if limit > 0 {
		g.SetLimit(limit)
	} else {
		g.SetOn(true)
	}
	if ended {
		g.SetDateExpired(timestamppb.Now())
	}
	b.grants[at] = g

	return g
}

func (b *biller) count(call string) (n int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, v := range b.calls {
		if strings.HasPrefix(v, call+" ") {
			n++
		}
	}

	return n
}

// messages is a message server with what each tenant used, by the day.
type messages struct {
	directory *directory
	bytes     map[string]int64
	days      map[string]map[string]int64
	down      bool
}

func (m *messages) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if m.down {
		http.Error(w, "away", http.StatusBadGateway)
		return
	}
	tenant := strings.Split(r.URL.Path, "/")[4]
	// It asks the directory who this is, as the message server would.
	code, staff := m.directory.get("GetStaff", fmt.Sprintf(`{"pass":%q}`, strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")))
	if code != 200 || staff["tenant"] != tenant || staff["moderate"] != true || staff["operator"] != false || staff["administer"] != false {
		http.Error(w, "who is it?", http.StatusUnauthorized)
		return
	}
	days := []map[string]any{}
	for day, n := range m.days[tenant] {
		if day >= r.URL.Query().Get("from") {
			days = append(days, map[string]any{"day": day, "events": n})
		}
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"totals": map[string]any{"bytes": m.bytes[tenant], "file_bytes": 7}, "days": days})
}

func secret(t *testing.T, v string) (r ref.String) {
	if err := r.UnmarshalText([]byte(v)); err != nil {
		t.Fatal(err)
	}
	return r
}

// billed is a control plane whose tenants a levyan bills.
func billed(t *testing.T, policy ...*cmd.Policy) (*up, *biller, *messages) {
	x := pdtest.NewX(t)
	b := &biller{readings: map[string]int64{}, grants: map[string]*pdpb.EntitlementGrant{}, wake: make(chan *pdpb.EntitlementGrant)}
	g := grpc.NewServer(grpc.UnaryInterceptor(func(ctx context.Context, req any, _ *grpc.UnaryServerInfo, next grpc.UnaryHandler) (any, error) {
		if md, _ := metadata.FromIncomingContext(ctx); cmp.Or(md.Get("authorization")...) != "Bearer lvk_test" {
			return nil, status.Error(codes.Unauthenticated, "who?")
		}
		return next(ctx, req)
	}))
	levyanv1.RegisterWorkspaceServiceServer(g, b)
	levyanv1.RegisterMeteringServiceServer(g, b)
	levyanv1.RegisterBillingServiceServer(g, b)
	metrics.RegisterMetricsServiceServer(g, b)
	pdpb.RegisterGrantServiceServer(g, b)
	l, err := net.Listen("tcp", "127.0.0.1:0")
	x.NoError(err)
	go func() { _ = g.Serve(l) }()
	t.Cleanup(g.Stop)

	m := &messages{bytes: map[string]int64{}, days: map[string]map[string]int64{}}
	h := httptest.NewServer(m)
	t.Cleanup(h.Close)

	c := cmd.Config{Watch: config.WatchConfig{Broker: config.BrokerMemory}}
	c.Db.Driver, c.Db.Dsn = pdtest.DB(t)
	c.Directory = cmd.DirectoryConfig{Addr: "unused", Tokens: []ref.String{secret(t, directoryToken)}}
	c.Billing = cmd.BillingConfig{Levyan: cmd.LevyanConfig{Addr: l.Addr().String(), Insecure: true, Key: secret(t, "lvk_test")}, MessageServer: h.URL}
	s, err := cmd.Build(t.Context(), c)
	x.NoError(err)
	t.Cleanup(func() { s.Close() })
	x.NoError(cli.Migrate(t.Context(), s))

	u := &up{X: x, t: t, c: c, s: s}
	u.acme, u.beta = u.tenant("acme"), u.tenant("beta")
	s.Auth = auth.PlainInProcess()
	for _, p := range policy {
		s.Policy = p
	}
	served, err := s.Grpc(t.Context(), c, pdtest.Logging(t))
	x.NoError(err)
	u.conn = pdtest.Serve(t, served)
	u.app = app.NewClient(u.conn)
	m.directory = u.directory()

	return u, b, m
}

func (u *up) board(alias string, f *app.Features, m *app.Moderation) (*app.Board, error) {
	return u.app.Board().Add(as(u.t, "@acme/admin"), app.BoardAddRequest_builder{Alias: alias, Features: f, Moderation: m}.Build())
}

func TestABoardTurnsOnWhatIsGranted(t *testing.T) {
	u, b, _ := billed(t)
	all := app.Features_builder{Files: true, Search: true}.Build()
	hold := app.Moderation_builder{Mode: app.ModerationMode_MODERATION_MODE_HOLD_ALL}.Build()

	// Until levyan knows of the tenant there is everything.
	before, err := u.board("before", all, hold)
	u.NoError(err)

	b.grant(u.acme, billing.Files, 0, false)
	u.NoError(u.s.Levyan.Pass(t.Context()))
	_, err = u.board("a", app.Features_builder{Files: true}.Build(), nil)
	u.NoError(err)
	_, err = u.board("b", all, nil)
	u.code(codes.FailedPrecondition, err)
	u.ErrorContains(err, "does not include search")
	_, err = u.board("c", nil, hold)
	u.code(codes.FailedPrecondition, err)

	// What was on before does not stand in the way of another change, and the message
	// server is told that it is off. What waits goes on waiting.
	_, err = u.app.Board().Update(as(t, "@acme/admin"), app.BoardUpdateRequest_builder{
		Ref: app.BoardById(before.GetId()), Features: app.Features_builder{Files: true, Search: true, RoomList: true}.Build(),
		Moderation: app.Moderation_builder{Mode: app.ModerationMode_MODERATION_MODE_HOLD_LINKS}.Build(),
	}.Build())
	u.NoError(err)
	_, v := u.directory().get("GetBoard", `{"id":"`+str(before.GetId())+`"}`)
	u.Equal(map[string]any{"typing": false, "presence": false, "roomList": true, "files": true, "search": false, "notifications": false}, v["features"])
	u.Equal("hold_links", v["moderation"].(map[string]any)["mode"])
	u.Equal(false, v["webhooks"])
	u.Equal("", v["restricted"])
}

func TestWhatNobodyPaysFor(t *testing.T) {
	u, b, _ := billed(t)
	d := u.directory()
	b.grant(u.acme, billing.Files, 0, false)
	b.grant(u.acme, billing.Search, 0, false)
	u.NoError(u.s.Levyan.Pass(t.Context()))
	blog, err := u.board("blog", app.Features_builder{Files: true}.Build(), nil)
	u.NoError(err)
	board := func() map[string]any {
		_, v := d.get("GetBoard", `{"id":"`+str(blog.GetId())+`"}`)
		return v
	}

	// The follower hears of a grant, and the message server of the tenant.
	ctx, stop := context.WithCancel(t.Context())
	done := make(chan error)
	for _, v := range u.s.Spin {
		if f, ok := v.(interface {
			SpinName() string
			Spin(context.Context) error
		}); ok && f.SpinName() == "payday.entitle.follow" {
			go func() { done <- f.Spin(ctx) }()
		}
	}
	defer func() { stop(); <-done }()
	changed := func(since time.Time) bool {
		_, v := d.get("GetChanges", `{"since":"`+since.UTC().Format(time.RFC3339Nano)+`"}`)
		return strings.Contains(fmt.Sprint(v["tenants"]), u.acme.String())
	}
	give := func(key string, ended bool) {
		since := time.Now()
		b.wake <- b.grant(u.acme, key, 0, ended)
		u.Eventually(func() bool { return changed(since) }, 5*time.Second, 10*time.Millisecond)
	}

	give(billing.Restricted, false)
	v := board()
	u.Equal("", v["restricted"], "messages go on")
	u.Equal(false, v["features"].(map[string]any)["files"])
	_, err = u.board("more", nil, nil)
	u.code(codes.FailedPrecondition, err)
	_, err = u.app.Board().Update(as(t, "@acme/admin"), app.BoardUpdateRequest_builder{Ref: app.BoardById(blog.GetId()), Features: app.Features_builder{Files: true, Search: true}.Build()}.Build())
	u.code(codes.FailedPrecondition, err)
	_, err = u.app.Board().Update(as(t, "@acme/admin"), app.BoardUpdateRequest_builder{Ref: app.BoardById(blog.GetId()), Name: new("Blog")}.Build())
	u.NoError(err)

	give(billing.Readonly, false)
	u.Equal("billing", board()["restricted"])
	_, tenant := d.get("GetTenant", `{"id":"`+u.acme.String()+`"}`)
	u.Equal("billing", tenant["restricted"])

	give(billing.Readonly, true)
	give(billing.Restricted, true)
	u.Equal("", board()["restricted"])
	u.Equal(true, board()["features"].(map[string]any)["files"])
	_, err = u.board("more", nil, nil)
	u.NoError(err)
	u.False(changed(time.Now().Add(time.Millisecond)))
}

func TestWhatATenantUsesIsReported(t *testing.T) {
	u, b, m := billed(t)
	acme := u.acme.String()
	now := time.Now().UTC()
	month := now.Format("2006-01")
	m.days[acme] = map[string]int64{month + "-01": 5, now.AddDate(0, -1, 0).Format("2006-01") + "-01": 9}
	m.bytes[acme] = 100
	_, err := u.board("blog", nil, nil)
	u.NoError(err)

	u.NoError(u.s.Levyan.Pass(t.Context()))
	u.Equal(2, b.count("arrive"))
	u.Contains(b.points, "flux.events "+acme+" "+month+" 5")
	u.NotContains(strings.Join(b.points, "\n"), " 9", "of before there was a bill")
	u.EqualValues(100, b.readings[acme+" flux.event_bytes By"])
	u.EqualValues(7, b.readings[acme+" flux.file_bytes By"])
	u.EqualValues(1, b.readings[acme+" flux.boards {board}"])

	// Nothing new is nothing sent.
	n := len(b.points)
	u.NoError(u.s.Levyan.Pass(t.Context()))
	u.Len(b.points, n)
	u.Equal(2, b.count("arrive"))

	// The message server is away, and then levyan: said, and made up for later.
	m.days[acme][month+"-01"] = 8
	m.down = true
	u.ErrorContains(u.s.Levyan.Pass(t.Context()), "the message server failed for 2 tenants")
	m.down = false
	u.NoError(u.s.Levyan.Pass(t.Context()))
	u.Contains(b.points, "flux.events "+acme+" "+month+" 8")

	// A tenant that closes is told of once, and once when it is open again.
	_, err = u.s.Ungated.Tenant().Close(context.Background(), app.TenantCloseRequest_builder{Ref: tref(u.acme)}.Build())
	u.NoError(err)
	b.down = true
	u.ErrorContains(u.s.Levyan.Pass(t.Context()), "close")
	b.down = false
	u.NoError(u.s.Levyan.Pass(t.Context()))
	u.NoError(u.s.Levyan.Pass(t.Context()))
	u.Equal(1, b.count("close"))
	_, err = u.s.Ungated.Tenant().Reopen(context.Background(), app.TenantReopenRequest_builder{Ref: tref(u.acme)}.Build())
	u.NoError(err)
	u.NoError(u.s.Levyan.Pass(t.Context()))
	u.NoError(u.s.Levyan.Pass(t.Context()))
	u.Equal(1, b.count("restore"))
}

func TestTheEndOfAMonth(t *testing.T) {
	u, b, m := billed(t)
	acme := u.acme.String()
	at := time.Now().UTC().AddDate(1, 0, 0)
	at = time.Date(at.Year(), 4, 30, 23, 58, 0, 0, time.UTC)
	u.s.Levyan.Now = func() time.Time { return at }
	april, may := at.Format("2006-01"), at.AddDate(0, 0, 1).Format("2006-01")

	m.days[acme] = map[string]int64{april + "-30": 5}
	u.NoError(u.s.Levyan.Pass(t.Context()))
	m.days[acme] = map[string]int64{april + "-30": 7, may + "-01": 1}
	at = at.Add(4 * time.Minute)
	u.NoError(u.s.Levyan.Pass(t.Context()))
	u.NotContains(b.points, "flux.events "+acme+" "+april+" 7", "the message server may not have counted the last of it")
	at = at.Add(4 * time.Minute)
	u.NoError(u.s.Levyan.Pass(t.Context()))
	u.NoError(u.s.Levyan.Pass(t.Context()))
	of := []string{}
	for _, p := range b.points {
		if strings.Contains(p, acme) {
			of = append(of, strings.TrimPrefix(p, "flux.events "+acme+" "))
		}
	}
	u.Equal([]string{april + " 5", may + " 1", april + " 7"}, of)
}

func TestABillIsReadByWhoeverItIsOf(t *testing.T) {
	u, b, m := billed(t, &cmd.Policy{People: customers{}})
	m.days[u.acme.String()] = map[string]int64{time.Now().UTC().Format(time.DateOnly): 85}
	b.grant(u.acme, billing.QuotaEvents, 100, false)
	u.NoError(u.s.Levyan.Pass(t.Context()))
	bills := app.NewBillingServiceClient(u.conn)
	ctx := as(t, "@acme/admin")

	v, err := bills.Get(ctx, app.BillingGetRequest_builder{Bill: true}.Build())
	u.NoError(err)
	u.True(v.GetEnabled())
	u.True(v.GetReachable())
	u.Equal("pro", v.GetPlanName(), "its alias, for want of a name")
	u.EqualValues(85, v.GetStanding().GetMonthEvents().GetUsed())
	u.EqualValues(100, v.GetStanding().GetMonthEvents().GetQuota())
	u.False(v.GetStanding().GetBoards().HasQuota())
	u.False(v.GetStanding().GetFeatures().GetFiles())
	u.EqualValues(1200, v.GetCurrent().GetTotal())
	u.Equal("12", v.GetCurrent().GetLines()[0].GetUsage())
	u.Equal("s1", v.GetStatements()[0].GetId())
	u.Len(v.GetOverdue(), 1)

	b.down = true
	v, err = bills.Get(ctx, app.BillingGetRequest_builder{Bill: true}.Build())
	u.NoError(err)
	u.False(v.GetReachable())
	u.EqualValues(85, v.GetStanding().GetMonthEvents().GetUsed())

	_, err = bills.Get(ctx, app.BillingGetRequest_builder{Tenant: u.beta.Bytes()}.Build())
	u.code(codes.NotFound, err)
	_, err = bills.List(ctx, &app.BillingListRequest{})
	u.code(codes.PermissionDenied, err)
}

func TestThoseWhoNeedALookComeFirst(t *testing.T) {
	u, b, m := billed(t)
	m.days[u.acme.String()] = map[string]int64{time.Now().UTC().Format(time.DateOnly): 200}
	b.grant(u.acme, billing.QuotaEvents, 100, false)
	b.grant(u.beta, billing.Readonly, 0, false)
	u.NoError(u.s.Levyan.Pass(t.Context()))
	bills := app.NewBillingServiceClient(u.conn)

	v, err := bills.List(as(t, "@acme/admin"), &app.BillingListRequest{})
	u.NoError(err)
	u.EqualValues(2, v.GetTotal())
	u.Equal([]string{"beta", "acme"}, []string{v.GetItems()[0].GetTenantAlias(), v.GetItems()[1].GetTenantAlias()})
}

func TestWithoutLevyanNobodyIsBilled(t *testing.T) {
	u := setup(t)
	u.Nil(u.s.Levyan)
	_, err := u.board("a", app.Features_builder{Files: true, Search: true}.Build(), nil)
	u.NoError(err)
	v, err := app.NewBillingServiceClient(u.conn).Get(as(t, "@acme/admin"), &app.BillingGetRequest{})
	u.NoError(err)
	u.False(v.GetEnabled())
	_, d := u.directory().get("GetTenant", `{"id":"`+u.acme.String()+`"}`)
	u.Equal(true, d["webhooks"])
}
