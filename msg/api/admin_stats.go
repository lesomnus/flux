package api

import (
	"context"
	"time"

	"github.com/lesomnus/flux/msg/store"
)

// statsView is what the calls about analytics have in common: of what, of which days,
// and up to when things were counted.
func (s *Server) statsView(ctx context.Context, c *staffCall) (out map[string]any, board string, from, to time.Time, err error) {
	if from, to, err = c.days(); err != nil {
		return nil, "", from, to, err
	}
	asOf, err := s.Store.StatsAsOf(ctx)
	if err != nil {
		return nil, "", from, to, err
	}
	out = map[string]any{"from": from.Format(time.DateOnly), "to": to.Format(time.DateOnly), "as_of": asOf}
	if c.tenant != "" {
		out["tenant"] = c.tenant
	}
	if c.board != nil {
		board = c.board.ID
		out["board"] = board
	}
	return out, board, from, to, nil
}

func (s *Server) adminStatsDays(ctx context.Context, c *staffCall) (any, error) {
	out, board, from, to, err := s.statsView(ctx, c)
	if err != nil {
		return nil, err
	}
	out["days"], out["hours"], err = s.Store.StatsDays(ctx, c.tenant, board, from, to)
	return out, err
}

func (s *Server) adminDeploymentStatsDays(ctx context.Context, c *staffCall) (any, error) {
	out, _, from, to, err := s.statsView(ctx, c)
	if err != nil {
		return nil, err
	}
	out["days"], out["hours"], err = s.Store.DeploymentStatsDays(ctx, from, to)
	return out, err
}

// statsTop is a call for the first of something.
func (s *Server) statsTop(name string, top func(ctx context.Context, tenant, board string, from, to time.Time, limit int) (any, error)) staffFunc {
	return func(ctx context.Context, c *staffCall) (any, error) {
		limit, err := c.limit()
		if err != nil {
			return nil, err
		}
		out, board, from, to, err := s.statsView(ctx, c)
		if err != nil {
			return nil, err
		}
		out[name], err = top(ctx, c.tenant, board, from, to, limit)
		return out, err
	}
}

func (s *Server) adminStatsRooms(ctx context.Context, c *staffCall) (any, error) {
	return s.statsTop("rooms", func(ctx context.Context, tenant, board string, from, to time.Time, limit int) (any, error) {
		return s.Store.StatsRooms(ctx, tenant, board, from, to, limit)
	})(ctx, c)
}

func (s *Server) adminStatsWriters(ctx context.Context, c *staffCall) (any, error) {
	return s.statsTop("writers", func(ctx context.Context, tenant, board string, from, to time.Time, limit int) (any, error) {
		return s.Store.StatsWriters(ctx, tenant, board, from, to, limit)
	})(ctx, c)
}

func (s *Server) adminStatsTenants(ctx context.Context, c *staffCall) (any, error) {
	return s.statsTop("tenants", func(ctx context.Context, _, _ string, from, to time.Time, limit int) (any, error) {
		return s.Store.StatsTenants(ctx, from, to, limit)
	})(ctx, c)
}

// Sockets counts the sockets of this process that said hello, by board.
func (s *Server) Sockets() map[store.BoardKey]int {
	s.hub.mu.Lock()
	defer s.hub.mu.Unlock()
	out := map[store.BoardKey]int{}
	for c := range s.hub.conns {
		if sess := c.sess.Load(); sess != nil {
			out[store.BoardKey{Tenant: sess.Tenant, Board: sess.Board}]++
		}
	}
	return out
}
