package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/lesomnus/flux/msg/moderation"
)

type boardKey struct{ tenant, board string }

// Filter is an entry of the blocklist of a board.
type Filter struct {
	ID        int64             `json:"id"`
	Pattern   string            `json:"pattern"`
	Action    moderation.Action `json:"action"`
	CreatedBy string            `json:"created_by"`
	CreatedAt time.Time         `json:"created_at"`
}

const filterColumns = `id, pattern, action, created_by, created_at`

func scanFilter(row pgx.CollectableRow) (Filter, error) {
	var f Filter
	err := row.Scan(&f.ID, &f.Pattern, &f.Action, &f.CreatedBy, &f.CreatedAt)
	f.CreatedAt = f.CreatedAt.UTC()
	return f, err
}

// Filters lists the whole blocklist of a board, by pattern.
func (s *Store) Filters(ctx context.Context, tenant, board string) ([]Filter, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+filterColumns+` FROM filters
		WHERE tenant = $1 AND board = $2 ORDER BY pattern, id`, tenant, board)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanFilter)
}

// Blocklist is the filters of a board to search with, from memory when they were
// read within [settingsCacheTTL].
func (s *Store) Blocklist(ctx context.Context, tenant, board string) (*moderation.Blocklist, error) {
	k := boardKey{tenant, board}
	if b, ok := s.blocklists.get(k); ok {
		return b, nil
	}
	fs, err := s.Filters(ctx, tenant, board)
	if err != nil {
		return nil, err
	}
	entries := make([]moderation.Entry, len(fs))
	for i, f := range fs {
		entries[i] = moderation.Entry{Pattern: f.Pattern, Action: f.Action}
	}
	b := moderation.Compile(entries)
	s.blocklists.put(k, b)
	return b, nil
}

// ForgetBlocklist drops what is remembered of a blocklist that was changed.
func (s *Store) ForgetBlocklist(tenant, board string) { s.blocklists.drop(boardKey{tenant, board}) }

// PutFilters adds patterns to the blocklist of a board. One that is there gets the
// new action. The patterns are expected to be checked and different.
func (s *Store) PutFilters(ctx context.Context, tenant, board string, patterns []string, action moderation.Action, actor string) ([]Filter, error) {
	var out []Filter
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			INSERT INTO filters (tenant, board, pattern, action, created_by)
			SELECT $1, $2, p, $4, $5 FROM unnest($3::text[]) AS p ORDER BY p
			ON CONFLICT (tenant, board, pattern) DO UPDATE SET action = excluded.action,
				created_by = excluded.created_by, created_at = now()
			RETURNING `+filterColumns, tenant, board, patterns, string(action), actor)
		if err != nil {
			return err
		}
		if out, err = pgx.CollectRows(rows, scanFilter); err != nil {
			return err
		}
		var n int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM filters WHERE tenant = $1 AND board = $2`, tenant, board).Scan(&n); err != nil {
			return err
		}
		if n > moderation.MaxPatterns {
			return refuse("too_large", "a board has %d patterns at most", moderation.MaxPatterns)
		}
		return logStaff(ctx, tx, tenant, StaffAction{
			Actor: actor, Action: "add_filter", Board: board,
			Detail: map[string]any{"patterns": patterns, "action": action},
		})
	})
	s.ForgetBlocklist(tenant, board)
	return out, explain(err)
}

func (s *Store) DeleteFilter(ctx context.Context, tenant, board string, id int64, actor string) error {
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var pattern string
		err := tx.QueryRow(ctx, `DELETE FROM filters WHERE tenant = $1 AND board = $2 AND id = $3 RETURNING pattern`,
			tenant, board, id).Scan(&pattern)
		if errors.Is(err, pgx.ErrNoRows) {
			return refuse("not_found", "no such id")
		}
		if err != nil {
			return err
		}
		return logStaff(ctx, tx, tenant, StaffAction{
			Actor: actor, Action: "delete_filter", Board: board, Detail: map[string]any{"pattern": pattern},
		})
	})
	s.ForgetBlocklist(tenant, board)
	return err
}
