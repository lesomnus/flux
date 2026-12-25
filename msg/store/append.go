package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/lesomnus/flux/msg/session"
)

// MaxReactionKeys is about how many different keys one event is reacted to with.
// They are all in one column of its row.
const MaxReactionKeys = 50

// Draft is what a client sends of an event. It is expected to be checked: ids are
// UUIDs, and the fields its type needs are there.
type Draft struct {
	ID      string
	Type    string
	Body    *string
	Content json.RawMessage `json:",omitempty"`
	Target  *string
	Thread  *string
	ReplyTo *string
	Key     *string
	// Mentions are participant ids, of a message only.
	Mentions []string
	// Files are those of a message, found by [Store.FilesFor].
	Files []File `json:",omitempty"`
	// Extra is what few events have, or nil.
	Extra *Extra `json:",omitempty"`
	// Staff is set on what staff do, and goes to the staff log with the event.
	Staff *StaffAction `json:"-"`
	// Held is the row of [Store.Hold] that the event comes from. It goes with the
	// write, which fails when it is not there any more.
	Held int64 `json:"-"`
}

// insertEvent takes the next seq of the room and writes the event there, in one
// statement. The room's row stays locked until the transaction ends, so the events
// of a room commit in the order of their seqs, and a failed insert gives the seq
// back.
const insertEvent = `
	WITH head AS (
		UPDATE rooms SET head_seq = head_seq + 1, bytes = bytes + $15, messages = messages + $17, updated_at = now()
		WHERE id = $1 RETURNING head_seq
	)
	INSERT INTO events (room_id, seq, id, type, ts, sender_id, sender_kind, sender_name,
		body, content, target, thread, reply_to, key, relates_to, size, mentions, files, extra, expires_at)
	SELECT $1::bigint, head.head_seq, $2::uuid, $3::text, clock_timestamp(), $4::text, $5::text, $6::text,
		$7::text, $8::json, $9::uuid, $10::uuid, $11::uuid, $12::text, $13::uuid, $14::integer, $16::text[], $18::json, $19::jsonb, $20::timestamptz
	FROM head
	RETURNING seq, ts`

// Append writes an event to the room's log, and what it changes to the summary of
// its target. The room and the sender are created when they are not there yet.
//
// An event sent before is answered as it is now, with duplicate set.
func (s *Store) Append(ctx context.Context, k RoomKey, from *session.Participant, d Draft) (e *Event, duplicate bool, err error) {
	// It goes around when the room was deleted since it was remembered, or when a
	// reaction that stood in the way was taken back meanwhile.
	for range 3 {
		e, duplicate, err = s.append(ctx, k, from, d)
		if !errors.Is(err, errAgain) {
			break
		}
	}
	return e, duplicate, explain(err)
}

var errAgain = errors.New("store: the room keeps changing")

