package store

import (
	"context"
	"encoding/base64"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"
)

// Log reads events of every type. With before it is the ones right before it in
// descending order, else the ones right after `after` in ascending order. The room
// is as it was no later than the events.
func (s *Store) Log(ctx context.Context, k RoomKey, after int64, before *int64, limit int) (Room, []*Event, error) {
	cond, seq := `seq > $4 ORDER BY seq`, after
	if before != nil {
		cond, seq = `seq < $4 ORDER BY seq DESC`, *before
	}
	var (
		room   Room
		events []*Event
	)
	b := &pgx.Batch{}
	b.Queue(selectRoom, k.Tenant, k.Board, k.Room).QueryRow(func(row pgx.Row) (err error) {
		room, err = scanRoom(row)
		return err
	})
	b.Queue(`SELECT `+eventColumns+` FROM events WHERE room_id = `+roomID+` AND `+cond+` LIMIT $5`,
		k.Tenant, k.Board, k.Room, seq, limit).Query(func(rows pgx.Rows) (err error) {
		events, err = pgx.CollectRows(rows, scanEvent)
		return err
	})
	err := s.pool.SendBatch(ctx, b).Close()
	for _, e := range events {
		room.HeadSeq = max(room.HeadSeq, e.Seq)
	}
	return room, events, err
}

type Order string

const (
	OrderNew Order = "new"
	OrderOld Order = "old"
	OrderTop Order = "top"
)

type MessagesQuery struct {
	Order Order
	// Thread lists the replies of a message instead of the top level.
	Thread *string
	Cursor string
	Limit  int
	// Reader, when set, gets its own reactions with each message.
	Reader string
}

// Messages reads a page of messages with their summaries, and the cursor of the
// next page, which is empty at the end.
func (s *Store) Messages(ctx context.Context, k RoomKey, q MessagesQuery) ([]*Event, string, error) {
	args := []any{k.Tenant, k.Board, k.Room}
	arg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}

	sql := `SELECT ` + eventColumns + ` FROM events WHERE room_id = ` + roomID + ` AND type = 'm.message'`
	if q.Thread != nil {
		sql += ` AND thread = ` + arg(*q.Thread)
	} else {
		sql += ` AND thread IS NULL`
	}
	score, seq, err := parseCursor(q.Order, q.Cursor)
	if err != nil {
		return nil, "", err
	}
	switch q.Order {
	case OrderNew:
		if q.Cursor != "" {
			sql += ` AND seq < ` + arg(seq)
		}
		sql += ` ORDER BY seq DESC`
	case OrderOld:
		if q.Cursor != "" {
			sql += ` AND seq > ` + arg(seq)
		}
		sql += ` ORDER BY seq`
	case OrderTop:
		if q.Cursor != "" {
			sql += ` AND (score, seq) < (` + arg(score) + `, ` + arg(seq) + `)`
		}
		sql += ` ORDER BY score DESC, seq DESC`
	default:
		return nil, "", refuse("invalid", "unknown order %q", q.Order)
	}
	sql += ` LIMIT ` + arg(q.Limit+1)

	rows, err := s.pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, "", explain(err)
	}
	events, err := pgx.CollectRows(rows, scanEvent)
	if err != nil {
		return nil, "", explain(err)
	}
	next := ""
	if len(events) > q.Limit {
		events = events[:q.Limit]
		next = makeCursor(q.Order, events[q.Limit-1])
	}
	if q.Reader != "" {
		err = s.addMyReactions(ctx, k, q.Reader, events)
	}
	return events, next, err
}

func (s *Store) addMyReactions(ctx context.Context, k RoomKey, reader string, events []*Event) error {
	byID := map[string]*Event{}
	for _, e := range events {
		if e.Score > 0 {
			byID[e.ID] = e
		}
	}
	if len(byID) == 0 {
		return nil
	}
	ids := make([]string, 0, len(byID))
	for id := range byID {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	rows, err := s.pool.Query(ctx, `
		SELECT target::text, key, id::text FROM events
		WHERE room_id = `+roomID+` AND type = 'm.reaction' AND NOT redacted
			AND target = ANY($4::uuid[]) AND sender_id = $5`,
		k.Tenant, k.Board, k.Room, ids, reader)
	if err != nil {
		return err
	}
	var target, key, id string
	_, err = pgx.ForEachRow(rows, []any{&target, &key, &id}, func() error {
		e := byID[target]
		if e.MyReactions == nil {
			e.MyReactions = map[string]string{}
		}
		e.MyReactions[key] = id
		return nil
	})
	return err
}

func makeCursor(o Order, e *Event) string {
	return base64.RawURLEncoding.EncodeToString(fmt.Appendf(nil, "%s %d %d", o, e.Score, e.Seq))
}

func parseCursor(o Order, s string) (score int, seq int64, err error) {
	if s == "" {
		return 0, 0, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(s)
	var of Order
	if err == nil {
		_, err = fmt.Sscanf(string(raw), "%s %d %d", &of, &score, &seq)
	}
	if err != nil || of != o {
		return 0, 0, refuse("invalid", "the cursor is not one of this list")
	}
	return score, seq, nil
}
