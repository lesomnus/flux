package cmd

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/lesomnus/otx/log"
	"github.com/lesomnus/xli/cfg/ref"
	"github.com/protobuf-orm/ent/dialect"
	metrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	common "go.opentelemetry.io/proto/otlp/common/v1"
	metric "go.opentelemetry.io/proto/otlp/metrics/v1"
	resource "go.opentelemetry.io/proto/otlp/resource/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/keepalive"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/timestamppb"
	"uuid"

	levyanv1 "github.com/lesomnus/levyan/api/levyan/v1"

	"github.com/lesomnus/payday/audit"
	"github.com/lesomnus/payday/entitle"
	"github.com/lesomnus/payday/meter"
	"github.com/lesomnus/payday/pdid"
	"github.com/lesomnus/payday/pdpb"
	"github.com/lesomnus/payday/spin"

	"github.com/lesomnus/flux/control/billing"
	"github.com/lesomnus/flux/control/internal/ent"
	entboard "github.com/lesomnus/flux/control/internal/ent/board"
	"github.com/lesomnus/flux/control/server/pd"
)

const (
	defaultBillingInterval = 5 * time.Minute
	// billingCalls is how many tenants are seen to at once, since each has the message
	// server read the row of every room of the tenant.
	billingCalls   = 4
	billingTimeout = 10 * time.Second
	// billingGiveUp is how many tenants in a row fail before a pass leaves the one that
	// failed them alone, the message server or levyan, until the next.
	billingGiveUp = 10
	// stockRounds is how many passes there are at least between two readings of what is
	// stored: an hour of them, for a tenant whose readings change.
	stockRounds = 12
	// stockRest is the most between two, changed or not. levyan takes a reading to hold
	// for 36 hours.
	stockRest = 12 * time.Hour
	// monthRest is how long after midnight the last events of a month are in the message
	// server's count, which it writes every 10 s.
	monthRest = 5 * time.Minute

	maxUsageReply = 16 << 20
)

// BillingConfig is who bills the tenants, and how what they use is learnt.
type BillingConfig struct {
	Levyan LevyanConfig `yaml:"levyan"`
	// MessageServer is how this process reaches the message server. Empty is
	// console.message_server, which is how a browser does.
	MessageServer string `yaml:"message_server"`
	// Interval is how long to rest between two rounds of all tenants; 5 minutes when 0.
	Interval time.Duration `yaml:"interval"`
}

// LevyanConfig is a levyan, of which this flux is the product `flux`.
type LevyanConfig struct {
	// Addr is its gRPC listener, host:port. Empty is that nobody is billed and that
	// everything is allowed.
	Addr     string `yaml:"addr"`
	Insecure bool   `yaml:"insecure"`
	// Ca is the PEM of the roots to trust in place of the system's.
	Ca ref.String `yaml:"ca"`
	// Key is the product's service key (`lvk_`).
	Key ref.String `yaml:"key"`
}

func (c LevyanConfig) dial() (*grpc.ClientConn, error) {
	key, err := c.Key.Value()
	if err != nil {
		return nil, fmt.Errorf("billing.levyan.key: %w", err)
	}
	if key = strings.TrimSpace(key); !strings.HasPrefix(key, "lvk_") {
		return nil, errors.New("billing.levyan.key: a service key of the product at levyan (lvk_…)")
	}
	creds := insecure.NewCredentials()
	if !c.Insecure {
		t := &tls.Config{MinVersion: tls.VersionTLS12}
		ca, err := c.Ca.Value()
		if err != nil {
			return nil, fmt.Errorf("billing.levyan.ca: %w", err)
		}
		if ca != "" {
			t.RootCAs = x509.NewCertPool()
			if !t.RootCAs.AppendCertsFromPEM([]byte(ca)) {
				return nil, errors.New("billing.levyan.ca: no certificate in it")
			}
		}
		creds = credentials.NewTLS(t)
	}

	return grpc.NewClient(c.Addr, grpc.WithTransportCredentials(creds),
		grpc.WithPerRPCCredentials(serviceKey{key, !c.Insecure}),
		// The stream of grants is quiet for days.
		grpc.WithKeepaliveParams(keepalive.ClientParameters{Time: 5 * time.Minute, Timeout: 20 * time.Second}))
}