func (s *Store) append(ctx context.Context, k RoomKey, from *session.Participant, d Draft) (*Event, bool, error) {
	if d.Extra == nil && (d.Type == TypeVote || d.Type == TypeRedaction) {
		d.Extra = &Extra{} // for prepare to say what it is of
	}
	effect, relatesTo, key, err := s.prepare(ctx, k, from, d)
	if refusal := (*Refusal)(nil); errors.As(err, &refusal) {
		// What refuses it may be itself, sent before: a second redaction, say.
		if e, dup, err := s.sent(ctx, k, from, d.ID); err != nil || dup {
			return e, dup, err
		}
	}
	if err != nil {
		return nil, false, err
	}

	somebody := from.Kind != session.KindStaff && from.Kind != session.KindSystem
	if somebody && d.Held == 0 {
		if err := s.ensureParticipant(ctx, k.Tenant, from); err != nil {
			return nil, false, err
		}
	}
	room, err := s.ensureRoom(ctx, k)
	if err != nil {
		return nil, false, err
	}

	searched, err := s.searchedBoard(ctx, k.Tenant, k.Board)
	if err != nil {
		return nil, false, err
	}
	attached := d.Files
	if searched.id != 0 && d.Type == TypeEdit { // what is edited keeps its files
		if attached, err = s.attached(ctx, room.ID, *d.Target); err != nil {
			return nil, false, err
		}
	}

	size := len(d.Content)
	if d.Body != nil {
		size += len(*d.Body)
	}
	// A nil slice is NULL; a nil json.RawMessage would be the JSON null.
	var content []byte = d.Content
	messages := 0
	if d.Type == TypeMessage {
		messages = 1
	}

	files, err := encodeFiles(d.Files)
	if err != nil {
		return nil, false, err
	}

	extra, expires := d.Extra.written(time.Now())
	rawExtra, err := extra.encode()
	if err != nil {
		return nil, false, err
	}

	e := &Event{
		ID: d.ID, Type: d.Type, Sender: Sender{ID: from.ID, Kind: from.Kind, Name: from.Name},
		Body: d.Body, Content: d.Content, Target: d.Target, Thread: d.Thread, ReplyTo: d.ReplyTo,
		Key: key, RelatesTo: relatesTo, Reactions: json.RawMessage(`{}`),
		Mentions: append([]string{}, d.Mentions...), Files: append([]File(nil), d.Files...),
	}
	if e.ExpiresAt = expires; rawExtra != nil {
		if err := e.fill(extra, nil); err != nil {
			return nil, false, err
		}
	}
	joined := joinedKey{room.ID, from.ID}
	if _, known := s.joined.get(joined); known || !somebody || d.Type != TypeMessage {
		joined = joinedKey{}
	}
	// All of it is under the lock of the room that the insert takes, where the head is
	// the seq of this event until the insert of the next.
	err = s.commit(ctx, room.ID, &write{key: k, e: e, size: size, queue: func(batch *pgx.Batch) {
		batch.Queue(insertEvent, room.ID, d.ID, d.Type, from.ID, string(from.Kind), from.Name,
			d.Body, content, d.Target, d.Thread, d.ReplyTo, key, relatesTo, size, int64(size), d.Mentions, messages, files, rawExtra, expires).
			QueryRow(func(row pgx.Row) error {
				err := row.Scan(&e.Seq, &e.TS)
				e.TS = e.TS.UTC()
				return err
			})
		if expires != nil {
			batch.Queue(`INSERT INTO expiring (room_id, event_id, expires_at) VALUES ($1, $2, $3)`, room.ID, d.ID, expires)
		}
		if effect != nil {
			effect(batch, room.ID)
		}
		if searched.id != 0 {
			queueSearched(batch, searched.id, room.ID, &d, attached)
		}
		if len(d.Mentions) > 0 {
			batch.Queue(`
				INSERT INTO mentions (tenant, board, participant_id, room_id, seq)
				SELECT r.tenant, r.board, p, r.id, r.head_seq FROM rooms r, unnest($2::text[]) p WHERE r.id = $1`,
				room.ID, d.Mentions)
		}
		if len(d.Files) > 0 && d.Held == 0 { // what waited has its files already
			queueFiles(batch, k, room.ID, from.ID, d)
		}
		if joined != (joinedKey{}) {
			batch.Queue(`
				INSERT INTO read_markers (room_id, participant_id, seq)
				SELECT id, $2, head_seq FROM rooms WHERE id = $1 ON CONFLICT DO NOTHING`, room.ID, from.ID)
		}
		if d.Held != 0 {
			// Dividing by the rows deleted makes the transaction fail when there is none.
			batch.Queue(`WITH gone AS (DELETE FROM held WHERE id = $1 AND tenant = $2 AND rejected_at IS NULL RETURNING 1)
				SELECT 1 / count(*) FROM gone`, d.Held, k.Tenant)
		}
		if d.Staff != nil {
			batch.Queue(insertStaffLog, d.Staff.args(ctx, k.Tenant)...)
		}
	}})

	var pg *pgconn.PgError
	switch {
	case err == nil:
		s.usage.add(k, e, size)
		if joined != (joinedKey{}) {
			s.joined.put(joined, struct{}{})
		}
		return e, false, nil
	case errors.Is(err, pgx.ErrNoRows): // the room is gone
		s.rooms.drop(k)
		return nil, false, errAgain
	case errors.As(err, &pg) && pg.Code == "22012" && d.Held == 0:
		return nil, false, errFileTaken
	case errors.As(err, &pg) && pg.Code == "22012": // division by zero, see above
		return nil, false, errDecided
	case errors.As(err, &pg) && pg.Code == "23505":
		if e, dup, err := s.sent(ctx, k, from, d.ID); err != nil || dup {
			return e, dup, err
		}
		if d.Type == TypeReaction {
			return nil, false, s.standing(ctx, k, from, d)
		}
		if d.Type == TypeVote {
			return nil, false, s.standingVote(ctx, k, from, *d.Target)
		}
		return nil, false, errAgain
	case errors.As(err, &pg) && pg.Code == "23503": // the room went between the two
		s.rooms.drop(k)
		return nil, false, errAgain
	}
	return nil, false, err
}

type joinedKey struct {
	room        int64
	participant string
}

// aboutAnother is of the types that only say something of another event.
func aboutAnother(typ string) bool {
	switch typ {
	case TypeReaction, TypeEdit, TypeRedaction, TypePin, TypeUnpin, TypeHold, TypeRelease,
		TypeVote, TypePollClose, TypePreview:
		return true
	}
	return false
}

// effect queues what an event does to the summary of another. It runs after the
// insert, under the lock of the room.
type effect func(b *pgx.Batch, room int64)

