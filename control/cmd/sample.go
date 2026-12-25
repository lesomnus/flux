package cmd

import (
	"context"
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

	"uuid"

	"github.com/lesomnus/otx/log"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/lesomnus/payday/pdid"
	"github.com/lesomnus/payday/spin"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/internal/ent"
	entboard "github.com/lesomnus/flux/control/internal/ent/board"
	enttenant "github.com/lesomnus/flux/control/internal/ent/tenant"
	entusage "github.com/lesomnus/flux/control/internal/ent/usageday"
	"github.com/lesomnus/flux/control/server/pd"
)

const (
	defaultUsageInterval = 5 * time.Minute
	// sampleCalls is how many tenants are asked about at once, since each has the
	// message server read the row of every room of the tenant.
	sampleCalls   = 4
	sampleTimeout = 10 * time.Second
	// sampleGiveUp is how many in a row fail before a pass ends: the message server is
	// away, and is asked again at the next.
	sampleGiveUp   = 10
	maxSampleReply = 16 << 20
)

// UsageConfig is how the control plane learns what tenants use.
type UsageConfig struct {
	// MessageServer is how this process reaches the message server. Empty is
	// console.message_server, which is how a browser does.
	MessageServer string `yaml:"message_server"`
	// Interval is how long to rest between two rounds of all tenants; 5 minutes when
	// 0, and nothing is asked when it is negative.
	Interval time.Duration `yaml:"interval"`
}

// sampling is where to ask and how often; 0 is not at all. It takes a directory, since
// the message server knows this process by a pass that it asks the directory about.
func (c Config) sampling() (at string, interval time.Duration, err error) {
	at, interval = c.Usage.MessageServer, c.Usage.Interval
	if at == "" {
		at = c.Console.MessageServer
	}
	if at == "" || interval < 0 || c.Directory.Addr == "" {
		return "", 0, nil
	}
	if _, err := webUrl("usage.message_server", at); err != nil {
		return "", 0, err
	}
	if interval == 0 {
		interval = defaultUsageInterval
	}

	return strings.TrimRight(at, "/"), interval, nil
}

// Sampler asks the message server what every tenant uses, keeps it by day, and writes
// down how the tenant stands to its plan when that has changed.
type Sampler struct {
	at       string
	pass     *passes
	db       *ent.Client
	ungated  app.Server
	client   *http.Client
	interval time.Duration
}

// Sampler is nil where there is nobody to ask.
func (s *Server) Sampler(c Config) (*Sampler, error) {
	at, interval, err := c.sampling()
	if err != nil || interval == 0 {
		return nil, err
	}
	tokens, err := c.Directory.tokens()
	if err != nil {
		return nil, err
	}

	return &Sampler{
		at: at, pass: newPasses(tokens), db: s.Ent, ungated: s.Ungated, interval: interval,
		client: &http.Client{Timeout: sampleTimeout},
	}, nil
}

// Spin samples until ctx ends, in the one process that holds the lease.
func (s *Sampler) Spin(ctx context.Context) error {
	return spin.Every(s.interval, spin.Tolerate("flux: usage of tenants", s.Pass))(ctx)
}

func (s *Sampler) SpinName() string { return "flux.usage" }

type reading struct {
	Totals struct {
		Events    int64 `json:"events"`
		Bytes     int64 `json:"bytes"`
		FileBytes int64 `json:"file_bytes"`
	} `json:"totals"`
	Days []struct {
		Day    string `json:"day"`
		Events int64  `json:"events"`
		Bytes  int64  `json:"bytes"`
		Active int64  `json:"active"`
	} `json:"days"`
}

// Pass asks once about every tenant, and judges them all. What could not be read is
// left as it was.
func (s *Sampler) Pass(ctx context.Context) error {
	asked := s.sample(ctx)

	return errors.Join(asked, s.judge(ctx))
}

func (s *Sampler) sample(ctx context.Context) error {
	tenants, err := s.db.Tenant.Query().Where(enttenant.DateClosedIsNil()).Select(enttenant.FieldId).All(ctx)
	if err != nil {
		return err
	}
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	var (
		wg     sync.WaitGroup
		mu     sync.Mutex // of what is below, and of writing: SQLite has one writer
		failed int
		row    int
		last   error
	)
	slots := make(chan struct{}, sampleCalls)
	for _, t := range tenants {
		slots <- struct{}{}
		if ctx.Err() != nil {
			break
		}
		wg.Go(func() {
			defer func() { <-slots }()
			now := time.Now().UTC()
			// The month, and the days that may have ended since the last time.
			first, _ := monthOf(now)
			from := min(first, now.AddDate(0, 0, -2).Format(time.DateOnly))
			known, err := s.db.UsageDay.Query().Where(entusage.TenantIdEQ(t.Id)).Exist(ctx)
			if err == nil && !known { // all that a chart shows
				from = min(from, now.AddDate(0, 0, 1-defaultUsageDays).Format(time.DateOnly))
			}
			var v *reading
			if err == nil {
				v, err = s.ask(ctx, t.Id, from, now.Format(time.DateOnly))
			}
			mu.Lock()
			defer mu.Unlock()
			if err == nil {
				err = s.keep(ctx, t.Id, now, from, v)
			}
			if err == nil {
				row = 0
				return
			}
			if ctx.Err() != nil {
				return
			}
			failed, last = failed+1, err
			if row++; row >= sampleGiveUp {
				stop()
			}
		})
	}
	wg.Wait()
	if failed > 0 {
		return fmt.Errorf("usage of %d of %d tenants not read, the last: %w", failed, len(tenants), last)
	}

	return nil
}

