package store

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
)

// RoomKey is the name of a room, which may or may not exist.
type RoomKey struct {
	Tenant string
	Board  string
	Room   string
}

type Room struct {
	ID       int64
	HeadSeq  int64
	FloorSeq int64
	// Write and React override the board's policy when they are not empty.
	Write directory.Access
	React directory.Access
	// Closed rooms take nothing but redactions.
	Closed  bool
	Created time.Time
}

// Generation tells the lives of a room that is deleted and written again apart. It
// is nil when there is no room. It is made of the time and not of the id, since ids
// are counted over all tenants and would tell each how busy the others are.
func (r *Room) Generation() *string {
	if !r.Exists() {
		return nil
	}
	g := strconv.FormatInt(r.Created.UnixMicro(), 36)
	return &g
}

// noRoom is what a room that nobody wrote to looks like.
var noRoom = Room{FloorSeq: 1}

func (r *Room) Exists() bool { return r.ID != 0 }

const (
	roomColumns = `id, head_seq, floor_seq, coalesce(write_policy, ''), coalesce(react_policy, ''), closed, created_at`
	selectRoom  = `SELECT ` + roomColumns + ` FROM rooms WHERE tenant = $1 AND board = $2 AND key = $3`
	// roomID resolves the room of a query whose first three arguments are its key.
	roomID = `(SELECT id FROM rooms WHERE tenant = $1 AND board = $2 AND key = $3)`
)

func scanRoom(row pgx.Row) (Room, error) {
	var r Room
	err := row.Scan(&r.ID, &r.HeadSeq, &r.FloorSeq, &r.Write, &r.React, &r.Closed, &r.Created)
	if errors.Is(err, pgx.ErrNoRows) {
		return noRoom, nil
	}
	return r, err
}

// Room reads the room as it is now.
func (s *Store) Room(ctx context.Context, k RoomKey) (Room, error) {
	r, err := scanRoom(s.pool.QueryRow(ctx, selectRoom, k.Tenant, k.Board, k.Room))
	if err == nil {
		s.rooms.put(k, r)
	}
	return r, err
}

// RoomPolicy is [Store.Room] from memory when it was read within [RoomCacheTTL].
// Only its id and policy mean anything. That a room does not exist is remembered
// as well.
func (s *Store) RoomPolicy(ctx context.Context, k RoomKey) (Room, error) {
	if r, ok := s.rooms.get(k); ok {
		return r, nil
	}
	return s.Room(ctx, k)
}

// ForgetRoom drops what is remembered of a room that was changed or deleted.
func (s *Store) ForgetRoom(k RoomKey) { s.rooms.drop(k) }

func (s *Store) ensureRoom(ctx context.Context, k RoomKey) (Room, error) {
	r, err := s.RoomPolicy(ctx, k)
	if err != nil || r.Exists() {
		return r, err
	}
	if _, err := s.pool.Exec(ctx,
		`INSERT INTO rooms (tenant, board, key) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
		k.Tenant, k.Board, k.Room); err != nil {
		return noRoom, explain(err)
	}
	return s.Room(ctx, k)
}

type participantKey struct{ tenant, id string }

func (s *Store) ensureParticipant(ctx context.Context, tenant string, p *session.Participant) error {
	k := participantKey{tenant, p.ID}
	if name, ok := s.participants.get(k); ok && name == p.Name {
		return nil
	}
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO participants (tenant, id, kind, subject, name) VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (tenant, id) DO UPDATE SET name = excluded.name, last_seen = now()`,
		tenant, p.ID, string(p.Kind), p.Subject, p.Name); err != nil {
		return explain(err)
	}
	s.participants.put(k, p.Name)
	return nil
}

// ReadSeq is up to where a participant has read.
func (s *Store) ReadSeq(ctx context.Context, k RoomKey, participant string) (int64, error) {
	var seq int64
	err := s.pool.QueryRow(ctx,
		`SELECT seq FROM read_markers WHERE room_id = `+roomID+` AND participant_id = $4`,
		k.Tenant, k.Board, k.Room, participant).Scan(&seq)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	return seq, err
}

// MarkRead moves a participant's marker forward, up to the head of the room, and
// returns where it is.
func (s *Store) MarkRead(ctx context.Context, k RoomKey, participant string, seq int64) (int64, error) {
	err := s.pool.QueryRow(ctx, `
		INSERT INTO read_markers AS m (room_id, participant_id, seq)
		SELECT id, $4, least($5::bigint, head_seq) FROM rooms WHERE tenant = $1 AND board = $2 AND key = $3
		ON CONFLICT (room_id, participant_id)
		DO UPDATE SET seq = greatest(m.seq, excluded.seq), updated_at = now()
		RETURNING seq`,
		k.Tenant, k.Board, k.Room, participant, seq).Scan(&seq)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	return seq, err
}