// prepare looks at the event that d relates to and decides whether it may, and what
// it does there. It reads without a lock: what it looks at never changes, except
// for `redacted`, which the effects check again.
func (s *Store) prepare(ctx context.Context, k RoomKey, from *session.Participant, d Draft) (_ effect, relatesTo, key *string, _ error) {
	key = d.Key
	var other *string
	switch d.Type {
	case TypeMessage:
		other = d.Thread
	case TypeReaction, TypeEdit, TypeRedaction, TypeHold, TypeRelease:
		other = d.Target
	case TypePin, TypeUnpin:
		do, err := s.preparePin(ctx, k, d)
		return do, nil, key, err
	case TypeVote, TypePollClose, TypePreview:
		do, err := s.prepareContent(ctx, k, from, d)
		return do, nil, key, err
	}
	if other == nil {
		return nil, nil, key, nil
	}

	var (
		o struct {
			typ, sender         string
			target, thread, key *string
			redacted, held      bool
		}
		keys     int
		hasKey   bool
		rawExtra []byte
	)
	err := s.pool.QueryRow(ctx, `
		SELECT type, sender_id, target::text, thread::text, key, redacted, held,
			(SELECT count(*) FROM jsonb_object_keys(reactions)), reactions ? coalesce($5, ''), extra
		FROM events WHERE room_id = `+roomID+` AND id = $4`,
		k.Tenant, k.Board, k.Room, *other, d.Key,
	).Scan(&o.typ, &o.sender, &o.target, &o.thread, &o.key, &o.redacted, &o.held, &keys, &hasKey, &rawExtra)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, nil, refuse("not_found", "no event %s in the room", *other)
	}
	if err != nil {
		return nil, nil, nil, err
	}
	var extra Extra
	if rawExtra != nil {
		if err := json.Unmarshal(rawExtra, &extra); err != nil {
			return nil, nil, nil, err
		}
	}

	switch d.Type {
	case TypeMessage:
		if o.typ != TypeMessage || o.thread != nil {
			return nil, nil, nil, refuse("invalid", "a thread is of a top-level message")
		}
		return func(b *pgx.Batch, room int64) {
			b.Queue(`UPDATE events SET reply_count = reply_count + 1 WHERE room_id = $1 AND id = $2`, room, *other)
		}, nil, key, nil

	case TypeReaction:
		switch {
		case aboutAnother(o.typ):
			return nil, nil, nil, refuse("invalid", "%s cannot be reacted to", o.typ)
		case o.redacted:
			return nil, nil, nil, refuse("invalid", "the target is redacted")
		case !hasKey && keys >= MaxReactionKeys:
			return nil, nil, nil, refuse("too_large", "the target has %d different reactions already", keys)
		}
		return func(b *pgx.Batch, room int64) {
			b.Queue(`
				UPDATE events SET score = score + 1, reactions = reactions ||
					jsonb_build_object($3::text, coalesce((reactions ->> $3::text)::integer, 0) + 1)
				WHERE room_id = $1 AND id = $2 AND NOT redacted`, room, *other, *d.Key)
		}, nil, key, nil

	case TypeEdit:
		switch {
		case o.typ != TypeMessage:
			return nil, nil, nil, refuse("invalid", "only a message can be edited")
		case o.sender != from.ID:
			return nil, nil, nil, refuse("forbidden", "the message is somebody else's")
		case o.redacted:
			return nil, nil, nil, refuse("invalid", "the target is redacted")
		case o.held:
			return nil, nil, nil, refuse("forbidden", "the target waits for staff")
		case extra.Poll != nil:
			return nil, nil, nil, refuse("invalid", "a poll cannot be edited")
		}
		return func(b *pgx.Batch, room int64) {
			b.Queue(`
				UPDATE events SET edited_body = $3, edited_content = $4,
					edited_seq = (SELECT head_seq FROM rooms WHERE id = $1)
				WHERE room_id = $1 AND id = $2 AND NOT redacted`, room, *other, d.Body, []byte(d.Content))
		}, nil, key, nil

	case TypeHold, TypeRelease:
		hold := d.Type == TypeHold
		switch {
		case aboutAnother(o.typ) || o.redacted:
			return nil, nil, nil, refuse("invalid", "the target is redacted, or not a message")
		case o.held == hold:
			return nil, nil, nil, refuse("already", "nothing to change of the target")
		}
		return func(b *pgx.Batch, room int64) {
			// The hidden are not counted among the messages of the room.
			b.Queue(`
				WITH changed AS (
					UPDATE events SET held = $3 WHERE room_id = $1 AND id = $2 AND NOT redacted AND held <> $3
					RETURNING type
				)
				UPDATE rooms r SET messages = greatest(r.messages + CASE WHEN $3 THEN -1 ELSE 1 END, 0)
				FROM changed WHERE r.id = $1 AND changed.type = 'm.message'`, room, *other, hold)
			for _, of := range []string{`'m.edit'`, `'m.preview' AND NOT redacted`} { // each has an index of its own
				b.Queue(`UPDATE events SET held = $3 WHERE room_id = $1 AND target = $2 AND type = `+of, room, *other, hold)
			}
			if !hold {
				b.Queue(resolveReports, room, *other)
			}
		}, nil, key, nil
	}

	// A redaction.
	switch {
	case o.typ != TypeReaction && o.typ != TypeVote && aboutAnother(o.typ):
		return nil, nil, nil, refuse("invalid", "%s cannot be redacted", o.typ)
	case o.sender != from.ID && !from.HasRole(session.RoleModerator):
		return nil, nil, nil, refuse("forbidden", "the event is somebody else's")
	case o.redacted:
		return nil, nil, nil, refuse("already", "the target is redacted")
	}
	if o.typ == TypeVote && extra.Vote != nil {
		do, err := s.prepareUnvote(ctx, k, from, d, *o.target, extra.Vote)
		return do, o.target, nil, err
	}
	if o.typ == TypeReaction {
		return func(b *pgx.Batch, room int64) {
			b.Queue(`
				WITH gone AS (
					UPDATE events SET redacted = true
					WHERE room_id = $1 AND id = $2 AND NOT redacted RETURNING target, key
				)
				UPDATE events e SET score = score - 1, reactions =
					CASE WHEN (e.reactions ->> gone.key)::integer > 1
					THEN e.reactions || jsonb_build_object(gone.key, (e.reactions ->> gone.key)::integer - 1)
					ELSE e.reactions - gone.key END
				FROM gone
				WHERE e.room_id = $1 AND e.id = gone.target AND NOT e.redacted`, room, *other)
		}, o.target, o.key, nil
	}
	return func(b *pgx.Batch, room int64) {
		// Another redaction may have come first, and the message is not counted twice.
		b.Queue(`
			WITH gone AS (
				UPDATE events SET redacted = true, body = NULL, content = NULL, mentions = NULL, files = NULL,
					edited_body = NULL, edited_content = NULL, reactions = '{}', score = 0,
					extra = NULL, tally = NULL, previews = NULL
				WHERE room_id = $1 AND id = $2 AND NOT redacted RETURNING seq, type, held
			), unmentioned AS (
				DELETE FROM mentions m USING gone WHERE m.room_id = $1 AND m.seq = gone.seq
			)
			UPDATE rooms r SET pins = array_remove(r.pins, $2::uuid),
				messages = greatest(r.messages - CASE WHEN gone.held THEN 0 ELSE 1 END, 0)
			FROM gone WHERE r.id = $1 AND gone.type = 'm.message'`, room, *other)
		if o.typ == TypeMessage {
			b.Queue(`
				UPDATE events SET redacted = true, body = NULL, content = NULL
				WHERE room_id = $1 AND target = $2 AND type = 'm.edit'`, room, *other)
			b.Queue(`UPDATE events SET content = NULL WHERE room_id = $1 AND target = $2 AND type = 'm.preview' AND NOT redacted`, room, *other)
		}
		b.Queue(resolveReports, room, *other)
		// Whether the board is searched or not: it may have been until a moment ago.
		b.Queue(`DELETE FROM search_messages m USING events e
			WHERE e.room_id = $1 AND e.id = $2 AND m.room_id = $1 AND m.seq = e.seq`, room, *other)
	}, nil, nil, nil
}

// sent finds an event that was sent before under the same id.
func (s *Store) sent(ctx context.Context, k RoomKey, from *session.Participant, id string) (*Event, bool, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT `+eventColumns+` FROM events WHERE room_id = `+roomID+` AND id = $4`,
		k.Tenant, k.Board, k.Room, id)
	if err != nil {
		return nil, false, err
	}
	e, err := pgx.CollectExactlyOneRow(rows, scanEvent)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if e.Sender.ID != from.ID {
		return nil, false, refuse("already", "the id is taken by another participant")
	}
	return e, true, nil
}

// standing answers a reaction that is there already.
func (s *Store) standing(ctx context.Context, k RoomKey, from *session.Participant, d Draft) error {
	var id string
	err := s.pool.QueryRow(ctx, `
		SELECT id::text FROM events
		WHERE room_id = `+roomID+` AND type = 'm.reaction' AND NOT redacted
			AND target = $4 AND sender_id = $5 AND key = $6`,
		k.Tenant, k.Board, k.Room, *d.Target, from.ID, *d.Key).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return errAgain
	}
	if err != nil {
		return err
	}
	return &Refusal{Code: "already", Message: "already reacted with the key", EventID: id}
}
