package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

// RoomCount is how much there is in a room.
type RoomCount struct {
	Room string `json:"room"`
	// Messages are those kept and not redacted.
	Messages int64 `json:"messages"`
	HeadSeq  int64 `json:"head_seq"`
	// LastActivity is null when nothing was ever written.
	LastActivity *time.Time `json:"last_activity"`
}

// Counts answers for each of the names once, in their order. It reads the rows of
// the rooms and nothing of their logs.
func (s *Store) Counts(ctx context.Context, tenant, board string, names []string) ([]RoomCount, error) {
	at := make(map[string]int, len(names))
	out := make([]RoomCount, 0, len(names))
	for _, name := range names {
		if _, twice := at[name]; !twice {
			at[name] = len(out)
			out = append(out, RoomCount{Room: name})
		}
	}
	rows, err := s.pool.Query(ctx, `
		SELECT key, messages, head_seq, CASE WHEN head_seq > 0 THEN updated_at END FROM rooms
		WHERE tenant = $1 AND board = $2 AND key = ANY($3)`, tenant, board, names)
	if err != nil {
		return nil, explain(err)
	}
	var c RoomCount
	_, err = pgx.ForEachRow(rows, []any{&c.Room, &c.Messages, &c.HeadSeq, &c.LastActivity}, func() error {
		c.LastActivity = utc(c.LastActivity)
		out[at[c.Room]] = c
		return nil
	})
	return out, explain(err)
}

func utc(t *time.Time) *time.Time {
	if t == nil {
		return nil
	}
	u := t.UTC()
	return &u
}

// ListedRoom is a room of a list, and where its reader is in it.
type ListedRoom struct {
	Name string
	Room
	// Read is nil for who is not in the room.
	Read *int64
}

// Unread is how many seqs are kept past what was read, whatever they are.
func (r *ListedRoom) Unread() *int64 {
	if r.Read == nil {
		return nil
	}
	n := max(0, r.HeadSeq-max(*r.Read, r.FloorSeq-1))
	return &n
}

// Which rooms a [ReaderRoomsQuery] lists.
type Which string

const (
	// RoomsAll is every room of the board.
	RoomsAll Which = "all"
	// RoomsMine is those the reader has a marker in, which whoever writes gets.
	RoomsMine Which = "mine"
	// RoomsUnread is those of RoomsMine with something past the marker.
	RoomsUnread Which = "unread"
)

type ReaderRoomsQuery struct {
	Which Which
	Order RoomOrder
	// Reader is a participant, or empty when Which is RoomsAll.
	Reader string
	Cursor string
	Limit  int
}

// ReaderRooms lists rooms of a board for who reads them. Those of a participant are
// found by its markers and sorted, however many; for all of a board it is as costly
// as [Store.Rooms].
func (s *Store) ReaderRooms(ctx context.Context, tenant, board string, rq ReaderRoomsQuery) ([]ListedRoom, string, error) {
	q := &query{args: []any{tenant, board, rq.Reader}}
	join := ` LEFT JOIN `
	if rq.Which != RoomsAll {
		join = ` JOIN `
	}
	sql := `SELECT ` + roomColumns + `, key, m.seq FROM rooms r` + join + `
		(SELECT room_id, seq FROM read_markers WHERE participant_id = $3) m ON m.room_id = r.id
		WHERE r.tenant = $1 AND r.board = $2 AND NOT (r.shadow AND r.head_seq = 0)`
	if rq.Which == RoomsUnread {
		sql += ` AND r.head_seq > greatest(m.seq, r.floor_seq - 1)`
	}
	list := string(rq.Which) + "/" + string(rq.Order)
	var cursor func(ListedRoom) string
	switch rq.Order {
	case RoomsByName:
		if rq.Cursor != "" {
			var name string
			if err := decodeCursor(rq.Cursor, list, &name); err != nil {
				return nil, "", err
			}
			sql += ` AND r.key > ` + q.arg(name)
		}
		sql += ` ORDER BY r.key`
		cursor = func(r ListedRoom) string { return encodeCursor(list, r.Name) }
	case RoomsByActivity:
		if rq.Cursor != "" {
			var (
				at time.Time
				id int64
			)
			if err := decodeCursor(rq.Cursor, list, &at, &id); err != nil {
				return nil, "", err
			}
			sql += ` AND (r.updated_at, r.id) < (` + q.arg(at) + `, ` + q.arg(id) + `)`
		}
		sql += ` ORDER BY r.updated_at DESC, r.id DESC`
		cursor = func(r ListedRoom) string { return encodeCursor(list, r.Updated.UTC(), r.ID) }
	default:
		return nil, "", refuse("invalid", "order is recent or name")
	}
	rows, err := s.pool.Query(ctx, sql+` LIMIT `+q.arg(rq.Limit+1), q.args...)
	if err != nil {
		return nil, "", explain(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (r ListedRoom, err error) {
		err = row.Scan(append(r.Room.fields(), &r.Name, &r.Read)...)
		return r, err
	})
	if err != nil {
		return nil, "", explain(err)
	}
	out, next := cut(out, rq.Limit, cursor)
	return out, next, nil
}

// Mention is a message that names somebody.
type Mention struct {
	Room string `json:"room"`
	// Read says that the marker of who is mentioned is past it.
	Read  bool   `json:"read"`
	Event *Event `json:"event"`

	id int64
}

// Mentions lists the messages of a board that mention a participant, the newest first.
func (s *Store) Mentions(ctx context.Context, tenant, board, participant, cursor string, limit int) ([]Mention, string, error) {
	q := &query{args: []any{tenant, board, participant}}
	where := `tenant = $1 AND board = $2 AND participant_id = $3`
	if cursor != "" {
		var last int64
		if err := decodeCursor(cursor, "mentions", &last); err != nil {
			return nil, "", err
		}
		where += ` AND id < ` + q.arg(last)
	}
	limited := q.arg(limit + 1)
	rows, err := s.pool.Query(ctx, `
		SELECT placed_id, placed_room, placed_read, `+eventColumns+` FROM (
			SELECT e.*, n.id AS placed_id, r.key AS placed_room, coalesce(m.seq >= n.seq, false) AS placed_read
			FROM (SELECT id, room_id, seq FROM mentions WHERE `+where+` ORDER BY id DESC LIMIT `+limited+`) n
			JOIN events e ON e.room_id = n.room_id AND e.seq = n.seq
			JOIN rooms r ON r.id = n.room_id
			LEFT JOIN read_markers m ON m.room_id = n.room_id AND m.participant_id = $3
		) AS events ORDER BY placed_id DESC`, q.args...)
	if err != nil {
		return nil, "", explain(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (m Mention, err error) {
		m.Event, err = scanEventAfter(row, &m.id, &m.Room, &m.Read)
		return m, err
	})
	if err != nil {
		return nil, "", explain(err)
	}
	out, next := cut(out, limit, func(m Mention) string { return encodeCursor("mentions", m.id) })
	return out, next, nil
}
