package store

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

// StandingCacheTTL is for how long a send may use what is remembered of the
// sender's bans and grants. A change is told to other processes as well, so this is
// how late one is that did not hear.
const StandingCacheTTL = 30 * time.Second

type SanctionKind string

const (
	Ban  SanctionKind = "ban"
	Mute SanctionKind = "mute"
	// Shadow has what the participant sends shown to nobody else. It is of a board or of
	// the tenant, never of a room.
	Shadow SanctionKind = "shadow"
)

// Sanction is a ban or a mute. An empty board is the whole tenant, and an empty
// room the whole board.
type Sanction struct {
	ID          int64        `json:"id"`
	Participant string       `json:"participant"`
	Name        *string      `json:"name"` // of the participant, when it ever wrote
	Kind        SanctionKind `json:"kind"`
	Board       *string      `json:"board"`
	Room        *string      `json:"room"`
	Reason      string       `json:"reason"`
	CreatedBy   string       `json:"created_by"`
	CreatedAt   time.Time    `json:"created_at"`
	ExpiresAt   *time.Time   `json:"expires_at"`
}

// Grant is a role that staff gave on a board, or in a room of it.
type Grant struct {
	ID          int64     `json:"id"`
	Participant string    `json:"participant"`
	Name        *string   `json:"name"`
	Role        string    `json:"role"`
	Board       string    `json:"board"`
	Room        *string   `json:"room"`
	CreatedBy   string    `json:"created_by"`
	CreatedAt   time.Time `json:"created_at"`
}

// Standing is what staff decided about a participant.
type Standing struct {
	Sanctions []Sanction
	Grants    []Grant
	// HasShadows says that there are [Store.Shadows] of the participant somewhere.
	HasShadows bool
}

// Shadowed reports whether the participant is shadow banned on the board.
func (st *Standing) Shadowed(board string) bool {
	return slices.ContainsFunc(st.Sanctions, func(v Sanction) bool {
		return v.Kind == Shadow && (v.Board == nil || *v.Board == board) &&
			(v.ExpiresAt == nil || v.ExpiresAt.After(time.Now()))
	})
}

// Sanction finds what is in force in the room and may be told: a ban before a mute, and
// the one that ends last. An empty room asks about the board as a whole.
func (st *Standing) Sanction(board, room string) *Sanction {
	var found *Sanction
	for i := range st.Sanctions {
		v := &st.Sanctions[i]
		if v.Kind == Shadow || v.Board != nil && *v.Board != board || v.Room != nil && *v.Room != room ||
			v.ExpiresAt != nil && !v.ExpiresAt.After(time.Now()) {
			continue
		}
		switch {
		case found == nil,
			v.Kind != found.Kind && v.Kind == Ban,
			v.Kind == found.Kind && found.ExpiresAt != nil && (v.ExpiresAt == nil || v.ExpiresAt.After(*found.ExpiresAt)):
			found = v
		}
	}
	return found
}

// Roles are those granted in the room, or on the whole board when room is empty.
func (st *Standing) Roles(board, room string) []string {
	var roles []string
	for _, g := range st.Grants {
		if g.Board == board && (g.Room == nil || *g.Room == room) && !slices.Contains(roles, g.Role) {
			roles = append(roles, g.Role)
		}
	}
	return roles
}

const (
	sanctionColumns = `s.id, s.participant_id, p.name, s.kind, nullif(s.board, ''), nullif(s.room, ''),
		s.reason, s.created_by, s.created_at, s.expires_at`
	fromSanctions = ` FROM sanctions s
		LEFT JOIN participants p ON p.tenant = s.tenant AND p.id = s.participant_id
		WHERE s.tenant = $1 AND (s.expires_at IS NULL OR s.expires_at > now())`
	grantColumns = `g.id, g.participant_id, p.name, g.role, g.board, nullif(g.room, ''), g.created_by, g.created_at`
	fromGrants   = ` FROM grants g
		LEFT JOIN participants p ON p.tenant = g.tenant AND p.id = g.participant_id
		WHERE g.tenant = $1`
)

func scanSanction(row pgx.CollectableRow) (Sanction, error) {
	var v Sanction
	err := row.Scan(&v.ID, &v.Participant, &v.Name, &v.Kind, &v.Board, &v.Room,
		&v.Reason, &v.CreatedBy, &v.CreatedAt, &v.ExpiresAt)
	v.CreatedAt = v.CreatedAt.UTC()
	if v.ExpiresAt != nil {
		t := v.ExpiresAt.UTC()
		v.ExpiresAt = &t
	}
	return v, err
}

