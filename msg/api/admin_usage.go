package api

import (
	"context"
	"fmt"
	"runtime"
	"runtime/debug"
	"strings"
	"time"

	"github.com/lesomnus/flux/msg/store"
)

const (
	defaultDays = 30
	maxDays     = 366
)

// version is set by the linker for a release:
// -ldflags "-X github.com/lesomnus/flux/msg/api.version=v1.2.3"
var version string

func buildVersion() string {
	if version != "" {
		return version
	}
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return "unknown"
	}
	for _, kv := range info.Settings {
		if kv.Key == "vcs.revision" {
			return kv.Value
		}
	}
	return "devel"
}

// days reads the range of a usage call, both ends included.
func (c *staffCall) days() (from, to time.Time, err error) {
	v := c.URL.Query()
	to = time.Now().UTC().Truncate(24 * time.Hour)
	if d := v.Get("to"); d != "" {
		if to, err = time.Parse(time.DateOnly, d); err != nil {
			return from, to, refuse("invalid", "to is not YYYY-MM-DD")
		}
	}
	from = to.AddDate(0, 0, 1-defaultDays)
	if d := v.Get("from"); d != "" {
		if from, err = time.Parse(time.DateOnly, d); err != nil {
			return from, to, refuse("invalid", "from is not YYYY-MM-DD")
		}
	}
	if from.After(to) || !from.After(to.AddDate(0, 0, -maxDays)) {
		return from, to, refuse("invalid", fmt.Sprintf("from comes before to, and %d days at most", maxDays))
	}
	return from, to, nil
}

type usageView struct {
	Tenant string              `json:"tenant,omitempty"`
	Board  string              `json:"board,omitempty"`
	From   string              `json:"from"`
	To     string              `json:"to"`
	Totals *store.Totals       `json:"totals,omitempty"`
	Boards []store.BoardTotals `json:"boards,omitempty"`
	Days   []store.UsageDay    `json:"days"`
}

// adminUsage is of a board when the call names one, or else of the tenant.
func (s *Server) adminUsage(ctx context.Context, c *staffCall) (any, error) {
	from, to, err := c.days()
	if err != nil {
		return nil, err
	}
	out := usageView{
		Tenant: c.tenant, From: from.Format(time.DateOnly), To: to.Format(time.DateOnly), Totals: &store.Totals{},
	}
	if c.board != nil {
		out.Board = c.board.ID
	}
	boards, err := s.Store.BoardTotals(ctx, c.tenant, out.Board)
	if err != nil {
		return nil, err
	}
	for _, b := range boards {
		out.Totals.Add(b.Totals)
	}
	if c.board == nil {
		out.Boards = boards
	}
	out.Days, err = s.Store.UsageDays(ctx, c.tenant, out.Board, from, to)
	return out, err
}

func (s *Server) adminDeploymentUsage(ctx context.Context, c *staffCall) (any, error) {
	from, to, err := c.days()
	if err != nil {
		return nil, err
	}
	days, err := s.Store.DeploymentUsageDays(ctx, from, to)
	return usageView{From: from.Format(time.DateOnly), To: to.Format(time.DateOnly), Days: days}, err
}

func (s *Server) adminTenants(ctx context.Context, c *staffCall) (any, error) {
	limit, err := c.limit()
	if err != nil {
		return nil, err
	}
	rows, next, err := s.Store.TenantTotals(ctx, c.URL.Query().Get("cursor"), limit)
	return page("tenants", rows, next, err)
}

func (s *Server) adminStats(context.Context, *staffCall) (any, error) {
	conns, subs, rooms := s.hub.stats()
	db := s.Store.PoolStat()
	// "*bus.Local" is local.
	kind := fmt.Sprintf("%T", s.Bus)
	kind = strings.ToLower(kind[strings.LastIndexByte(kind, '.')+1:])
	return map[string]any{
		"node": s.hub.node, "version": buildVersion(), "go": runtime.Version(), "bus": kind,
		"started_at": s.started, "uptime_seconds": int64(time.Since(s.started).Seconds()),
		"goroutines":  runtime.NumGoroutine(),
		"connections": conns, "subscriptions": subs, "rooms": rooms,
		"database": map[string]any{
			"max": db.MaxConns(), "total": db.TotalConns(), "in_use": db.AcquiredConns(), "idle": db.IdleConns(),
			"acquires": db.AcquireCount(), "waited": db.EmptyAcquireCount(),
			"acquire_ms": db.AcquireDuration().Milliseconds(),
		},
	}, nil
}
