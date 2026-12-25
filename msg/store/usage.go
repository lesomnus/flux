package store

import (
	"context"
	"errors"
	"log/slog"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/lesomnus/flux/msg/session"
)

// UsageInterval is how often what a process counted is written down.
const UsageInterval = 10 * time.Second

// usageCounter counts events in memory, so that a send costs no write of its own
// and rooms of one board do not wait for each other at a counter.
type usageCounter struct {
	mu     sync.Mutex
	counts map[usageKey]*usageCount

	flushing sync.Mutex
	pruned   string // the day of the last pruning; under flushing

	once sync.Once
	stop chan struct{}
	done chan struct{}
}

type usageKey struct{ day, tenant, board string }

type usageCount struct {
	events, bytes int64
	seen          map[string]struct{}
}

func newUsageCounter() *usageCounter {
	return &usageCounter{
		counts: map[usageKey]*usageCount{}, stop: make(chan struct{}), done: make(chan struct{}),
	}
}

func (u *usageCounter) close() {
	u.once.Do(func() { close(u.stop) })
	<-u.done
}

func (u *usageCounter) add(k RoomKey, e *Event, size int) {
	day := e.TS.Format(time.DateOnly)
	u.mu.Lock()
	defer u.mu.Unlock()
	for _, board := range [...]string{k.Board, ""} {
		c := u.at(usageKey{day, k.Tenant, board})
		c.events++
		c.bytes += int64(size)
		if e.Sender.Kind != session.KindStaff && e.Sender.Kind != session.KindSystem {
			c.seen[e.Sender.ID] = struct{}{}
		}
	}
}

// forget drops what was counted of a tenant and not written down yet.
func (u *usageCounter) forget(tenant string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	maps.DeleteFunc(u.counts, func(k usageKey, _ *usageCount) bool { return k.tenant == tenant })
}

// at is called with the lock.
func (u *usageCounter) at(k usageKey) *usageCount {
	c := u.counts[k]
	if c == nil {
		c = &usageCount{seen: map[string]struct{}{}}
		u.counts[k] = c
	}
	return c
}

func (s *Store) countUsage() {
	defer close(s.usage.done)
	t := time.NewTicker(UsageInterval)
	defer t.Stop()
	for last := false; !last; {
		select {
		case <-t.C:
		case <-s.usage.stop:
			last = true
		}
		ctx, cancel := context.WithTimeout(context.Background(), UsageInterval)
		if err := s.FlushUsage(ctx); err != nil {
			slog.Warn("usage not written", "error", err)
		}
		cancel()
	}
}

// FlushUsage writes down what was counted since the last time. What cannot be
// written is kept for the next time.
func (s *Store) FlushUsage(ctx context.Context) error {
	u := s.usage
	u.flushing.Lock()
	defer u.flushing.Unlock()

	u.mu.Lock()
	counts := u.counts
	u.counts = map[usageKey]*usageCount{}
	u.mu.Unlock()

	var errs []error
	for k, c := range counts {
		// Participants go in in order, so that processes do not deadlock.
		_, err := s.pool.Exec(ctx, `
			WITH fresh AS (
				INSERT INTO usage_active (day, tenant, board, participant_id)
				SELECT $1::text::date, $2, $3, p FROM unnest($4::text[]) AS p ORDER BY p
				ON CONFLICT DO NOTHING RETURNING 1
			)
			INSERT INTO usage_days AS d (day, tenant, board, events, bytes, active)
			SELECT $1::text::date, $2, $3, $5, $6, count(*) FROM fresh
			ON CONFLICT (tenant, board, day) DO UPDATE SET events = d.events + excluded.events,
				bytes = d.bytes + excluded.bytes, active = d.active + excluded.active`,
			k.day, k.tenant, k.board, slices.Sorted(maps.Keys(c.seen)), c.events, c.bytes)
		if err == nil {
			continue
		}
		errs = append(errs, err)
		u.mu.Lock()
		back := u.at(k)
		back.events += c.events
		back.bytes += c.bytes
		maps.Copy(back.seen, c.seen)
		u.mu.Unlock()
	}

	if today := time.Now().UTC().Format(time.DateOnly); u.pruned != today {
		if _, err := s.pool.Exec(ctx, `DELETE FROM usage_active WHERE day < $1::text::date - 2`, today); err != nil {
			errs = append(errs, err)
		} else {
			u.pruned = today
		}
	}
	return errors.Join(errs...)
}

// Totals is what is stored now.
type Totals struct {
	Rooms        int64      `json:"rooms"`
	Events       int64      `json:"events"`
	Bytes        int64      `json:"bytes"`
	Files        int64      `json:"files"`
	FileBytes    int64      `json:"file_bytes"`
	LastActivity *time.Time `json:"last_activity"`
}

// Add sums totals up.
func (t *Totals) Add(o Totals) {
	t.Rooms += o.Rooms
	t.Events += o.Events
	t.Bytes += o.Bytes
	t.Files += o.Files
	t.FileBytes += o.FileBytes
	if o.LastActivity != nil && (t.LastActivity == nil || o.LastActivity.After(*t.LastActivity)) {
		t.LastActivity = o.LastActivity
	}
}

