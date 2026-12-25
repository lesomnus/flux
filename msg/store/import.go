package store

import (
	"cmp"
	"context"
	"errors"
	"maps"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/lesomnus/flux/msg/session"
)

// ErasedSender is who the sender of everything is that somebody wrote whose data was
// erased.
const ErasedSender = erased

// ImportEvent is an event that was written elsewhere. Its draft is expected to be checked,
// as that of [Store.Append].
type ImportEvent struct {
	Draft
	From session.Participant
	TS   time.Time
	// Redacted is of one whose text is gone. The redaction may follow, or not.
	Redacted bool
	// Line is what it is called in a refusal.
	Line int
}

// Imported is what came of an import.
type Imported struct {
	Events     int `json:"imported"`
	Duplicates int `json:"duplicates"`
	// Dangling are those that are about an event which is not in the room.
	Dangling int   `json:"dangling"`
	HeadSeq  int64 `json:"head_seq"`
}

// importedState is what later events have to know of an earlier one.
type importedState struct {
	typ, sender         string
	thread, target, key *string
	redacted, held      bool
}

// Import writes events after those of the room, with the times they have, all of them or
// none. Those whose id is in the room are left out. The room ends up as if they had been
// sent, but for what a send does to the world outside of it: no mention is listed, nobody
// has read anything, no usage is counted, and [Store.OnStored] does not hear of it.
// With private a room that is made for it is for members, and has none.
func (s *Store) Import(ctx context.Context, k RoomKey, events []ImportEvent, private bool, actor string) (Imported, error) {
	searched, err := s.searchedBoard(ctx, k.Tenant, k.Board)
	if err != nil {
		return Imported{}, err
	}
	var out Imported
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) (err error) {
		out, err = importEvents(ctx, tx, k, events, private, searched.id, actor)
		return err
	})
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23505" {
		return Imported{}, refuse("already", "somebody reacts twice to the same event with the same key")
	}
	if err != nil {
		return Imported{}, explain(err)
	}
	s.ForgetRoom(k)
	for _, e := range events {
		s.participants.drop(participantKey{k.Tenant, e.From.ID})
	}
	return out, nil
}

func importEvents(ctx context.Context, tx pgx.Tx, k RoomKey, events []ImportEvent, private bool, board int32, actor string) (out Imported, err error) {
	if _, err := tx.Exec(ctx, `INSERT INTO rooms (tenant, board, key, access)
		VALUES ($1, $2, $3, CASE WHEN $4 THEN 'members' END) ON CONFLICT DO NOTHING`, k.Tenant, k.Board, k.Room, private); err != nil {
		return out, err
	}
	// The room before its events, as a send does. Sends wait until this is over.
	var room, head int64
	if err := tx.QueryRow(ctx, `SELECT id, head_seq FROM rooms WHERE tenant = $1 AND board = $2 AND key = $3 FOR NO KEY UPDATE`,
		k.Tenant, k.Board, k.Room).Scan(&room, &head); err != nil {
		return out, err
	}
	before := head

	known, err := importedBefore(ctx, tx, room, events)
	if err != nil {
		return out, err
	}
	fresh := make([]*ImportEvent, 0, len(events))
	ids := make(map[string]bool, len(events))
	for i := range events {
		if e := &events[i]; known[e.ID] == nil && !ids[e.ID] {
			ids[e.ID] = true
			fresh = append(fresh, e)
		}
	}
	out.Duplicates = len(events) - len(fresh)
	out.HeadSeq = head
	if len(fresh) == 0 {
		return out, nil
	}
	if err := importParticipants(ctx, tx, k.Tenant, fresh); err != nil {
		return out, err
	}
	var last time.Time
	err = tx.QueryRow(ctx, `SELECT ts FROM events WHERE room_id = $1 ORDER BY seq DESC LIMIT 1`, room).Scan(&last)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return out, err
	}
	if e := fresh[0]; e.TS.Before(last) {
		return out, refuse("already", "line %d: the room has later events, and nothing can be put before them", e.Line)
	}

	b := &pgx.Batch{}
	var messages, bytes int64
	for _, e := range fresh {
		if e.TS.Before(last) {
			return out, refuse("invalid", "line %d: ts is before that of the event before it", e.Line)
		}
		last = e.TS
		head++
		by, found, err := importEvent(b, room, head, board, e, known)
		if err != nil {
			return out, err
		}
		if !found {
			out.Dangling++
		}
		messages += by
		bytes += e.size()
	}
	// Of an empty room `updated_at` is when it was set up.
	b.Queue(`UPDATE rooms SET head_seq = $2, bytes = bytes + $3, messages = greatest(messages + $4, 0),
		updated_at = CASE WHEN $5::bigint = 0 THEN $6 ELSE greatest(updated_at, $6) END WHERE id = $1`,
		room, head, bytes, messages, before, last)
	b.Queue(insertStaffLog, StaffAction{
		Actor: actor, Action: "import", Board: k.Board, Room: k.Room, Detail: map[string]any{"events": len(fresh)},
	}.args(ctx, k.Tenant)...)
	if err := tx.SendBatch(ctx, b).Close(); err != nil {
		return out, err
	}
	var pins int
	if err := tx.QueryRow(ctx, `SELECT cardinality(pins) FROM rooms WHERE id = $1`, room).Scan(&pins); err != nil {
		return out, err
	}
	if pins > MaxPins {
		return out, refuse("too_large", "the room would have %d pins", pins)
	}
	out.Events, out.HeadSeq = len(fresh), head
	return out, nil
}

