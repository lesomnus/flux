package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

// BoardGuard is what staff set of the [directory.Guard] of a board, an object with a field
// for each setting they did, or nil. It is from memory when it was read within
// [settingsCacheTTL].
func (s *Store) BoardGuard(ctx context.Context, tenant, board string) (json.RawMessage, error) {
	k := boardKey{tenant, board}
	if g, ok := s.guards.get(k); ok {
		return g, nil
	}
	var raw []byte
	err := s.pool.QueryRow(ctx, `SELECT settings FROM board_guards WHERE tenant = $1 AND board = $2`, tenant, board).Scan(&raw)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	s.guards.put(k, raw)
	return raw, nil
}

// ForgetGuard drops what is remembered of settings that were changed.
func (s *Store) ForgetGuard(tenant, board string) { s.guards.drop(boardKey{tenant, board}) }

// SetGuard changes what staff set. It gives change what is there, under a lock, and
// stores what that returns. Nothing in it goes back to the directory's.
func (s *Store) SetGuard(ctx context.Context, tenant, board, actor string, detail map[string]any,
	change func(now map[string]json.RawMessage) error,
) error {
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `INSERT INTO board_guards (tenant, board, settings, updated_by)
			VALUES ($1, $2, '{}', $3) ON CONFLICT DO NOTHING`, tenant, board, actor); err != nil {
			return err
		}
		var raw []byte
		if err := tx.QueryRow(ctx, `SELECT settings FROM board_guards WHERE tenant = $1 AND board = $2 FOR UPDATE`,
			tenant, board).Scan(&raw); err != nil {
			return err
		}
		now := map[string]json.RawMessage{}
		if err := json.Unmarshal(raw, &now); err != nil {
			return err
		}
		if err := change(now); err != nil {
			return err
		}
		if len(now) == 0 {
			if _, err := tx.Exec(ctx, `DELETE FROM board_guards WHERE tenant = $1 AND board = $2`, tenant, board); err != nil {
				return err
			}
		} else {
			raw, err := json.Marshal(now)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE board_guards SET settings = $3, updated_by = $4, updated_at = now()
				WHERE tenant = $1 AND board = $2`, tenant, board, raw, actor); err != nil {
				return err
			}
		}
		return logStaff(ctx, tx, tenant, StaffAction{Actor: actor, Action: "set_guard", Board: board, Detail: detail})
	})
	s.ForgetGuard(tenant, board)
	return err
}

// FirstSeen is when a participant first wrote, and false when it never did. A time that
// was read is remembered, since it does not change.
func (s *Store) FirstSeen(ctx context.Context, tenant, participant string) (time.Time, bool, error) {
	k := participantKey{tenant, participant}
	if at, ok := s.firstSeen.get(k); ok {
		return at, true, nil
	}
	var at time.Time
	err := s.pool.QueryRow(ctx, `SELECT first_seen FROM participants WHERE tenant = $1 AND id = $2`, tenant, participant).Scan(&at)
	if errors.Is(err, pgx.ErrNoRows) {
		return at, false, nil
	}
	if err != nil {
		return at, false, err
	}
	s.firstSeen.put(k, at)
	return at, true, nil
}

// notRedactable are the types that a redaction cannot be about, or that go with others.
var notRedactable = []string{TypeEdit, TypeRedaction, TypePin, TypeUnpin, TypeHold, TypeRelease, TypePollClose, TypePreview}

// PurgeQuery is what of a participant [Store.PurgeBy] removes.
type PurgeQuery struct {
	Participant string
	// Board is one of the tenant's, or empty for all.
	Board string
	// Since is the time of the oldest event to go; zero is all.
	Since time.Time
}

// PurgeBy redacts what a participant sent as staff would one by one, the latest first,
// and drops what of it waits. It stops when the time is up, and may be called again.
func (s *Store) PurgeBy(ctx context.Context, tenant string, pq PurgeQuery, until time.Time) (events int, done bool, err error) {
	if done, err := s.deleteAll(ctx, until, eraseBatch, `held`,
		`tenant = $1 AND sender_id = $2 AND ($3 = '' OR board = $3) AND created_at >= $4 AND rejected_at IS NULL`,
		tenant, pq.Participant, pq.Board, pq.Since); err != nil || !done {
		return 0, false, err
	}
	for _, of := range []string{`e.type <> 'm.reaction' AND e.type <> ALL($7)`, `e.type = 'm.reaction' AND e.type <> ALL($7)`} {
		var last *placedID // so that one that cannot be redacted is not met again
		for {
			if late(until) {
				return events, false, nil
			}
			batch, err := s.toPurge(ctx, tenant, pq, of, last)
			if err != nil {
				return events, false, err
			}
			for i := range batch {
				if late(until) {
					return events, false, nil
				}
				v := &batch[i]
				_, err := s.redactAs(ctx, RoomKey{Tenant: tenant, Board: v.Board, Room: v.Room}, v.ID)
				var refusal *Refusal
				switch {
				case err == nil:
					events++
				case errors.As(err, &refusal) && slices.Contains([]string{"already", "not_found", "invalid"}, refusal.Code):
				default:
					return events, false, err
				}
			}
			if len(batch) < eraseBatch {
				break
			}
			last = &batch[len(batch)-1]
		}
	}
	return events, true, nil
}

// placedID is enough of an event to redact it, and to go on after it.
type placedID struct {
	Board, Room, ID string
	TS              time.Time
	RoomID, Seq     int64
}

func (s *Store) toPurge(ctx context.Context, tenant string, pq PurgeQuery, of string, last *placedID) ([]placedID, error) {
	args := []any{tenant, pq.Participant, pq.Board, pq.Since, eraseBatch, last == nil, notRedactable, time.Time{}, int64(0), int64(0)}
	if last != nil {
		args[7], args[8], args[9] = last.TS, last.RoomID, last.Seq
	}
	rows, err := s.pool.Query(ctx, `
		SELECT r.board, r.key, e.id::text, e.ts, e.room_id, e.seq FROM events e JOIN rooms r ON r.id = e.room_id
		WHERE e.sender_id = $2 AND r.tenant = $1 AND ($3 = '' OR r.board = $3) AND e.ts >= $4 AND NOT e.redacted
			AND `+of+` AND ($6 OR (e.ts, e.room_id, e.seq) < ($8, $9, $10))
		ORDER BY e.ts DESC, e.room_id DESC, e.seq DESC LIMIT $5`, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[placedID])
}
