package store

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"slices"
	"time"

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

// MessagesPage is a page of messages with their summaries.
type MessagesPage struct {
	Events []*Event
	// Next is the cursor of the next page, empty at the end.
	Next string
	// HeadSeq is where the log was at the moment of the page: the summaries count
	// all events up to it and none after.
	HeadSeq int64
	// Generation is that of [Room.Generation], of the same moment.
	Generation *string
}

func (s *Store) Messages(ctx context.Context, k RoomKey, q MessagesQuery) (*MessagesPage, error) {
	args := []any{k.Tenant, k.Board, k.Room}
	arg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}

	// The head is read by the same statement, and so of the same moment.
	const ofRoom = ` FROM rooms WHERE tenant = $1 AND board = $2 AND key = $3`
	sql := `SELECT (SELECT head_seq` + ofRoom + `), (SELECT created_at` + ofRoom + `), ` + eventColumns + ` FROM events WHERE room_id = ` + roomID + ` AND type = 'm.message'`
	if q.Thread != nil {
		sql += ` AND thread = ` + arg(*q.Thread)
	} else {
		sql += ` AND thread IS NULL`
	}
	score, seq, err := parseCursor(q.Order, q.Cursor)
	if err != nil {
		return nil, err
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
		return nil, refuse("invalid", "unknown order %q", q.Order)
	}
	sql += ` LIMIT ` + arg(q.Limit+1)

	page := &MessagesPage{}
	var created *time.Time
	b := &pgx.Batch{}
	// An empty page has no row to tell the head. The head before it will do then: what
	// came since is on no page and is taken for new.
	b.Queue(`SELECT head_seq, created_at`+ofRoom, k.Tenant, k.Board, k.Room).
		QueryRow(func(row pgx.Row) error {
			if err := row.Scan(&page.HeadSeq, &created); !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			return nil
		})
	b.Queue(sql, args...).Query(func(rows pgx.Rows) (err error) {
		page.Events, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (*Event, error) {
			return scanEventAfter(row, &page.HeadSeq, &created)
		})
		return err
	})
	if err := s.pool.SendBatch(ctx, b).Close(); err != nil {
		return nil, explain(err)
	}
	page.Generation = generation(created)
	if len(page.Events) > q.Limit {
		page.Events = page.Events[:q.Limit]
		page.Next = makeCursor(q.Order, page.Events[q.Limit-1])
	}
	if q.Reader != "" {
		if err := s.addMyReactions(ctx, k, q.Reader, page.Events); err != nil {
			return nil, err
		}
	}
	return page, nil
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
	if err != nil || of != o || score != int(int32(score)) {
		return 0, 0, refuse("invalid", "the cursor is not one of this list")
	}
	return score, seq, nil
}