type serviceKey struct {
	key    string
	secure bool
}

func (k serviceKey) GetRequestMetadata(context.Context, ...string) (map[string]string, error) {
	return map[string]string{"authorization": "Bearer " + k.key}, nil
}

func (k serviceKey) RequireTransportSecurity() bool { return k.secure }

// Levyan tells levyan what every tenant uses, and that it came and went; and reads from
// it what a tenant is to pay. What it grants comes by the follower.
type Levyan struct {
	conn       *grpc.ClientConn
	workspaces levyanv1.WorkspaceServiceClient
	readings   levyanv1.MeteringServiceClient
	bills      levyanv1.BillingServiceClient
	flows      metrics.MetricsServiceClient
	follower   entitle.Follower

	db       *ent.Client
	at       string
	pass     *passes
	client   *http.Client
	interval time.Duration
	// Now is the clock, for a test that ends a month.
	Now func() time.Time

	mu    sync.Mutex // of what is below, and of writing: SQLite has one writer
	told  map[uuid.UUID]*told
	noted string
}

// told is what levyan was sent of a tenant by this process. One that forgot, having
// started anew, sends it again, and levyan counts nothing twice.
type told struct {
	month  string // whose events were sent last, and how many
	events int64
	// final is the month whose last events were sent.
	final string

	stocks     [3]int64
	dateStocks time.Time
}

// NewLevyan is nil where nobody bills.
func NewLevyan(c Config, db *ent.Client, drv dialect.Driver, contents audit.Contents) (*Levyan, error) {
	b := c.Billing
	if b.Levyan.Addr == "" {
		return nil, nil
	}
	at := b.MessageServer
	if at == "" {
		at = c.Console.MessageServer
	}
	if at == "" {
		return nil, errors.New("billing.message_server: whom to ask what the tenants use")
	}
	if _, err := webUrl("billing.message_server", at); err != nil {
		return nil, err
	}
	if c.Directory.Addr == "" {
		return nil, errors.New("billing: takes the directory, by which the message server knows this process")
	}
	tokens, err := c.Directory.tokens()
	if err != nil {
		return nil, err
	}
	interval := b.Interval
	switch {
	case interval == 0:
		interval = defaultBillingInterval
	case interval < time.Second:
		return nil, errors.New("billing.interval: a second at least")
	}
	conn, err := b.Levyan.dial()
	if err != nil {
		return nil, err
	}

	return &Levyan{
		conn:       conn,
		workspaces: levyanv1.NewWorkspaceServiceClient(conn),
		readings:   levyanv1.NewMeteringServiceClient(conn),
		bills:      levyanv1.NewBillingServiceClient(conn),
		flows:      metrics.NewMetricsServiceClient(conn),
		follower:   entitle.Follower{Source: pdpb.NewGrantServiceClient(conn), Copy: pd.EntitlementCopy(drv, contents)},
		db:         db, at: strings.TrimRight(at, "/"), pass: newPasses(tokens), interval: interval,
		client: &http.Client{Timeout: billingTimeout}, Now: time.Now,
		told:   map[uuid.UUID]*told{},
	}, nil
}

func (l *Levyan) Close() error {
	if l == nil {
		return nil
	}

	return l.conn.Close()
}

// Spin reports until ctx ends, in the one process that holds the lease.
func (l *Levyan) Spin(ctx context.Context) error {
	return spin.Every(l.interval, spin.Tolerate("flux: usage for levyan", l.Pass))(ctx)
}

func (l *Levyan) SpinName() string { return "flux.billing" }

// breaker leaves somebody alone who failed many times in a row.
type breaker struct {
	name   string
	failed int
	row    int
	last   error
}

func (b *breaker) open() bool { return b.row >= billingGiveUp }

func (b *breaker) saw(err error) {
	if err == nil {
		b.row = 0
		return
	}
	b.failed, b.row, b.last = b.failed+1, b.row+1, err
}

func (b *breaker) err() error {
	if b.failed == 0 {
		return nil
	}

	return fmt.Errorf("%s failed for %d tenants, the last: %w", b.name, b.failed, b.last)
}

