package store

import (
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

// relates is the condition of the index events_related. Whatever else has a target is told of
// where its effect is: votes, whose senders may be secret, with the poll, and pins, previews and
// holds with the message.
const relates = `NOT redacted AND (type IN ('m.reaction', 'm.edit') OR type NOT LIKE 'm.%')`

// Relates reports whether events of a type are listed by [Store.Relations]. It says what relates
// does in SQL.
func Relates(typ string) bool {
	return typ == TypeReaction || typ == TypeEdit || !strings.HasPrefix(typ, "m.")
}

type RelationsQuery struct {
	// Target is the id of the event that the others relate to.
	Target string
	// Type and Key take only events with these, unless empty.
	Type, Key string
	Cursor    string
	Limit     int
	// Floor is the first seq that the reader gets to see, if not all.
	Floor int64
	// Own are the events that only the reader knows of, see [Store.Shadows].
	Own []*Event
}

func (rq *RelationsQuery) has(e *Event) bool {
	return deref(e.Target) == rq.Target && !e.Redacted && Relates(e.Type) &&
		(rq.Type == "" || e.Type == rq.Type) && (rq.Key == "" || deref(e.Key) == rq.Key)
}

// sql is the statement for a page, which begins below a seq when there is a cursor.
func (rq *RelationsQuery) sql(k RoomKey, before int64) (string, []any) {
	q := &query{args: []any{k.Tenant, k.Board, k.Room, rq.Target}}
	sql := `SELECT ` + eventColumns + ` FROM events WHERE room_id = ` + roomID + ` AND target = $4 AND ` + relates
	switch {
	case rq.Key != "":
		// Reactions alone have one, so the type goes without saying. Said, PostgreSQL may take
		// the index events_reaction, and sort all that have the key.
		sql += ` AND key = ` + q.arg(rq.Key)
	case rq.Type != "":
		sql += ` AND type = ` + q.arg(rq.Type)
	}
	if rq.Floor > 1 {
		sql += ` AND seq >= ` + q.arg(rq.Floor)
	}
	if rq.Cursor != "" {
		sql += ` AND seq < ` + q.arg(before)
	}
	if rq.Key == "" {
		// Not in the order of any index: PostgreSQL would go through the room from its end instead,
		// in the hope to come by enough of them.
		return sql + ` ORDER BY seq + 0 DESC LIMIT ` + q.arg(rq.Limit+1), q.args
	}
	sql += ` ORDER BY seq DESC LIMIT ` + q.arg(rq.Limit+1)
	return sql, q.args
}

// Relations lists the events that have another as their target and still hold, the newest first.
// An event that is redacted has none, and one that the reader may not see is not there.
func (s *Store) Relations(ctx context.Context, k RoomKey, rq RelationsQuery) ([]*Event, string, error) {
	const list = "relations"
	before := int64(0)
	if rq.Cursor != "" {
		if err := decodeCursor(rq.Cursor, list, &before); err != nil {
			return nil, "", err
		}
	}
	sql, args := rq.sql(k, before)
	there := slices.ContainsFunc(rq.Own, func(e *Event) bool { return e.ID == rq.Target && !e.Redacted })
	var es []*Event
	b := &pgx.Batch{}
	b.Queue(`SELECT seq, redacted FROM events WHERE room_id = `+roomID+` AND id = $4`,
		k.Tenant, k.Board, k.Room, rq.Target).QueryRow(func(row pgx.Row) error {
		var (
			seq      int64
			redacted bool
		)
		err := row.Scan(&seq, &redacted)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		there = there || seq >= rq.Floor && !redacted
		return err
	})
	b.Queue(sql, args...).Query(func(rows pgx.Rows) (err error) {
		es, err = pgx.CollectRows(rows, scanEvent)
		return err
	})
	if err := s.pool.SendBatch(ctx, b).Close(); err != nil {
		return nil, "", explain(err)
	}
	if !there {
		return nil, "", refuse("not_found", "no such event in the room")
	}
	es, next := cut(es, rq.Limit, func(e *Event) string { return encodeCursor(list, e.Seq) })

	// A shadow comes with the event of the log that got the same seq, or else on the page
	// that goes past it, which may be over the limit by them.
	after := int64(0)
	if next != "" {
		after = es[len(es)-1].Seq
	}
	return Overlay(es, rq.Own, true, false, func(e *Event) bool {
		return rq.has(e) && e.Seq > after && (rq.Cursor == "" || e.Seq <= before)
	}), next, nil
}