func scanGrant(row pgx.CollectableRow) (Grant, error) {
	var v Grant
	err := row.Scan(&v.ID, &v.Participant, &v.Name, &v.Role, &v.Board, &v.Room, &v.CreatedBy, &v.CreatedAt)
	v.CreatedAt = v.CreatedAt.UTC()
	return v, err
}

// Standing reads what staff decided about a participant, from memory when it was
// read within [StandingCacheTTL].
func (s *Store) Standing(ctx context.Context, tenant, participant string) (*Standing, error) {
	k := participantKey{tenant, participant}
	if st, ok := s.standings.get(k); ok {
		return st, nil
	}
	st := &Standing{}
	b := &pgx.Batch{}
	b.Queue(`SELECT `+sanctionColumns+fromSanctions+` AND s.participant_id = $2 ORDER BY s.id`, tenant, participant).
		Query(func(rows pgx.Rows) (err error) {
			st.Sanctions, err = pgx.CollectRows(rows, scanSanction)
			return err
		})
	b.Queue(`SELECT `+grantColumns+fromGrants+` AND g.participant_id = $2 ORDER BY g.id`, tenant, participant).
		Query(func(rows pgx.Rows) (err error) {
			st.Grants, err = pgx.CollectRows(rows, scanGrant)
			return err
		})
	b.Queue(`SELECT EXISTS (SELECT 1 FROM held WHERE tenant = $1 AND sender_id = $2 AND cause = 'shadow')`, tenant, participant).
		QueryRow(func(row pgx.Row) error { return row.Scan(&st.HasShadows) })
	if err := s.pool.SendBatch(ctx, b).Close(); err != nil {
		return nil, err
	}
	s.standings.put(k, st)
	return st, nil
}

// ForgetStanding drops what is remembered of a participant whose standing changed.
func (s *Store) ForgetStanding(tenant, participant string) {
	s.standings.drop(participantKey{tenant, participant})
}

// ListQuery narrows a list of a tenant's bans or grants down. Empty fields do not.
type ListQuery struct {
	Participant string
	Board       string
	Room        string
	Kind        string // of a sanction, or the role of a grant
	Cursor      string
	Limit       int
}

// listStanding reads the newest rows first. The alias is the table's in `sql`.
func listStanding[T any](ctx context.Context, s *Store, sql, alias, kind, tenant string, lq ListQuery,
	scan pgx.RowToFunc[T], id func(T) int64,
) ([]T, string, error) {
	q := &query{args: []any{tenant}}
	for column, v := range map[string]string{
		"participant_id": lq.Participant, "board": lq.Board, "room": lq.Room, kind: lq.Kind,
	} {
		if v != "" {
			sql += ` AND ` + alias + `.` + column + ` = ` + q.arg(v)
		}
	}
	if lq.Cursor != "" {
		var last int64
		if err := decodeCursor(lq.Cursor, alias, &last); err != nil {
			return nil, "", err
		}
		sql += ` AND ` + alias + `.id < ` + q.arg(last)
	}
	sql += ` ORDER BY ` + alias + `.id DESC LIMIT ` + q.arg(lq.Limit+1)
	rows, err := s.pool.Query(ctx, sql, q.args...)
	if err != nil {
		return nil, "", explain(err)
	}
	out, err := pgx.CollectRows(rows, scan)
	if err != nil {
		return nil, "", explain(err)
	}
	out, next := cut(out, lq.Limit, func(v T) string { return encodeCursor(alias, id(v)) })
	return out, next, nil
}

// Sanctions lists the bans and mutes in force.
func (s *Store) Sanctions(ctx context.Context, tenant string, q ListQuery) ([]Sanction, string, error) {
	return listStanding(ctx, s, `SELECT `+sanctionColumns+fromSanctions, "s", "kind", tenant, q,
		scanSanction, func(v Sanction) int64 { return v.ID })
}

func (s *Store) Grants(ctx context.Context, tenant string, q ListQuery) ([]Grant, string, error) {
	return listStanding(ctx, s, `SELECT `+grantColumns+fromGrants, "g", "role", tenant, q,
		scanGrant, func(v Grant) int64 { return v.ID })
}