// Pass sees to every tenant once. What fails is left as it was, and the next pass says
// all of it: a count is of the whole month, and not of what is new.
func (l *Levyan) Pass(ctx context.Context) error {
	tenants, err := l.db.Tenant.Query().All(ctx)
	if err != nil {
		return err
	}
	rows, err := l.db.TenantUsage.Query().All(ctx)
	if err != nil {
		return err
	}
	of := make(map[uuid.UUID]*ent.TenantUsage, len(rows))
	for _, v := range rows {
		of[v.TenantId] = v
	}

	server, levyan := &breaker{name: "the message server"}, &breaker{name: "levyan"}
	// try runs f unless b has failed too often.
	try := func(b *breaker, f func() error) bool {
		l.mu.Lock()
		open := b.open()
		l.mu.Unlock()
		if open || ctx.Err() != nil {
			return false
		}
		err := f()
		if ctx.Err() != nil {
			return false
		}
		l.mu.Lock()
		defer l.mu.Unlock()
		b.saw(err)

		return err == nil
	}

	var wg sync.WaitGroup
	slots := make(chan struct{}, billingCalls)
	for _, t := range tenants {
		slots <- struct{}{}
		wg.Go(func() {
			defer func() { <-slots }()
			row := of[t.Id]
			if t.DateClosed != nil {
				if row != nil && row.DateArrived != nil && !row.ToldClosed {
					try(levyan, func() error { return l.close(ctx, t, row) })
				}
				return
			}
			now := l.Now().UTC()
			var v *reading
			read := try(server, func() (err error) {
				v, row, err = l.read(ctx, t, row, now)
				return err
			})
			try(levyan, func() (err error) {
				if row, err = l.greet(ctx, t, row); err != nil || !read {
					return err
				}
				return l.report(ctx, t, row, v, now)
			})
		})
	}
	wg.Wait()

	return errors.Join(server.err(), levyan.err())
}

// greet tells levyan of a tenant that it has not heard of, or that is open again. Its
// grants are copied before they begin to decide, so that a new tenant is not without
// for a moment what it is to have.
func (l *Levyan) greet(ctx context.Context, t *ent.Tenant, row *ent.TenantUsage) (*ent.TenantUsage, error) {
	if row != nil && row.DateArrived != nil && !row.ToldClosed {
		return row, nil
	}
	ctx, stop := context.WithTimeout(ctx, billingTimeout)
	defer stop()

	if row == nil || row.DateArrived == nil {
		if _, err := l.workspaces.Arrive(ctx, levyanv1.ArriveRequest_builder{
			Workspace: t.Id.String(), DateCreated: timestamppb.New(t.DateCreated), Label: label(t),
		}.Build()); err != nil {
			return row, fmt.Errorf("arrive: %w", err)
		}
		if _, err := l.follower.Sync(ctx, pdid.Id(t.Id)); err != nil {
			return row, err
		}

		return l.write(ctx, t.Id, row, func(m *ent.TenantUsageMutation) { m.SetDateArrived(l.Now()) })
	}
	// That it is some minutes late changes nothing: levyan bills the time that a tenant
	// was closed when it is opened again.
	if _, err := l.workspaces.Restore(ctx, levyanv1.RestoreRequest_builder{Workspace: t.Id.String(), DateOccurred: timestamppb.Now()}.Build()); err != nil {
		return row, fmt.Errorf("restore: %w", err)
	}

	return l.write(ctx, t.Id, row, func(m *ent.TenantUsageMutation) { m.SetToldClosed(false) })
}

func label(t *ent.Tenant) string {
	if t.Name == "" || t.Name == t.Alias {
		return t.Alias
	}

	return t.Name + " (" + t.Alias + ")"
}

func (l *Levyan) close(ctx context.Context, t *ent.Tenant, row *ent.TenantUsage) error {
	ctx, stop := context.WithTimeout(ctx, billingTimeout)
	defer stop()
	if _, err := l.workspaces.Close(ctx, levyanv1.CloseRequest_builder{Workspace: t.Id.String(), DateOccurred: timestamppb.New(*t.DateClosed)}.Build()); err != nil {
		return fmt.Errorf("close: %w", err)
	}
	_, err := l.write(ctx, t.Id, row, func(m *ent.TenantUsageMutation) { m.SetToldClosed(true) })

	return err
}

