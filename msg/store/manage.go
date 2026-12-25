package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
)

// RoomInfo is a room as staff see it.
type RoomInfo struct {
	Board    string `json:"board"`
	Room     string `json:"room"`
	HeadSeq  int64  `json:"head_seq"`
	FloorSeq int64  `json:"floor_seq"`
	// Events is how many seqs are kept. There are fewer events when a sweep took
	// reactions and edits along with what they were on.
	Events int64 `json:"events"`
	// Messages are those kept and not redacted.
	Messages int64 `json:"messages"`
	Bytes    int64 `json:"bytes"`
	// Write and React are the overrides, null when the room follows its board.
	Write *directory.Access `json:"write"`
	React *directory.Access `json:"react"`
	// Moderation is an override as well.
	Moderation *directory.ModerationMode `json:"moderation"`
	// SlowMode is one, too.
	SlowMode *int `json:"slow_mode"`
	Closed   bool `json:"closed"`
	// Access is an override, too.
	Access *directory.RoomAccess `json:"access"`
	// History is since_join when members read from where they joined, or else all.
	History string `json:"history"`
	// Direct is for how many people a conversation was opened, null for a room.
	Direct    *int      `json:"direct"`
	Title     string    `json:"title"`
	CreatedAt time.Time `json:"created_at"`
	// LastActivity is null when nothing was ever written.
	LastActivity *time.Time `json:"last_activity"`

	id      int64
	updated time.Time
}

const roomInfoColumns = `id, board, key, head_seq, floor_seq, greatest(head_seq - floor_seq + 1, 0), messages, bytes,
	write_policy, react_policy, moderation, closed, created_at, updated_at, access,
	CASE WHEN since_join THEN '` + HistorySinceJoin + `' ELSE '` + HistoryAll + `' END, nullif(direct, 0), title, slow_mode`

func scanRoomInfo(row pgx.CollectableRow) (RoomInfo, error) {
	var r RoomInfo
	err := row.Scan(&r.id, &r.Board, &r.Room, &r.HeadSeq, &r.FloorSeq, &r.Events, &r.Messages, &r.Bytes,
		&r.Write, &r.React, &r.Moderation, &r.Closed, &r.CreatedAt, &r.updated,
		&r.Access, &r.History, &r.Direct, &r.Title, &r.SlowMode)
	r.CreatedAt, r.updated = r.CreatedAt.UTC(), r.updated.UTC()
	if r.HeadSeq > 0 {
		r.LastActivity = &r.updated
	}
	return r, err
}

var errNoRoom = refuse("not_found", "no such room")

func (s *Store) RoomInfo(ctx context.Context, k RoomKey) (RoomInfo, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+roomInfoColumns+` FROM rooms WHERE tenant = $1 AND board = $2 AND key = $3`,
		k.Tenant, k.Board, k.Room)
	if err != nil {
		return RoomInfo{}, err
	}
	r, err := pgx.CollectExactlyOneRow(rows, scanRoomInfo)
	if errors.Is(err, pgx.ErrNoRows) {
		return r, errNoRoom
	}
	return r, err
}

type RoomOrder string

const (
	// RoomsByName follows an index.
	RoomsByName RoomOrder = "name"
	// RoomsByActivity sorts all rooms of the board: an index on what every send
	// changes would cost every send.
	RoomsByActivity RoomOrder = "recent"
)

type RoomsQuery struct {
	Order  RoomOrder
	Prefix string
	Cursor string
	Limit  int
}

// Rooms lists the rooms of a board.
func (s *Store) Rooms(ctx context.Context, tenant, board string, rq RoomsQuery) ([]RoomInfo, string, error) {
	q := &query{args: []any{tenant, board}}
	sql := `SELECT ` + roomInfoColumns + ` FROM rooms WHERE tenant = $1 AND board = $2`
	if rq.Prefix != "" {
		sql += ` AND starts_with(key, ` + q.arg(rq.Prefix) + `)`
	}
	list := "rooms/" + string(rq.Order)
	var cursor func(RoomInfo) string
	switch rq.Order {
	case RoomsByName:
		if rq.Cursor != "" {
			var name string
			if err := decodeCursor(rq.Cursor, list, &name); err != nil {
				return nil, "", err
			}
			sql += ` AND key > ` + q.arg(name)
		}
		sql += ` ORDER BY key`
		cursor = func(r RoomInfo) string { return encodeCursor(list, r.Room) }
	case RoomsByActivity:
		if rq.Cursor != "" {
			var (
				at time.Time
				id int64
			)
			if err := decodeCursor(rq.Cursor, list, &at, &id); err != nil {
				return nil, "", err
			}
			sql += ` AND (updated_at, id) < (` + q.arg(at) + `, ` + q.arg(id) + `)`
		}
		sql += ` ORDER BY updated_at DESC, id DESC`
		cursor = func(r RoomInfo) string { return encodeCursor(list, r.updated, r.id) }
	default:
		return nil, "", refuse("invalid", "order is name or recent")
	}
	rows, err := s.pool.Query(ctx, sql+` LIMIT `+q.arg(rq.Limit+1), q.args...)
	if err != nil {
		return nil, "", explain(err)
	}
	out, err := pgx.CollectRows(rows, scanRoomInfo)
	if err != nil {
		return nil, "", explain(err)
	}
	out, next := cut(out, rq.Limit, cursor)
	return out, next, nil
}

