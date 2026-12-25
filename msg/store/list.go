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
	// Floor is the first seq that the reader gets to see, if not all.
	Floor int64
	// Reader, when set, gets its own reactions with each message.
	Reader string
}

// At is the seq that the cursor is of.
func (q *MessagesQuery) At() int64 {
	_, seq, _ := parseCursor(q.Order, q.Cursor)
	return seq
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
	mine := `NULL::json`
	if q.Reader != "" {
		mine = `CASE WHEN score > 0 THEN (SELECT json_object_agg(r.key, r.id) FROM events r
			WHERE r.room_id = events.room_id AND r.target = events.id AND r.sender_id = ` + arg(q.Reader) + `
				AND r.type = 'm.reaction' AND NOT r.redacted) END`
	}
	sql := `SELECT (SELECT head_seq` + ofRoom + `), (SELECT created_at` + ofRoom + `), ` + mine + `, ` + eventColumns + ` FROM events WHERE room_id = ` + roomID + ` AND type = 'm.message'`
	if q.Thread != nil {
		sql += ` AND thread = ` + arg(*q.Thread)
	} else {
		sql += ` AND thread IS NULL`
	}
	if q.Floor > 1 {
		sql += ` AND seq >= ` + arg(q.Floor)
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
			var mine map[string]string
			e, err := scanEventAfter(row, &page.HeadSeq, &created, &mine)
			e.MyReactions = mine
			return e, err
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
	if err := s.addMyVotes(ctx, k, page.Events, q.Reader); err != nil {
		return nil, err
	}
	return page, nil
}

// PageMark tells of a page that was read for no reader in particular what it takes to know
// whether somebody would get the same.
type PageMark struct {
	head       int64
	generation *string
	// rated and polls are the ids of messages with reactions, and with votes.
	rated, polls []string
	// held are the senders of messages that are hidden from the others.
	held []string
}

// Mark is to be taken before [Event.Conceal].
func (p *MessagesPage) Mark() PageMark {
	m := PageMark{head: p.HeadSeq, generation: p.Generation}
	for _, e := range p.Events {
		if e.Score > 0 {
			m.rated = append(m.rated, e.ID)
		}
		if e.Poll != nil && e.Poll.Voters > 0 {
			m.polls = append(m.polls, e.ID)
		}
		if e.Held {
			m.held = append(m.held, e.Sender.ID)
		}
	}
	return m
}

// CheckPage reports whether the log is where it was when the page was read, and whether the
// reader, which may be empty, has something of its own on the page: a reaction, a vote, a
// message that is hidden from others, or anything in the room that only it knows of.
func (s *Store) CheckPage(ctx context.Context, k RoomKey, m *PageMark, reader string) (same, own bool, err error) {
	if reader != "" && slices.Contains(m.held, reader) {
		return false, true, nil
	}
	// One look at an index for each message, by LATERAL and LIMIT. Asked with target = ANY,
	// PostgreSQL reads the index of the whole room instead.
	of := func(ids, typ string) string {
		return ` OR EXISTS (SELECT 1 FROM unnest(` + ids + `::uuid[]) AS t (id), LATERAL (SELECT 1 FROM events e
			WHERE e.room_id = r.id AND e.target = t.id AND e.sender_id = $4 AND e.type = '` + typ + `' AND NOT e.redacted LIMIT 1) one)`
	}
	var (
		head    int64
		created *time.Time
	)
	err = s.pool.QueryRow(ctx, `SELECT head_seq, created_at,
			EXISTS (SELECT 1 FROM held h WHERE h.room_id = r.id AND h.sender_id = $4 AND h.cause = 'shadow')`+
		of("$5", TypeReaction)+of("$6", TypeVote)+`
		FROM rooms r WHERE tenant = $1 AND board = $2 AND key = $3`,
		k.Tenant, k.Board, k.Room, reader, m.rated, m.polls).Scan(&head, &created, &own)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return false, false, err
	}
	return head == m.head && deref(generation(created)) == deref(m.generation), own, nil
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