const totalsColumns = `count(*), coalesce(sum(greatest(head_seq - floor_seq + 1, 0)), 0)::bigint,
	coalesce(sum(bytes), 0)::bigint, max(updated_at) FILTER (WHERE head_seq > 0)`

func (t *Totals) dest(first ...any) []any {
	return append(first, &t.Rooms, &t.Events, &t.Bytes, &t.LastActivity)
}

type BoardTotals struct {
	Board string `json:"board"`
	Totals
}

// BoardTotals sums the rooms of each board of a tenant that has any, or of one
// board when it is not empty. It reads the row of every room.
func (s *Store) BoardTotals(ctx context.Context, tenant, board string) ([]BoardTotals, error) {
	rows, err := s.pool.Query(ctx, `SELECT board, `+totalsColumns+` FROM rooms
		WHERE tenant = $1 AND ($2 = '' OR board = $2) GROUP BY board ORDER BY board`, tenant, board)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (t BoardTotals, err error) {
		return t, row.Scan(t.dest(&t.Board)...)
	})
	if err != nil {
		return nil, err
	}
	files, err := s.boardFileTotals(ctx, tenant, board)
	for i := range out {
		f := files[out[i].Board]
		out[i].Files, out[i].FileBytes = f.Files, f.FileBytes
	}
	return utcTotals(out, func(t *BoardTotals) *Totals { return &t.Totals }), err
}

type TenantTotals struct {
	Tenant string `json:"tenant"`
	Totals
}

// TenantTotals sums the rooms of every tenant that has any. It is of the
// deployment, so it names no tenant: only the operator may see it.
func (s *Store) TenantTotals(ctx context.Context, cursor string, limit int) ([]TenantTotals, string, error) {
	after := ""
	if cursor != "" {
		if err := decodeCursor(cursor, "tenants", &after); err != nil {
			return nil, "", err
		}
	}
	rows, err := s.pool.Query(ctx, `SELECT tenant, `+totalsColumns+` FROM rooms
		WHERE tenant > $1 GROUP BY tenant ORDER BY tenant LIMIT $2`, after, limit+1)
	if err != nil {
		return nil, "", explain(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (t TenantTotals, err error) {
		return t, row.Scan(t.dest(&t.Tenant)...)
	})
	if err != nil {
		return nil, "", explain(err)
	}
	out, next := cut(out, limit, func(t TenantTotals) string { return encodeCursor("tenants", t.Tenant) })
	tenants := make([]string, len(out))
	for i := range out {
		tenants[i] = out[i].Tenant
	}
	files, err := s.tenantFileTotals(ctx, tenants)
	for i := range out {
		f := files[out[i].Tenant]
		out[i].Files, out[i].FileBytes = f.Files, f.FileBytes
	}
	return utcTotals(out, func(t *TenantTotals) *Totals { return &t.Totals }), next, err
}

func utcTotals[T any](ts []T, totals func(*T) *Totals) []T {
	if ts == nil {
		ts = []T{}
	}
	for i := range ts {
		if t := totals(&ts[i]); t.LastActivity != nil {
			at := t.LastActivity.UTC()
			t.LastActivity = &at
		}
	}
	return ts
}

// UsageDay is what was written on a day.
type UsageDay struct {
	Day    string `json:"day"`
	Events int64  `json:"events"`
	Bytes  int64  `json:"bytes"`
	// Active is how many participants wrote.
	Active int64 `json:"active"`
}

func (s *Store) usageDays(ctx context.Context, sql string, args ...any) ([]UsageDay, error) {
	rows, err := s.pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (d UsageDay, err error) {
		return d, row.Scan(&d.Day, &d.Events, &d.Bytes, &d.Active)
	})
	if out == nil {
		out = []UsageDay{}
	}
	return out, err
}

// UsageDays lists the days of a tenant, or of one board of it, that anything was
// written on.
func (s *Store) UsageDays(ctx context.Context, tenant, board string, from, to time.Time) ([]UsageDay, error) {
	return s.usageDays(ctx, `SELECT day::text, events, bytes, active FROM usage_days
		WHERE tenant = $1 AND board = $2 AND day BETWEEN $3::text::date AND $4::text::date ORDER BY day`,
		tenant, board, from.Format(time.DateOnly), to.Format(time.DateOnly))
}

// DeploymentUsageDays sums the days of all tenants, for the operator.
func (s *Store) DeploymentUsageDays(ctx context.Context, from, to time.Time) ([]UsageDay, error) {
	return s.usageDays(ctx, `SELECT day::text, sum(events)::bigint, sum(bytes)::bigint, sum(active)::bigint FROM usage_days
		WHERE board = '' AND day BETWEEN $1::text::date AND $2::text::date GROUP BY day ORDER BY day`,
		from.Format(time.DateOnly), to.Format(time.DateOnly))
}