// RoomPatch is what to change of a room. Nil leaves it, and an empty policy goes
// back to the board's.
type RoomPatch struct {
	Write      *directory.Access
	React      *directory.Access
	Closed     *bool
	Moderation *directory.ModerationMode
	// SlowMode is in seconds, and goes back to the board's when it is negative.
	SlowMode  *int
	Access    *directory.RoomAccess
	SinceJoin *bool
	Title     *string
}

// SetRoom changes a room, and creates it when nobody wrote to it yet, so that it
// can be set up before anybody does.
func (s *Store) SetRoom(ctx context.Context, k RoomKey, p RoomPatch, actor string) (RoomInfo, error) {
	var out RoomInfo
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			INSERT INTO rooms AS r (tenant, board, key, write_policy, react_policy, closed, moderation, access, since_join, title, slow_mode)
			VALUES ($1, $2, $3, nullif($4::text, ''), nullif($5::text, ''), coalesce($6::boolean, false), nullif($7::text, ''),
				nullif($8::text, ''), coalesce($9::boolean, false), coalesce($10::text, ''),
				CASE WHEN $11::integer >= 0 THEN $11::integer END)
			ON CONFLICT (tenant, board, key) DO UPDATE SET
				write_policy = CASE WHEN $4::text IS NULL THEN r.write_policy ELSE excluded.write_policy END,
				react_policy = CASE WHEN $5::text IS NULL THEN r.react_policy ELSE excluded.react_policy END,
				closed = coalesce($6::boolean, r.closed),
				moderation = CASE WHEN $7::text IS NULL THEN r.moderation ELSE excluded.moderation END,
				access = CASE WHEN $8::text IS NULL THEN r.access ELSE excluded.access END,
				since_join = coalesce($9::boolean, r.since_join),
				title = coalesce($10::text, r.title),
				slow_mode = CASE WHEN $11::integer IS NULL THEN r.slow_mode ELSE excluded.slow_mode END,
				shadow = false
			WHERE r.direct = 0 OR $8::text IS NULL AND $9::boolean IS NULL
			RETURNING `+roomInfoColumns,
			k.Tenant, k.Board, k.Room, (*string)(p.Write), (*string)(p.React), p.Closed, (*string)(p.Moderation),
			(*string)(p.Access), p.SinceJoin, p.Title, p.SlowMode)
		if err != nil {
			return err
		}
		if out, err = pgx.CollectExactlyOneRow(rows, scanRoomInfo); errors.Is(err, pgx.ErrNoRows) {
			return refuse("invalid", "who reads a conversation does not change")
		} else if err != nil {
			return err
		}
		detail := map[string]any{}
		if p.Write != nil {
			detail["write"] = out.Write
		}
		if p.React != nil {
			detail["react"] = out.React
		}
		if p.Moderation != nil {
			detail["moderation"] = out.Moderation
		}
		if p.SlowMode != nil {
			detail["slow_mode"] = out.SlowMode
		}
		if p.Access != nil {
			detail["access"] = out.Access
		}
		if p.SinceJoin != nil {
			detail["history"] = out.History
		}
		if p.Title != nil {
			detail["title"] = out.Title
		}
		if p.Closed != nil {
			detail["closed"] = out.Closed
		}
		return logStaff(ctx, tx, k.Tenant, StaffAction{
			Actor: actor, Action: "set_room", Board: k.Board, Room: k.Room, Detail: detail,
		})
	})
	s.ForgetRoom(k)
	return out, explain(err)
}

// DeleteRoom removes a room with everything in it. Bans and grants that name it
// stay.
func (s *Store) DeleteRoom(ctx context.Context, k RoomKey, actor string) error {
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var head int64
		err := tx.QueryRow(ctx, `DELETE FROM rooms WHERE tenant = $1 AND board = $2 AND key = $3 RETURNING head_seq`,
			k.Tenant, k.Board, k.Room).Scan(&head)
		if errors.Is(err, pgx.ErrNoRows) {
			return errNoRoom
		}
		if err != nil {
			return err
		}
		return logStaff(ctx, tx, k.Tenant, StaffAction{
			Actor: actor, Action: "delete_room", Board: k.Board, Room: k.Room,
			Detail: map[string]any{"head_seq": head},
		})
	})
	s.ForgetRoom(k)
	return err
}

// staff is the sender of what staff do. Readers do not get to know who of them it
// was; the staff log does.
var staff = session.Participant{
	ID: "staff", Kind: session.KindStaff, Name: "staff", Roles: []string{session.RoleModerator},
}

// redactAs redacts anybody's event as staff, without a word in the log.
func (s *Store) redactAs(ctx context.Context, k RoomKey, target string) (*Event, error) {
	id, err := uuid.NewV7()
	if err != nil {
		return nil, err
	}
	e, _, err := s.Append(ctx, k, &staff, Draft{ID: id.String(), Type: TypeRedaction, Target: &target})
	return e, err
}

// RedactByStaff redacts anybody's event.
func (s *Store) RedactByStaff(ctx context.Context, k RoomKey, target, reason, actor string) (*Event, error) {
	id, err := uuid.NewV7()
	if err != nil {
		return nil, err
	}
	e, _, err := s.Append(ctx, k, &staff, Draft{
		ID: id.String(), Type: TypeRedaction, Target: &target,
		Staff: &StaffAction{
			Actor: actor, Action: "redact", Board: k.Board, Room: k.Room, Event: target,
			Detail: map[string]any{"reason": reason},
		},
	})
	return e, err
}

// PinByStaff pins a message, or with [TypeUnpin] takes the pin off.
func (s *Store) PinByStaff(ctx context.Context, k RoomKey, typ, target, actor string) (*Event, error) {
	id, err := uuid.NewV7()
	if err != nil {
		return nil, err
	}
	e, _, err := s.Append(ctx, k, &staff, Draft{
		ID: id.String(), Type: typ, Target: &target,
		Staff: &StaffAction{
			Actor: actor, Action: strings.TrimPrefix(typ, "m."), Board: k.Board, Room: k.Room, Event: target,
		},
	})
	return e, err
}

// ParticipantInfo is a participant as staff see it.
type ParticipantInfo struct {
	ID   string       `json:"id"`
	Kind session.Kind `json:"kind"`
	Name string       `json:"name"`
	// User is the site's own id of a participant it vouched for.
	User      *string    `json:"user"`
	FirstSeen *time.Time `json:"first_seen"`
	LastSeen  *time.Time `json:"last_seen"`
}

const participantInfoColumns = `id, kind, name, CASE WHEN kind = 'user' THEN subject END, first_seen, last_seen`

func scanParticipantInfo(row pgx.CollectableRow) (ParticipantInfo, error) {
	var p ParticipantInfo
	err := row.Scan(&p.ID, &p.Kind, &p.Name, &p.User, &p.FirstSeen, &p.LastSeen)
	for _, t := range []*time.Time{p.FirstSeen, p.LastSeen} {
		if t != nil {
			*t = t.UTC()
		}
	}
	return p, err
}

type ParticipantsQuery struct {
	ID     string
	Name   string // a prefix, in any case
	Kind   session.Kind
	Cursor string
	Limit  int
}

var likeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

// Participants lists those who ever wrote: in the order of their names when they
// are looked for by name, or else the last seen first.
func (s *Store) Participants(ctx context.Context, tenant string, pq ParticipantsQuery) ([]ParticipantInfo, string, error) {
	q := &query{args: []any{tenant}}
	sql := `SELECT ` + participantInfoColumns + ` FROM participants WHERE tenant = $1`
	if pq.ID != "" {
		sql += ` AND id = ` + q.arg(pq.ID)
	}
	if pq.Kind != "" {
		sql += ` AND kind = ` + q.arg(string(pq.Kind))
	}
	const name = `lower(name) COLLATE "C"`
	var cursor func(ParticipantInfo) string
	if pq.Name != "" {
		sql += ` AND ` + name + ` LIKE lower(` + q.arg(likeEscaper.Replace(pq.Name)+"%") + `)`
		if pq.Cursor != "" {
			var last, id string
			if err := decodeCursor(pq.Cursor, "names", &last, &id); err != nil {
				return nil, "", err
			}
			sql += ` AND (` + name + `, id) > (lower(` + q.arg(last) + `), ` + q.arg(id) + `)`
		}
		sql += ` ORDER BY ` + name + `, id`
		cursor = func(p ParticipantInfo) string { return encodeCursor("names", p.Name, p.ID) }
	} else {
		if pq.Cursor != "" {
			var (
				at time.Time
				id string
			)
			if err := decodeCursor(pq.Cursor, "seen", &at, &id); err != nil {
				return nil, "", err
			}
			sql += ` AND (last_seen, id) < (` + q.arg(at) + `, ` + q.arg(id) + `)`
		}
		sql += ` ORDER BY last_seen DESC, id DESC`
		cursor = func(p ParticipantInfo) string { return encodeCursor("seen", p.LastSeen, p.ID) }
	}
	rows, err := s.pool.Query(ctx, sql+` LIMIT `+q.arg(pq.Limit+1), q.args...)
	if err != nil {
		return nil, "", explain(err)
	}
	out, err := pgx.CollectRows(rows, scanParticipantInfo)
	if err != nil {
		return nil, "", explain(err)
	}
	out, next := cut(out, pq.Limit, cursor)
	return out, next, nil
}

// OnBoard reports whether somebody wrote on a board, has something held there or is in one of
// its rooms. What was rejected counts for as long as it is remembered: whose it was is still
// the business of those who rejected it.
func (s *Store) OnBoard(ctx context.Context, tenant, board, participant string) (is bool, err error) {
	// The two of events are for the two indexes by sender.
	const wrote = `SELECT 1 FROM events e JOIN rooms r ON r.id = e.room_id
		WHERE e.sender_id = $3 AND r.tenant = $1 AND r.board = $2 AND e.type `
	err = s.pool.QueryRow(ctx, `SELECT EXISTS (`+wrote+`<> 'm.reaction') OR EXISTS (`+wrote+`= 'm.reaction')
		OR EXISTS (SELECT 1 FROM held WHERE tenant = $1 AND board = $2 AND sender_id = $3)
		OR EXISTS (SELECT 1 FROM room_members m JOIN rooms r ON r.id = m.room_id
			WHERE m.participant_id = $3 AND r.tenant = $1 AND r.board = $2)`, tenant, board, participant).Scan(&is)
	return is, explain(err)
}

// PlacedEvent is an event with where it is.
type PlacedEvent struct {
	Board string `json:"board"`
	Room  string `json:"room"`
	Event *Event `json:"event"`

	room int64
}

// EventsBy lists what a participant wrote and the reader gets to see, reactions aside, the
// latest first, on all boards of the tenant or on the one given.
func (s *Store) EventsBy(ctx context.Context, tenant, board, participant string, who Reader, cursor string, limit int) ([]PlacedEvent, string, error) {
	q := &query{args: []any{tenant, participant}}
	// Votes are left out as well, and that one was taken back, or the staff would know who
	// voted where nobody is to.
	where := `e.sender_id = $2 AND e.type <> 'm.reaction' AND e.extra -> 'vote' IS NULL AND r.tenant = $1 AND ` + q.visible(who, "r", "e.seq")
	if board != "" {
		where += ` AND r.board = ` + q.arg(board)
	}
	if cursor != "" {
		var (
			at        time.Time
			room, seq int64
		)
		if err := decodeCursor(cursor, "by", &at, &room, &seq); err != nil {
			return nil, "", err
		}
		where += ` AND (e.ts, e.room_id, e.seq) < (` + q.arg(at) + `, ` + q.arg(room) + `, ` + q.arg(seq) + `)`
	}
	rows, err := s.pool.Query(ctx, `
		SELECT placed_board, placed_room, placed_id, `+eventColumns+` FROM (
			SELECT e.*, r.board AS placed_board, r.key AS placed_room, r.id AS placed_id
			FROM events e JOIN rooms r ON r.id = e.room_id
			WHERE `+where+` ORDER BY e.ts DESC, e.room_id DESC, e.seq DESC LIMIT `+q.arg(limit+1)+`
		) AS events ORDER BY ts DESC, placed_id DESC, seq DESC`, q.args...)
	if err != nil {
		return nil, "", explain(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (p PlacedEvent, err error) {
		p.Event, err = scanEventAfter(row, &p.Board, &p.Room, &p.room)
		return p, err
	})
	if err != nil {
		return nil, "", explain(err)
	}
	out, next := cut(out, limit, func(p PlacedEvent) string {
		return encodeCursor("by", p.Event.TS, p.room, p.Event.Seq)
	})
	return out, next, nil
}

// PoolStat is about the connections to the database.
func (s *Store) PoolStat() *pgxpool.Stat { return s.pool.Stat() }
