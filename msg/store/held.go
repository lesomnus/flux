package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/lesomnus/flux/msg/session"
)

const (
	// maxHeldBySender is of one participant in one room, and maxHeld of a board. They
	// are counted without a lock.
	maxHeldBySender = 20
	maxHeld         = 10_000
	// listedHeld is how many a sender gets of its own.
	listedHeld = 50
)

var errDecided = refuse("already", "it does not wait any more")

// HeldItem is a message that waits for staff.
type HeldItem struct {
	ID    int64  `json:"id"`
	Board string `json:"board"`
	Room  string `json:"room"`
	// Cause is what it is held by: policy, links, filter and so on, or [CauseShadow].
	Cause string `json:"cause"`
	// Event has no seq, and the time at which it was sent.
	Event *Event `json:"event"`

	draft Draft
}

const (
	heldColumns = `h.id, h.board, r.key, h.cause, h.event_id::text, h.type, h.sender_id, h.sender_kind,
		h.sender_name, h.draft, h.created_at, h.rejected_at IS NOT NULL, coalesce(h.seq, 0)`
	fromHeld = ` FROM held h JOIN rooms r ON r.id = h.room_id `
)

func scanHeld(row pgx.CollectableRow) (HeldItem, error) {
	h := HeldItem{Event: &Event{Held: true, Reactions: json.RawMessage(`{}`)}}
	e := h.Event
	var draft []byte
	err := row.Scan(&h.ID, &h.Board, &h.Room, &h.Cause, &e.ID, &e.Type, &e.Sender.ID, &e.Sender.Kind,
		&e.Sender.Name, &draft, &e.TS, &e.Redacted, &e.Seq)
	if h.Cause == CauseShadow {
		e.Held, e.Shadow = false, true
	}
	if err == nil && draft != nil {
		err = json.Unmarshal(draft, &h.draft)
	}
	e.TS = e.TS.UTC()
	d := &h.draft
	e.Body, e.Content, e.Target, e.Thread, e.ReplyTo, e.Key = d.Body, d.Content, d.Target, d.Thread, d.ReplyTo, d.Key
	e.Mentions, e.Files = append([]string{}, d.Mentions...), d.Files
	if err == nil {
		if e.Shadow {
			e.fillDraft(d, e.TS)
		} else {
			err = e.fill(d.Extra, nil)
		}
	}
	return h, err
}

// Hold keeps an event back for staff to decide on, after checking it the way
// [Store.Append] does. One sent before is answered as it is now.
func (s *Store) Hold(ctx context.Context, k RoomKey, from *session.Participant, d Draft, cause string) (h HeldItem, duplicate bool, err error) {
	for range 3 {
		h, duplicate, err = s.hold(ctx, k, from, d, cause)
		if !errors.Is(err, errAgain) {
			break
		}
	}
	return h, duplicate, explain(err)
}

