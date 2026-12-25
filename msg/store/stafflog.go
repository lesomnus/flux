package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"
)

// StaffAction is something staff changed. It is logged in the transaction that
// changes it.
type StaffAction struct {
	Actor       string
	Action      string
	Board       string
	Room        string
	Participant string
	Event       string
	Detail      map[string]any
}

type actorName struct{}

// WithActorName has what is logged under ctx say what people call the actor.
func WithActorName(ctx context.Context, name string) context.Context {
	return context.WithValue(ctx, actorName{}, name)
}

const insertStaffLog = `
	INSERT INTO staff_log (tenant, actor, action, board, room, participant_id, event_id, detail, actor_name)
	VALUES ($1, $2, $3, $4, $5, $6, $7, $8, nullif($9, ''))`

func (a StaffAction) args(ctx context.Context, tenant string) []any {
	name, _ := ctx.Value(actorName{}).(string)
	var detail []byte
	if a.Detail != nil {
		detail, _ = json.Marshal(a.Detail) // made of strings and times
	}
	return []any{tenant, a.Actor, a.Action, a.Board, a.Room, a.Participant, a.Event, detail, name}
}

func logStaff(ctx context.Context, tx pgx.Tx, tenant string, a StaffAction) error {
	_, err := tx.Exec(ctx, insertStaffLog, a.args(ctx, tenant)...)
	return err
}

// StaffLogEntry is a row of the staff log. What does not apply is null.
type StaffLogEntry struct {
	ID          int64           `json:"id"`
	At          time.Time       `json:"at"`
	By          string          `json:"by"`
	ByName      *string         `json:"by_name"`
	Action      string          `json:"action"`
	Board       *string         `json:"board"`
	Room        *string         `json:"room"`
	Participant *string         `json:"participant"`
	Event       *string         `json:"event"`
	Detail      json.RawMessage `json:"detail"`
}

// StaffLog lists what staff did to a tenant, the latest first.
func (s *Store) StaffLog(ctx context.Context, tenant, cursor string, limit int) ([]StaffLogEntry, string, error) {
	q := &query{args: []any{tenant}}
	sql := `SELECT id, at, actor, action, nullif(board, ''), nullif(room, ''),
		nullif(participant_id, ''), nullif(event_id, ''), detail, actor_name FROM staff_log WHERE tenant = $1`
	if cursor != "" {
		var last int64
		if err := decodeCursor(cursor, "log", &last); err != nil {
			return nil, "", err
		}
		sql += ` AND id < ` + q.arg(last)
	}
	rows, err := s.pool.Query(ctx, sql+` ORDER BY id DESC LIMIT `+q.arg(limit+1), q.args...)
	if err != nil {
		return nil, "", err
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (e StaffLogEntry, err error) {
		var detail []byte
		err = row.Scan(&e.ID, &e.At, &e.By, &e.Action, &e.Board, &e.Room, &e.Participant, &e.Event, &detail, &e.ByName)
		e.At, e.Detail = e.At.UTC(), detail
		return e, err
	})
	if err != nil {
		return nil, "", err
	}
	out, next := cut(out, limit, func(e StaffLogEntry) string { return encodeCursor("log", e.ID) })
	return out, next, nil
}