func (e *ImportEvent) size() int64 {
	n := len(e.Content)
	if e.Body != nil {
		n += len(*e.Body)
	}
	return int64(n)
}

// importedBefore finds those of the events that are in the room, and what they are about.
func importedBefore(ctx context.Context, tx pgx.Tx, room int64, events []ImportEvent) (map[string]*importedState, error) {
	ids := make([]string, 0, 2*len(events))
	for _, e := range events {
		ids = append(ids, e.ID)
		for _, other := range []*string{e.Target, e.Thread} {
			if other != nil {
				ids = append(ids, *other)
			}
		}
	}
	rows, err := tx.Query(ctx, `SELECT id::text, type, sender_id, thread::text, target::text, key, redacted, held
		FROM events WHERE room_id = $1 AND id = ANY($2::uuid[])`, room, ids)
	if err != nil {
		return nil, err
	}
	known := map[string]*importedState{}
	var (
		id string
		o  importedState
	)
	_, err = pgx.ForEachRow(rows, []any{&id, &o.typ, &o.sender, &o.thread, &o.target, &o.key, &o.redacted, &o.held}, func() error {
		known[id] = new(o)
		return nil
	})
	return known, err
}

// importParticipants notes who wrote. The name somebody has is that of the last time they
// did, so an old one does not replace it.
func importParticipants(ctx context.Context, tx pgx.Tx, tenant string, events []*ImportEvent) error {
	type seen struct {
		*ImportEvent
		first, last time.Time
	}
	people := map[string]*seen{}
	for _, e := range events {
		if e.From.Kind == session.KindStaff || e.From.Kind == session.KindSystem || e.From.ID == ErasedSender {
			continue
		}
		p := people[e.From.ID]
		if p == nil {
			p = &seen{ImportEvent: e, first: e.TS}
			people[e.From.ID] = p
		} else if p.From.Kind != e.From.Kind {
			return refuse("invalid", "line %d: the sender has another kind than on line %d", e.Line, p.Line)
		}
		p.first, p.last = minTime(p.first, e.TS), e.TS
		p.ImportEvent = e
	}
	if len(people) == 0 {
		return nil
	}
	ids := slices.Sorted(maps.Keys(people)) // in order, so that two imports do not deadlock

	rows, err := tx.Query(ctx, `SELECT id, kind FROM participants WHERE tenant = $1 AND id = ANY($2)`, tenant, ids)
	if err != nil {
		return err
	}
	kinds := map[string]session.Kind{}
	var (
		id   string
		kind session.Kind
	)
	if _, err := pgx.ForEachRow(rows, []any{&id, &kind}, func() error { kinds[id] = kind; return nil }); err != nil {
		return err
	}
	b := &pgx.Batch{}
	for _, id := range ids {
		p := people[id]
		switch kind, ok := kinds[id]; {
		case ok && kind != p.From.Kind:
			return refuse("invalid", "line %d: the sender is known, and of the kind %s", p.Line, kind)
		case !ok && p.From.Kind == session.KindUser && p.From.Subject == "":
			return refuse("invalid", "line %d: nobody said which user the sender is: give user, or a participant line", p.Line)
		}
		// Of an anonymous one nothing is ever read from the subject.
		subject := cmp.Or(p.From.Subject, "import:"+id)
		b.Queue(`
			INSERT INTO participants AS p (tenant, id, kind, subject, name, first_seen, last_seen) VALUES ($1, $2, $3, $4, $5, $6, $7)
			ON CONFLICT (tenant, id) DO UPDATE SET
				name = CASE WHEN excluded.last_seen > p.last_seen THEN excluded.name ELSE p.name END,
				first_seen = least(p.first_seen, excluded.first_seen), last_seen = greatest(p.last_seen, excluded.last_seen)`,
			tenant, id, string(p.From.Kind), subject, p.From.Name, p.first, p.last)
	}
	return tx.SendBatch(ctx, b).Close()
}