func (s *Store) hold(ctx context.Context, k RoomKey, from *session.Participant, d Draft, cause string) (HeldItem, bool, error) {
	none := HeldItem{}
	if e, dup, err := s.Sent(ctx, k, from, d.ID); err != nil || dup {
		return HeldItem{Event: e}, dup, err
	}
	if _, _, _, err := s.prepare(ctx, k, from, d); err != nil {
		known, refusal := false, (*Refusal)(nil)
		if cause == CauseShadow && errors.As(err, &refusal) && refusal.Code == "not_found" {
			var failed error
			if known, failed = s.ofShadow(ctx, k, from, d); failed != nil {
				return none, false, failed
			}
		}
		if !known {
			return none, false, err
		}
	}
	if err := s.ensureParticipant(ctx, k.Tenant, from); err != nil {
		return none, false, err
	}
	room, err := s.ensureRoomFor(ctx, k, cause == CauseShadow)
	if err != nil {
		return none, false, err
	}
	draft, err := json.Marshal(d)
	if err != nil {
		return none, false, err
	}
	rows, err := s.pool.Query(ctx, `
		WITH h AS (
			INSERT INTO held (room_id, tenant, board, event_id, type, sender_id, sender_kind, sender_name, draft, cause, seq)
			SELECT $1::bigint, $2::text, $3::text, $4::uuid, $5::text, $6::text, $7::text, $8::text, $9::json, $10::text,
				CASE WHEN $10 = 'shadow' THEN 1 + greatest((SELECT head_seq FROM rooms WHERE id = $1),
					(SELECT max(seq) FROM held WHERE room_id = $1 AND sender_id = $6 AND cause = 'shadow')) END
			WHERE $10 = 'shadow' OR (
				(SELECT count(*) FROM held WHERE room_id = $1 AND sender_id = $6 AND rejected_at IS NULL AND cause <> 'shadow') < $11
				AND (SELECT count(*) FROM held WHERE tenant = $2 AND board = $3 AND rejected_at IS NULL AND cause <> 'shadow') < $12)
			ON CONFLICT DO NOTHING RETURNING *
		), kept AS (
			UPDATE files f SET room_id = h.room_id, event_id = h.event_id, remove_at = NULL FROM h
			WHERE f.id = ANY($13::uuid[]) AND f.tenant = $2 AND f.board = $3 AND f.room = $14 AND f.sender_id = $6
				AND f.event_id IS NULL AND f.created_at > now() - $15::interval
		) SELECT `+heldColumns+` FROM h JOIN rooms r ON r.id = h.room_id`,
		room.ID, k.Tenant, k.Board, d.ID, d.Type, from.ID, string(from.Kind), from.Name, draft, cause,
		maxHeldBySender, maxHeld, fileIDs(d.Files), k.Room, FileGrace)
	if err != nil {
		return none, false, err
	}
	h, err := pgx.CollectExactlyOneRow(rows, scanHeld)
	var pg *pgconn.PgError
	switch {
	case errors.As(err, &pg) && pg.Code == "23503": // the room is gone
		s.rooms.drop(k)
		return none, false, errAgain
	case errors.Is(err, pgx.ErrNoRows):
		if e, dup, err := s.Sent(ctx, k, from, d.ID); err != nil || dup { // at this very moment
			return HeldItem{Event: e}, dup, err
		}
		return none, false, refuse("rate_limited", "too many messages wait for staff already")
	}
	return h, false, err
}

// Sent finds what a participant sent before under the id, in the log or waiting.
func (s *Store) Sent(ctx context.Context, k RoomKey, from *session.Participant, id string) (*Event, bool, error) {
	if e, dup, err := s.sent(ctx, k, from, id); err != nil || dup {
		return e, dup, err
	}
	rows, err := s.pool.Query(ctx, `SELECT `+heldColumns+fromHeld+`
		WHERE r.tenant = $1 AND r.board = $2 AND r.key = $3 AND h.event_id = $4`, k.Tenant, k.Board, k.Room, id)
	if err != nil {
		return nil, false, err
	}
	h, err := pgx.CollectExactlyOneRow(rows, scanHeld)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return nil, false, nil
	case err != nil:
		return nil, false, err
	case h.Event.Sender.ID != from.ID:
		return nil, false, refuse("already", "the id is taken by another participant")
	}
	return h.Event, true, nil
}

// HeldBy lists what a participant sent to the room and is not in its log, the latest
// first: what waits, and what staff rejected lately.
func (s *Store) HeldBy(ctx context.Context, k RoomKey, participant string) ([]*Event, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+heldColumns+fromHeld+`
		WHERE r.tenant = $1 AND r.board = $2 AND r.key = $3 AND h.sender_id = $4
			AND h.cause <> 'shadow'
		ORDER BY h.id DESC LIMIT $5`, k.Tenant, k.Board, k.Room, participant, listedHeld)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (*Event, error) {
		h, err := scanHeld(row)
		return h.Event, err
	})
}