func (l *Levyan) write(ctx context.Context, tenant uuid.UUID, row *ent.TenantUsage, set func(*ent.TenantUsageMutation)) (*ent.TenantUsage, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if row != nil {
		u := l.db.TenantUsage.UpdateOneId(row.Id).SetDateUpdated(now)
		set(u.Mutation())
		return u.Save(ctx)
	}
	c := l.db.TenantUsage.Create().SetId(pdid.New(pd.TenantUsageDomain).Uuid()).SetTenantId(tenant).
		SetMonth("").SetMonthEvents(0).SetEventBytes(0).SetFileBytes(0).SetToldClosed(false).SetDateCreated(now).SetDateUpdated(now)
	set(c.Mutation())

	return c.Save(ctx)
}

// reading is what the message server says of a tenant.
type reading struct {
	Totals struct {
		Bytes     int64 `json:"bytes"`
		FileBytes int64 `json:"file_bytes"`
	} `json:"totals"`
	Days []struct {
		Day    string `json:"day"`
		Events int64  `json:"events"`
	} `json:"days"`
}

// events are those of a month, `2026-12`.
func (r *reading) events(month string) (n int64) {
	for _, d := range r.Days {
		if strings.HasPrefix(d.Day, month) {
			n += d.Events
		}
	}

	return n
}

const monthOnly = "2006-01"

func monthOf(t time.Time) time.Time {
	return time.Date(t.Year(), t.Month(), 1, 0, 0, 0, 0, time.UTC)
}

// read asks what a tenant uses, of last month as well, and writes it down.
func (l *Levyan) read(ctx context.Context, t *ent.Tenant, row *ent.TenantUsage, now time.Time) (*reading, *ent.TenantUsage, error) {
	at := l.at + "/v1/admin/tenants/" + t.Id.String() + "/usage?" + url.Values{
		"from": {monthOf(now).AddDate(0, -1, 0).Format(time.DateOnly)}, "to": {now.Format(time.DateOnly)},
	}.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, at, nil)
	if err != nil {
		return nil, row, err
	}
	// Of the tenant alone, and to read: it does nothing else there.
	req.Header.Set("Authorization", "Bearer "+l.pass.sign(pass{
		Holder: "control", Name: "control", Tenant: t.Id.String(), Moderate: true, Expires: time.Now().Add(time.Minute).Unix(),
	}))
	res, err := l.client.Do(req)
	if err != nil {
		return nil, row, err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxUsageReply))
	if err != nil {
		return nil, row, err
	}
	if res.StatusCode != http.StatusOK {
		return nil, row, fmt.Errorf("the message server answered %d: %.200s", res.StatusCode, raw)
	}
	v := &reading{}
	if err := json.Unmarshal(raw, v); err != nil {
		return nil, row, fmt.Errorf("the message server answered something odd: %w", err)
	}

	month := now.Format(monthOnly)
	next, err := l.write(ctx, t.Id, row, func(m *ent.TenantUsageMutation) {
		m.SetMonth(month)
		m.SetMonthEvents(v.events(month))
		m.SetEventBytes(v.Totals.Bytes)
		m.SetFileBytes(v.Totals.FileBytes)
		m.SetDateRead(now)
	})
	if err != nil {
		return nil, row, err
	}

	return v, next, nil
}