func minTime(a, b time.Time) time.Time {
	if b.Before(a) {
		return b
	}
	return a
}

// importEvent queues an event, and what it does to the summary of another, as
// [Store.prepare] has it. It returns by how much the messages of the room change, and
// whether what it is about was found. known is brought up to date.
//
// One that is redacted later comes in as such, so what lies between has to do nothing to
// it, and the redaction finds it done.
func importEvent(b *pgx.Batch, room, seq int64, board int32, e *ImportEvent, known map[string]*importedState) (messages int64, found bool, err error) {
	wrong := func(format string, args ...any) (int64, bool, error) {
		return 0, false, refuse("invalid", "line %d: "+format, append([]any{e.Line}, args...)...)
	}
	var other *importedState
	about := e.Target
	if e.Type == TypeMessage {
		about = e.Thread
	}
	if about != nil {
		other = known[*about]
	}
	found = about == nil || other != nil || !aboutAnother(e.Type) && e.Type != TypeMessage

	key, relatesTo := e.Key, (*string)(nil)
	if other != nil {
		switch e.Type {
		case TypeMessage:
			if other.typ != TypeMessage || other.thread != nil {
				return wrong("a thread is of a top-level message")
			}
		case TypeReaction:
			if aboutAnother(other.typ) {
				return wrong("%s cannot be reacted to", other.typ)
			}
		case TypeEdit:
			if other.typ != TypeMessage || other.sender != e.From.ID {
				return wrong("an edit is of a message, by its sender")
			}
		case TypeRedaction:
			if other.typ == TypeReaction {
				key, relatesTo = other.key, other.target
			} else if aboutAnother(other.typ) {
				return wrong("%s cannot be redacted", other.typ)
			}
		case TypePin, TypeUnpin:
			if other.typ != TypeMessage {
				return wrong("only a message can be pinned")
			}
		case TypeHold, TypeRelease:
			if aboutAnother(other.typ) {
				return wrong("only a message can be hidden")
			}
		}
	}

	known[e.ID] = &importedState{typ: e.Type, sender: e.From.ID, thread: e.Thread, target: e.Target, key: e.Key, redacted: e.Redacted}
	var content []byte = e.Content // a nil slice is NULL
	b.Queue(`
		INSERT INTO events (room_id, seq, id, type, ts, sender_id, sender_kind, sender_name,
			body, content, target, thread, reply_to, key, relates_to, size, mentions, redacted)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::json, $11, $12, $13, $14, $15, $16, $17, $18)`,
		room, seq, e.ID, e.Type, e.TS, e.From.ID, string(e.From.Kind), e.From.Name,
		e.Body, content, e.Target, e.Thread, e.ReplyTo, key, relatesTo, e.size(), e.Mentions, e.Redacted)
	if e.Type == TypeMessage && !e.Redacted {
		messages = 1
	}
	if board != 0 && !e.Redacted && (e.Type == TypeMessage || e.Type == TypeEdit && other != nil) {
		queueSearched(b, board, room, &e.Draft, nil)
	}
	if other == nil {
		return messages, found, nil
	}

	switch e.Type {
	case TypeMessage:
		b.Queue(`UPDATE events SET reply_count = reply_count + 1 WHERE room_id = $1 AND id = $2`, room, *about)

	case TypeReaction:
		if e.Redacted {
			break
		}
		b.Queue(`
			UPDATE events SET score = score + 1, reactions = reactions ||
				jsonb_build_object($3::text, coalesce((reactions ->> $3::text)::integer, 0) + 1)
			WHERE room_id = $1 AND id = $2 AND NOT redacted`, room, *about, *e.Key)

	case TypeEdit:
		// That there was one stays with a message that is redacted after it.
		b.Queue(`
			UPDATE events SET edited_seq = $5, edited_body = CASE WHEN NOT redacted THEN $3 END,
				edited_content = CASE WHEN NOT redacted THEN $4::json END
			WHERE room_id = $1 AND id = $2`, room, *about, e.Body, content, seq)
		if other.held && !e.Redacted {
			b.Queue(`UPDATE events SET held = true WHERE room_id = $1 AND id = $2`, room, e.ID)
		}

	case TypeHold, TypeRelease:
		hold := e.Type == TypeHold
		if other.typ == TypeMessage && !other.redacted && other.held != hold {
			messages = 1
			if hold {
				messages = -1
			}
		}
		other.held = hold
		b.Queue(`UPDATE events SET held = $3 WHERE room_id = $1 AND (id = $2 AND NOT redacted OR target = $2 AND type = 'm.edit')`,
			room, *about, hold)

	case TypePin:
		b.Queue(`
			UPDATE rooms SET pins = array_append(array_remove(pins, $2::uuid), $2::uuid)
			WHERE id = $1 AND EXISTS (SELECT 1 FROM events WHERE room_id = $1 AND id = $2::uuid AND NOT redacted)`, room, *about)

	case TypeUnpin:
		b.Queue(`UPDATE rooms SET pins = array_remove(pins, $2::uuid) WHERE id = $1`, room, *about)

	case TypeRedaction:
		if other.redacted {
			break
		}
		other.redacted = true
		if other.typ == TypeReaction {
			b.Queue(`UPDATE events SET redacted = true WHERE room_id = $1 AND id = $2`, room, *about)
			if other.target != nil {
				b.Queue(`
					UPDATE events SET score = score - 1, reactions =
						CASE WHEN (reactions ->> $3::text)::integer > 1
						THEN reactions || jsonb_build_object($3::text, (reactions ->> $3::text)::integer - 1)
						ELSE reactions - $3::text END
					WHERE room_id = $1 AND id = $2 AND NOT redacted`, room, *other.target, *other.key)
			}
			break
		}
		if other.typ == TypeMessage && !other.held {
			messages = -1
		}
		for _, sql := range []string{
			`UPDATE events SET redacted = true, body = NULL, content = NULL, mentions = NULL, files = NULL,
				edited_body = NULL, edited_content = NULL, reactions = '{}', score = 0 WHERE room_id = $1 AND id = $2`,
			`UPDATE events SET redacted = true, body = NULL, content = NULL WHERE room_id = $1 AND target = $2 AND type = 'm.edit'`,
			`UPDATE rooms SET pins = array_remove(pins, $2::uuid) WHERE id = $1`,
			resolveReports,
			`DELETE FROM mentions m USING events e WHERE e.room_id = $1 AND e.id = $2 AND m.room_id = $1 AND m.seq = e.seq`,
			`DELETE FROM search_messages m USING events e WHERE e.room_id = $1 AND e.id = $2 AND m.room_id = $1 AND m.seq = e.seq`,
		} {
			b.Queue(sql, room, *about)
		}
	}
	return messages, found, nil
}