// Withdraw takes back what its sender has waiting, and returns the redaction that is
// answered, which is stored nowhere, or nil when there was nothing.
func (s *Store) Withdraw(ctx context.Context, k RoomKey, from *session.Participant, d Draft) (*Event, error) {
	var (
		cause, typ  string
		target, key *string
		seq         int64
		extra       []byte
	)
	err := s.pool.QueryRow(ctx, `
		WITH gone AS (
			DELETE FROM held WHERE room_id = `+roomID+` AND event_id = $4 AND sender_id = $5 AND rejected_at IS NULL
			RETURNING *
		) SELECT cause, type, draft ->> 'Target', draft ->> 'Key', draft -> 'Extra', 1 + greatest(gone.seq, r.head_seq,
				(SELECT max(h.seq) FROM held h WHERE h.room_id = r.id AND h.sender_id = $5 AND h.cause = 'shadow'))
			FROM gone JOIN rooms r ON r.id = gone.room_id`,
		k.Tenant, k.Board, k.Room, *d.Target, from.ID).Scan(&cause, &typ, &target, &key, &extra, &seq)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	e := Withdrawn(from, d)
	if cause == CauseShadow {
		e.Held, e.Shadow, e.Seq = false, true, seq
		if typ == TypeReaction {
			e.RelatesTo, e.Key = target, key
		}
		if x := (Extra{}); typ == TypeVote && json.Unmarshal(extra, &x) == nil {
			e.RelatesTo = target
			_ = e.fill(&Extra{Vote: x.Vote}, nil)
		}
	}
	return e, nil
}

type HeldQuery struct {
	Board       string
	Room        string
	Participant string
	// Cause is [CauseShadow] for what does not wait, or empty for what does.
	Cause string
	// Reader is the staff that asks. Shadows are of rooms that it reads: they wait for nobody,
	// so there is no reason to show those of a conversation.
	Reader Reader
	Cursor string
	Limit  int
}

// Held lists what waits for the staff of a tenant, the oldest first.
func (s *Store) Held(ctx context.Context, tenant string, hq HeldQuery) ([]HeldItem, string, error) {
	q := &query{args: []any{tenant}}
	sql := `SELECT ` + heldColumns + fromHeld + `WHERE h.tenant = $1 AND h.rejected_at IS NULL`
	if hq.Cause == "" {
		sql += ` AND h.cause <> 'shadow'`
	} else {
		sql += ` AND h.type <> 'm.vote'` // staff are not told who votes for what
	}
	if hq.Cause == CauseShadow {
		sql += ` AND ` + q.visible(hq.Reader, "r", "")
	}
	for column, v := range map[string]string{"h.board": hq.Board, "r.key": hq.Room, "h.sender_id": hq.Participant, "h.cause": hq.Cause} {
		if v != "" {
			sql += ` AND ` + column + ` = ` + q.arg(v)
		}
	}
	if hq.Cursor != "" {
		var last int64
		if err := decodeCursor(hq.Cursor, "held", &last); err != nil {
			return nil, "", err
		}
		sql += ` AND h.id > ` + q.arg(last)
	}
	rows, err := s.pool.Query(ctx, sql+` ORDER BY h.id LIMIT `+q.arg(hq.Limit+1), q.args...)
	if err != nil {
		return nil, "", explain(err)
	}
	out, err := pgx.CollectRows(rows, scanHeld)
	if err != nil {
		return nil, "", explain(err)
	}
	out, next := cut(out, hq.Limit, func(h HeldItem) string { return encodeCursor("held", h.ID) })
	return out, next, nil
}

// HeldItem finds one of those that [Store.Held] lists for the staff, of the board when one is given.
func (s *Store) HeldItem(ctx context.Context, tenant, board string, id int64, who Reader) (HeldItem, error) {
	q := &query{args: []any{tenant, id, board}}
	rows, err := s.pool.Query(ctx, `SELECT `+heldColumns+fromHeld+`
		WHERE h.tenant = $1 AND h.id = $2 AND ($3::text = '' OR h.board = $3::text) AND h.rejected_at IS NULL
			AND (h.cause <> 'shadow' OR h.type <> 'm.vote' AND `+q.visible(who, "r", "")+`)`, q.args...)
	if err != nil {
		return HeldItem{}, err
	}
	h, err := pgx.CollectExactlyOneRow(rows, scanHeld)
	if errors.Is(err, pgx.ErrNoRows) {
		return h, refuse("not_found", "nothing waits under the id")
	}
	return h, err
}