// report sends levyan what was read. The events of a month are a count that begins with
// the month, or with the tenant, whoever sends it, so that it is one count over restarts
// and replicas and a point that is lost is in the next.
func (l *Levyan) report(ctx context.Context, t *ent.Tenant, row *ent.TenantUsage, v *reading, now time.Time) error {
	ctx, stop := context.WithTimeout(ctx, billingTimeout)
	defer stop()
	l.mu.Lock()
	was := l.told[t.Id]
	if was == nil {
		was = &told{}
		l.told[t.Id] = was
	}
	l.mu.Unlock()
	is := *was

	begin := monthOf(now)
	month, last := begin.Format(monthOnly), begin.AddDate(0, -1, 0)
	since := func(month time.Time) time.Time {
		if t.DateCreated.After(month) {
			return t.DateCreated
		}
		return month
	}
	points := []*metric.NumberDataPoint{}
	// The end of last month is said once it is known, at the last moment of it. Not of a
	// month in which levyan did not have the tenant.
	if row.DateArrived.Before(begin) && is.final != last.Format(monthOnly) && now.Sub(begin) >= monthRest {
		is.final = last.Format(monthOnly)
		points = append(points, point(t.Id, since(last), begin.Add(-time.Second), v.events(is.final)))
	}
	if n := v.events(month); is.month != month || is.events != n {
		is.month, is.events = month, n
		points = append(points, point(t.Id, since(begin), now, n))
	}
	if len(points) > 0 {
		res, err := l.flows.Export(ctx, export(points))
		if err != nil {
			return fmt.Errorf("events: %w", err)
		}
		l.refused(ctx, t, res.GetPartialSuccess().GetErrorMessage())
	}

	boards, err := l.db.Board.Query().Where(entboard.TenantIdEQ(t.Id), entboard.DateErasedIsNil()).Count(ctx)
	if err != nil {
		return err
	}
	is.stocks = [3]int64{v.Totals.Bytes, v.Totals.FileBytes, int64(boards)}
	if d := now.Sub(is.dateStocks); d >= stockRest || (is.stocks != was.stocks && d >= stockRounds*l.interval) {
		is.dateStocks = now
		rs := make([]*levyanv1.Reading, 0, len(is.stocks))
		for i, m := range []struct{ meter, unit string }{{billing.MeterEventBytes, "By"}, {billing.MeterFileBytes, "By"}, {billing.MeterBoards, "{board}"}} {
			rs = append(rs, levyanv1.Reading_builder{Workspace: t.Id.String(), Meter: m.meter, Unit: m.unit, DateMeasured: timestamppb.New(now), Value: is.stocks[i]}.Build())
		}
		res, err := l.readings.Record(ctx, levyanv1.RecordRequest_builder{Readings: rs}.Build())
		if err != nil {
			return fmt.Errorf("readings: %w", err)
		}
		for _, v := range res.GetResults() {
			if v.GetOutcome() == levyanv1.Outcome_OUTCOME_REFUSED {
				l.refused(ctx, t, v.GetWhy())
			}
		}
	} else {
		is.stocks = was.stocks
	}

	l.mu.Lock()
	*was = is
	l.mu.Unlock()

	return nil
}

// refused says why levyan did not keep something, which sending it again would not
// change: most likely a meter that the product there does not have, and then it is said
// of every tenant at every pass. It is logged when it is another than before.
func (l *Levyan) refused(ctx context.Context, t *ent.Tenant, why string) {
	l.mu.Lock()
	news := why != "" && why != l.noted
	if news {
		l.noted = why
	}
	l.mu.Unlock()
	if news {
		log.From(ctx).WarnContext(ctx, "levyan did not keep what a tenant used", slog.String("tenant", t.Alias), slog.String("why", why))
	}
}

func point(tenant uuid.UUID, since, at time.Time, n int64) *metric.NumberDataPoint {
	return &metric.NumberDataPoint{
		Attributes:        []*common.KeyValue{attribute(meter.TenantAttribute, tenant.String())},
		StartTimeUnixNano: uint64(since.UnixNano()), TimeUnixNano: uint64(at.UnixNano()),
		Value: &metric.NumberDataPoint_AsInt{AsInt: n},
	}
}

// export says of no process that it is the one that counts, since they all send the one
// count.
func export(points []*metric.NumberDataPoint) *metrics.ExportMetricsServiceRequest {
	return &metrics.ExportMetricsServiceRequest{ResourceMetrics: []*metric.ResourceMetrics{{
		Resource: &resource.Resource{Attributes: []*common.KeyValue{attribute("service.name", "flux")}},
		ScopeMetrics: []*metric.ScopeMetrics{{Metrics: []*metric.Metric{{
			Name: billing.MeterEvents, Unit: "{event}",
			Data: &metric.Metric_Sum{Sum: &metric.Sum{
				IsMonotonic:            true,
				AggregationTemporality: metric.AggregationTemporality_AGGREGATION_TEMPORALITY_CUMULATIVE,
				DataPoints:             points,
			}},
		}}}},
	}}}
}

func attribute(k, v string) *common.KeyValue {
	return &common.KeyValue{Key: k, Value: &common.AnyValue{Value: &common.AnyValue_StringValue{StringValue: v}}}
}

// absent is a tenant that levyan does not know, which is no failure of it.
func absent(err error) bool { return status.Code(err) == codes.NotFound }