func (s *Sampler) ask(ctx context.Context, tenant uuid.UUID, from, to string) (*reading, error) {
	at := s.at + "/v1/admin/tenants/" + tenant.String() + "/usage?" + url.Values{"from": {from}, "to": {to}}.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, at, nil)
	if err != nil {
		return nil, err
	}
	// Of the tenant alone, and to read: it does nothing else here.
	req.Header.Set("Authorization", "Bearer "+s.pass.sign(pass{
		Holder: "control", Name: "control", Tenant: tenant.String(), Moderate: true, Expires: time.Now().Add(time.Minute).Unix(),
	}))
	res, err := s.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxSampleReply))
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("the message server answered %d: %.200s", res.StatusCode, raw)
	}
	v := &reading{}
	if err := json.Unmarshal(raw, v); err != nil {
		return nil, fmt.Errorf("the message server answered something odd: %w", err)
	}

	return v, nil
}

// keep writes what was read by day. A day that the message server says nothing of stays
// as it was: it may have forgotten, having been restored from a backup.
func (s *Sampler) keep(ctx context.Context, tenant uuid.UUID, now time.Time, from string, v *reading) error {
	rows, err := s.db.UsageDay.Query().Where(entusage.TenantIdEQ(tenant), entusage.DayGTE(from)).All(ctx)
	if err != nil {
		return err
	}
	had := make(map[string]*ent.UsageDay, len(rows))
	for _, d := range rows {
		had[d.Day] = d
	}
	today := now.Format(time.DateOnly)
	got := map[string]*ent.UsageDay{today: {}}
	if d := had[today]; d != nil {
		got[today] = &ent.UsageDay{Events: d.Events, Bytes: d.Bytes, Active: d.Active}
	}
	for _, d := range v.Days {
		if _, err := time.Parse(time.DateOnly, d.Day); err != nil {
			return fmt.Errorf("the message server answered something odd: %w", err)
		}
		got[d.Day] = &ent.UsageDay{Events: d.Events, Bytes: d.Bytes, Active: d.Active}
	}
	boards, err := s.db.Board.Query().Where(entboard.TenantIdEQ(tenant), entboard.DateErasedIsNil()).Count(ctx)
	if err != nil {
		return err
	}

	for day, d := range got {
		was := had[day]
		if was == nil {
			c := s.db.UsageDay.Create().SetId(uuid.UUID(pdid.New(pd.UsageDayDomain))).SetTenantId(tenant).SetDay(day).
				SetEvents(d.Events).SetBytes(d.Bytes).SetActive(d.Active).
				SetStoredEvents(0).SetStoredBytes(0).SetFileBytes(0).SetBoards(0).SetSampled(false).
				SetDateCreated(now).SetDateUpdated(now)
			if day == today {
				c.SetStoredEvents(v.Totals.Events).SetStoredBytes(v.Totals.Bytes).SetFileBytes(v.Totals.FileBytes).
					SetBoards(int64(boards)).SetSampled(true)
			}
			if err := c.Exec(ctx); err != nil {
				return err
			}
			continue
		}
		u := s.db.UsageDay.UpdateOneId(was.Id).SetEvents(d.Events).SetBytes(d.Bytes).SetActive(d.Active)
		switch {
		case day == today:
			u.SetStoredEvents(v.Totals.Events).SetStoredBytes(v.Totals.Bytes).SetFileBytes(v.Totals.FileBytes).
				SetBoards(int64(boards)).SetSampled(true).SetDateUpdated(now)
		case was.Events == d.Events && was.Bytes == d.Bytes && was.Active == d.Active:
			continue
		}
		if err := u.Exec(ctx); err != nil {
			return err
		}
	}

	return nil
}

// judge writes the standing of a tenant down when it is another than before, which is
// once for each change: the message server hears of it from the row, and the operator
// from the log and the trail. Then it forgets the days that are too old.
func (s *Sampler) judge(ctx context.Context) error {
	rows, err := s.db.TenantPlan.Query().WithTenant().WithPlan().All(ctx)
	if err != nil {
		return err
	}
	now := time.Now()
	accounts, err := (books{s.db}).of(ctx, now)
	if err != nil {
		return err
	}
	var errs []error
	for _, v := range rows {
		a := accounts[v.TenantId]
		if a == nil || int32(a.Standing) == v.Standing {
			continue
		}
		_, err := s.ungated.TenantPlan().Patch(ctx, app.TenantPlanPatchRequest_builder{
			Ref: app.TenantPlanById(v.Id[:]), Standing: &a.Standing, DateStanding: timestamppb.New(now), DateUpdatedForce: new(true),
		}.Build())
		if err != nil {
			errs = append(errs, err)
			continue
		}
		level := slog.LevelInfo
		if a.Standing > app.Standing(v.Standing) && a.Standing >= app.Standing_STANDING_OVER {
			level = slog.LevelWarn
		}
		tenant, name := "", ""
		if v.Edges.Tenant != nil {
			tenant = v.Edges.Tenant.Alias
		}
		if v.Edges.Plan != nil {
			name = v.Edges.Plan.Alias
		}
		log.From(ctx).Log(ctx, level, "a tenant stands otherwise to its plan", "tenant", tenant, "id", v.TenantId, "plan", name,
			"was", word(app.Standing(v.Standing).String()), "is", word(a.Standing.String()),
			"used_percent", int64(min(a.Ratio*100, 1e15)), "read_only", a.Restricted)
	}
	_, err = s.db.UsageDay.Delete().Where(entusage.DayLT(now.UTC().AddDate(0, 0, -keptDays).Format(time.DateOnly))).Exec(ctx)

	return errors.Join(append(errs, err)...)
}