// Approve writes what waited to the log of its room, where it gets its seq and time.
func (s *Store) Approve(ctx context.Context, tenant string, h HeldItem, actor string) (*Event, error) {
	k := RoomKey{Tenant: tenant, Board: h.Board, Room: h.Room}
	d := h.draft
	d.Held = h.ID
	d.Staff = &StaffAction{
		Actor: actor, Action: "approve", Board: k.Board, Room: k.Room,
		Participant: h.Event.Sender.ID, Event: h.Event.ID,
	}
	from := &session.Participant{ID: h.Event.Sender.ID, Kind: h.Event.Sender.Kind, Name: h.Event.Sender.Name}
	e, dup, err := s.Append(ctx, k, from, d)
	if err == nil && dup { // it got there some other way
		_, err = s.pool.Exec(ctx, `DELETE FROM held WHERE id = $1 AND tenant = $2`, h.ID, tenant)
	}
	return e, err
}

// Reject erases what waited. Its sender still finds that it was there.
func (s *Store) Reject(ctx context.Context, tenant string, h HeldItem, reason, actor string) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE held SET draft = NULL, rejected_at = now()
			WHERE id = $1 AND tenant = $2 AND rejected_at IS NULL`, h.ID, tenant)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return errDecided
		}
		return logStaff(ctx, tx, tenant, StaffAction{
			Actor: actor, Action: "reject", Board: h.Board, Room: h.Room,
			Participant: h.Event.Sender.ID, Event: h.Event.ID, Detail: map[string]any{"reason": reason},
		})
	})
}

// setHeld hides an event that is in the log already, or shows it again.
func (s *Store) setHeld(ctx context.Context, k RoomKey, typ, target string, a *StaffAction) (*Event, error) {
	id, err := uuid.NewV7()
	if err != nil {
		return nil, err
	}
	e, _, err := s.Append(ctx, k, &staff, Draft{ID: id.String(), Type: typ, Target: &target, Staff: a})
	return e, err
}

// BoardKey is a board as the rows of the store name it.
type BoardKey struct{ Tenant, Board string }

// HeldBoards lists the boards of all tenants that have something in [Store.Held].
func (s *Store) HeldBoards(ctx context.Context) ([]BoardKey, error) {
	rows, err := s.pool.Query(ctx, `SELECT DISTINCT tenant, board FROM held WHERE rejected_at IS NULL`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[BoardKey])
}

// DropHeld removes all that waits on a board, and returns how much it was.
func (s *Store) DropHeld(ctx context.Context, b BoardKey) (int64, error) {
	tag, err := s.pool.Exec(ctx, `DELETE FROM held WHERE tenant = $1 AND board = $2 AND rejected_at IS NULL`, b.Tenant, b.Board)
	return tag.RowsAffected(), err
}

const (
	// keptMatter is for how long a message waits, and what was decided is remembered.
	keptMatter = "30 days"
	// keptDeliveries is for how long the outcome of a delivery is.
	keptDeliveries = "1 day"
	tidyInterval   = 10 * time.Minute
)

// Tidy removes what nobody will ask for any more, for all tenants.
func (s *Store) Tidy(ctx context.Context) error {
	var errs []error
	for _, sql := range []string{
		`DELETE FROM held WHERE created_at < now() - interval '` + keptMatter + `'`,
		`DELETE FROM reports WHERE resolved_at < now() - interval '` + keptMatter + `'`,
		// Retention does not look at reports.
		`DELETE FROM reports r WHERE resolved_at IS NULL
			AND NOT EXISTS (SELECT 1 FROM events e WHERE e.room_id = r.room_id AND e.id = r.event_id)`,
		`DELETE FROM preview_pages WHERE expires_at < now()`,
		`DELETE FROM deliveries WHERE state <> 'pending' AND finished_at < now() - interval '` + keptDeliveries + `'`,
	} {
		_, err := s.pool.Exec(ctx, sql)
		errs = append(errs, err)
	}
	errs = append(errs, s.tidyNotices(ctx), s.dropOldAnswers(ctx))
	return errors.Join(errs...)
}

// Withdrawn is what a redaction is answered that took back what waited. It is stored
// nowhere.
func Withdrawn(from *session.Participant, d Draft) *Event {
	return &Event{
		ID: d.ID, Type: d.Type, TS: time.Now().UTC(), Held: true, Target: d.Target, Mentions: []string{},
		Sender:    Sender{ID: from.ID, Kind: from.Kind, Name: from.Name},
		Reactions: json.RawMessage(`{}`),
	}
}