// PutSanction bans or mutes. One of the same kind and scope is replaced, but keeps
// its id.
func (s *Store) PutSanction(ctx context.Context, tenant string, v Sanction) (Sanction, error) {
	var out Sanction
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// Those that ended are of no use to anybody; the staff log remembers them.
		if _, err := tx.Exec(ctx, `DELETE FROM sanctions WHERE tenant = $1 AND expires_at < now() - interval '1 minute'`, tenant); err != nil {
			return err
		}
		var id int64
		if err := tx.QueryRow(ctx, `
			INSERT INTO sanctions (tenant, participant_id, board, room, kind, reason, created_by, expires_at)
			VALUES ($1, $2, coalesce($3, ''), coalesce($4, ''), $5, $6, $7, $8)
			ON CONFLICT (tenant, participant_id, board, room, kind) DO UPDATE SET reason = excluded.reason,
				created_by = excluded.created_by, created_at = now(), expires_at = excluded.expires_at
			RETURNING id`,
			tenant, v.Participant, v.Board, v.Room, string(v.Kind), v.Reason, v.CreatedBy, v.ExpiresAt).Scan(&id); err != nil {
			return err
		}
		// Not through `fromSanctions`: one that ends this very moment is answered, too.
		rows, err := tx.Query(ctx, `SELECT `+sanctionColumns+` FROM sanctions s
			LEFT JOIN participants p ON p.tenant = s.tenant AND p.id = s.participant_id
			WHERE s.tenant = $1 AND s.id = $2`, tenant, id)
		if err != nil {
			return err
		}
		if out, err = pgx.CollectExactlyOneRow(rows, scanSanction); err != nil {
			return err
		}
		return logStaff(ctx, tx, tenant, StaffAction{
			Actor: v.CreatedBy, Action: string(v.Kind), Board: deref(v.Board), Room: deref(v.Room),
			Participant: v.Participant, Detail: map[string]any{"reason": v.Reason, "expires_at": out.ExpiresAt},
		})
	})
	s.ForgetStanding(tenant, v.Participant)
	return out, explain(err)
}

// DeleteSanction lifts a ban, with a board only one of that board or of a room there, and not
// one of the whole tenant.
func (s *Store) DeleteSanction(ctx context.Context, tenant, board string, id int64, actor string) (StaffAction, error) {
	return s.deleteStanding(ctx, `DELETE FROM sanctions WHERE tenant = $1 AND id = $2`+ofBoard+`
		RETURNING participant_id, board, room, kind`, tenant, board, id, actor, "un")
}

// PutGrant gives a role. Giving it again changes nothing but who gave it.
func (s *Store) PutGrant(ctx context.Context, tenant string, v Grant) (Grant, error) {
	var out Grant
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var id int64
		if err := tx.QueryRow(ctx, `
			INSERT INTO grants (tenant, participant_id, board, room, role, created_by)
			VALUES ($1, $2, $3, coalesce($4, ''), $5, $6)
			ON CONFLICT (tenant, participant_id, board, room, role)
				DO UPDATE SET created_by = excluded.created_by, created_at = now()
			RETURNING id`,
			tenant, v.Participant, v.Board, v.Room, v.Role, v.CreatedBy).Scan(&id); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT `+grantColumns+fromGrants+` AND g.id = $2`, tenant, id)
		if err != nil {
			return err
		}
		if out, err = pgx.CollectExactlyOneRow(rows, scanGrant); err != nil {
			return err
		}
		return logStaff(ctx, tx, tenant, StaffAction{
			Actor: v.CreatedBy, Action: "grant", Board: v.Board, Room: deref(v.Room),
			Participant: v.Participant, Detail: map[string]any{"role": v.Role},
		})
	})
	s.ForgetStanding(tenant, v.Participant)
	return out, explain(err)
}

func (s *Store) DeleteGrant(ctx context.Context, tenant, board string, id int64, actor string) (StaffAction, error) {
	return s.deleteStanding(ctx, `DELETE FROM grants WHERE tenant = $1 AND id = $2`+ofBoard+`
		RETURNING participant_id, board, room, role`, tenant, board, id, actor, "revoke")
}

// deleteStanding returns what it logged, which says whose it was and where.
func (s *Store) deleteStanding(ctx context.Context, sql, tenant, board string, id int64, actor, action string) (StaffAction, error) {
	a := StaffAction{Actor: actor, Action: action}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var kind string
		err := tx.QueryRow(ctx, sql, tenant, id, board).Scan(&a.Participant, &a.Board, &a.Room, &kind)
		if errors.Is(err, pgx.ErrNoRows) {
			return refuse("not_found", "no such id")
		}
		if err != nil {
			return err
		}
		if action == "un" {
			a.Action += kind // unban, unmute
		} else {
			a.Detail = map[string]any{"role": kind}
		}
		return logStaff(ctx, tx, tenant, a)
	})
	if a.Participant != "" {
		s.ForgetStanding(tenant, a.Participant)
	}
	return a, err
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
