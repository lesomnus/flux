package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const (
	// eraseBatch is how many events are looked at, and how many rows of another table
	// go, in one statement.
	eraseBatch = 200
	// purgeBatch is about how many rows one transaction of a purge removes.
	purgeBatch = 5000
	// purgeRooms is how many rooms one looks at.
	purgeRooms = 200

	// erased is the sender of what an erased participant wrote. It is no participant id.
	erased = "erased"
)

// erasedContent is on the redactions that an erasure writes, so that whoever shows the
// target takes the name off it, too.
var erasedContent = json.RawMessage(`{"reason":"erased"}`)

// late reports whether the time given for a job is over. The zero time is no limit.
func late(until time.Time) bool { return !until.IsZero() && time.Now().After(until) }

// LogStaff writes down what staff did that changed nothing here, or not at once.
func (s *Store) LogStaff(ctx context.Context, tenant string, actions ...StaffAction) error {
	b := &pgx.Batch{}
	for _, a := range actions {
		b.Queue(insertStaffLog, a.args(ctx, tenant)...)
	}
	return s.pool.SendBatch(ctx, b).Close()
}

// Erase redacts everything that a participant wrote, takes its name off it, and
// deletes what else is stored about it, but for bans and grants. It stops when the
// time is up, and goes on where it was when it is called again.
func (s *Store) Erase(ctx context.Context, tenant, participant string, until time.Time) (events int, done bool, err error) {
	// What waits goes first, or staff might approve it meanwhile.
	if done, err := s.deleteAll(ctx, until, eraseBatch, `held`, `tenant = $1 AND sender_id = $2`, tenant, participant); err != nil || !done {
		return 0, false, err
	}
	for _, reactions := range []bool{false, true} {
		for {
			if late(until) {
				return events, false, nil
			}
			batch, err := s.eventsOf(ctx, tenant, participant, reactions, nil, eraseBatch)
			if err != nil {
				return events, false, err
			}
			if len(batch) == 0 {
				break
			}
			n, err := s.eraseEvents(ctx, tenant, participant, until, batch)
			events += n
			if err != nil {
				return events, false, err
			}
		}
	}

	type job struct {
		table, where string
		args         []any
	}
	jobs := []job{
		{`read_markers`, `participant_id = $2 AND room_id IN (SELECT id FROM rooms WHERE tenant = $1)`, []any{tenant, participant}},
		{`room_members`, `tenant = $1 AND participant_id = $2`, []any{tenant, participant}},
		{`blocks`, `tenant = $1 AND (participant_id = $2 OR blocked_id = $2)`, []any{tenant, participant}},
		{`reports`, `tenant = $1 AND participant_id = $2`, []any{tenant, participant}},
		{`stats_writers`, `tenant = $1 AND participant_id = $2`, []any{tenant, participant}},
		{`push_subscriptions`, `tenant = $1 AND participant_id = $2`, []any{tenant, participant}},
		{`follows`, `tenant = $1 AND participant_id = $2`, []any{tenant, participant}},
		{`notify_prefs`, `tenant = $1 AND participant_id = $2`, []any{tenant, participant}},
		{`notices`, `tenant = $1 AND participant_id = $2`, []any{tenant, participant}},
		{`notify_days`, `tenant = $1 AND participant_id = $2`, []any{tenant, participant}},
		{`digests`, `tenant = $1 AND participant_id = $2`, []any{tenant, participant}},
	}
	boards, err := s.mentionedOn(ctx, tenant)
	if err != nil {
		return events, false, err
	}
	for _, b := range boards {
		jobs = append(jobs, job{`mentions`, `tenant = $1 AND participant_id = $2 AND board = $3`, []any{tenant, participant, b}})
	}
	for _, j := range jobs {
		if done, err := s.deleteAll(ctx, until, eraseBatch, j.table, j.where, j.args...); err != nil || !done {
			return events, false, err
		}
	}
	if done, err := s.dropFiles(ctx, until, `tenant = $1 AND sender_id = $2`, tenant, participant); err != nil || !done {
		return events, false, err
	}
	// Last, since it is by the participant that staff would find that there is more.
	_, err = s.pool.Exec(ctx, `DELETE FROM participants WHERE tenant = $1 AND id = $2`, tenant, participant)
	s.ForgetParticipant(tenant, participant)
	return events, err == nil, err
}

// eraseEvents redacts events of a participant one by one, as anybody's redaction is,
// and then takes the sender off those it got to.
func (s *Store) eraseEvents(ctx context.Context, tenant, participant string, until time.Time, batch []storedEvent) (int, error) {
	seqs := map[int64][]int64{} // by room
	n := 0
	for i := range batch {
		if late(until) {
			break
		}
		v := &batch[i]
		if e := v.Event; !e.Redacted && (e.Type == TypeReaction || e.Type == TypeVote || !aboutAnother(e.Type)) {
			id, err := uuid.NewV7()
			if err != nil {
				return 0, err
			}
			k := RoomKey{Tenant: tenant, Board: v.Board, Room: v.Room}
			_, _, err = s.Append(ctx, k, &staff, Draft{ID: id.String(), Type: TypeRedaction, Target: &e.ID, Content: erasedContent})
			var refusal *Refusal
			switch {
			case err == nil:
			case errors.As(err, &refusal) && (refusal.Code == "already" || refusal.Code == "not_found"):
				// Somebody was faster, or retention was.
			default:
				return 0, err
			}
		}
		seqs[v.room] = append(seqs[v.room], v.Event.Seq)
		n++
	}
	for room, seqs := range seqs {
		err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
			// The room before its events, as a send does.
			if _, err := tx.Exec(ctx, `SELECT FROM rooms WHERE id = $1 AND tenant = $2 FOR NO KEY UPDATE`, room, tenant); err != nil {
				return err
			}
			// An edit whose message is gone was redacted by nobody.
			_, err := tx.Exec(ctx, `
				UPDATE events SET sender_id = $4, sender_name = $4, body = NULL, content = NULL, edited_body = NULL,
					edited_content = NULL, redacted = redacted OR type = 'm.edit'
				WHERE room_id = $1 AND seq = ANY($2) AND sender_id = $3`, room, seqs, participant, erased)
			return err
		})
		if err != nil {
			return 0, err
		}
	}
	return n, nil
}

// dropFiles hands files over to the cleaner of msg/files, whether a message carried
// them or not. They get an event that is none, so that who has a link to upload one or
// means to send it finds that it is not there, and keep the time they were asked for:
// one that can still be uploaded has to be removed twice.
func (s *Store) dropFiles(ctx context.Context, until time.Time, where string, args ...any) (bool, error) {
	return s.inBatches(ctx, until, eraseBatch, `UPDATE files SET sender_id = '`+erased+`', name = '`+erased+`',
		event_id = coalesce(event_id, '`+uuid.Nil.String()+`'), remove_at = least(remove_at, now())`,
		`files`, where+` AND sender_id <> '`+erased+`'`, args...)
}

// deleteAll deletes the rows of a table in batches, and reports whether it got to the
// end in time.
func (s *Store) deleteAll(ctx context.Context, until time.Time, batch int, table, where string, args ...any) (bool, error) {
	return s.inBatches(ctx, until, batch, `DELETE FROM `+table, table, where, args...)
}

// inBatches repeats a change of the rows of a table that fit the condition until there
// are none, or until the time is up.
func (s *Store) inBatches(ctx context.Context, until time.Time, batch int, change, table, where string, args ...any) (bool, error) {
	q := &query{args: args}
	// By place, as not every table has a key of one column. A row that moves meanwhile is
	// found the next time.
	sql := change + ` WHERE ctid = ANY(ARRAY(SELECT ctid FROM ` + table + ` WHERE ` + where + ` LIMIT ` + q.arg(batch) + `))`
	for {
		if late(until) {
			return false, nil
		}
		tag, err := s.pool.Exec(ctx, sql, q.args...)
		if err != nil {
			return false, err
		}
		if tag.RowsAffected() == 0 {
			return true, nil
		}
	}
}

// Purged is what a purge removed.
type Purged struct {
	Rooms  int64 `json:"rooms"`
	Events int64 `json:"events"`
	// Files is how many are yet to be removed from their store by the cleaner of msg/files,
	// which keeps a row of each until then.
	Files int64 `json:"files"`
	Done  bool  `json:"done"`
}

// PurgeTenant removes everything of a tenant, the staff log included. Like
// [Store.Erase] it stops when the time is up.
func (s *Store) PurgeTenant(ctx context.Context, tenant string, until time.Time) (Purged, error) {
	var out Purged
	defer s.ForgetTenant(tenant)

	// Whatever has a tenant in its row goes by that, so that a table which is added
	// some day is not forgotten here. The rest hangs on rooms and webhooks.
	rows, err := s.pool.Query(ctx, `
		SELECT c.table_name::text FROM information_schema.columns c
		JOIN information_schema.tables t USING (table_schema, table_name)
		WHERE c.table_schema = current_schema() AND c.column_name = 'tenant' AND t.table_type = 'BASE TABLE'
			AND c.table_name NOT IN ('rooms', 'webhooks', 'files') ORDER BY 1`)
	if err != nil {
		return out, err
	}
	tables, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return out, err
	}
	if done, err := s.deleteAll(ctx, until, purgeBatch, `deliveries`,
		`webhook_id IN (SELECT id FROM webhooks WHERE tenant = $1)`, tenant); err != nil || !done {
		return out, err
	}
	for _, t := range append([]string{"webhooks"}, tables...) {
		if done, err := s.deleteAll(ctx, until, purgeBatch, pgx.Identifier{t}.Sanitize(), `tenant = $1`, tenant); err != nil || !done {
			return out, err
		}
	}
	for !late(until) {
		more, err := s.purgeRooms(ctx, tenant, &out)
		if err != nil {
			return out, err
		}
		if more {
			continue
		}
		// Once more, as msg/stats may have counted what the rooms still had.
		for _, t := range []string{`stats_days`, `stats_rooms`, `stats_writers`} {
			if done, err := s.deleteAll(ctx, until, purgeBatch, t, `tenant = $1`, tenant); err != nil || !done {
				return out, err
			}
		}
		// After the rooms, whose events hand most of them over already.
		if out.Done, err = s.dropFiles(ctx, until, `tenant = $1`, tenant); err != nil {
			return out, err
		}
		break
	}
	return out, s.pool.QueryRow(ctx, `SELECT count(*) FROM files WHERE tenant = $1`, tenant).Scan(&out.Files)
}

// purgeRooms removes a few rooms, or the oldest events of a large one. It reports
// whether there were any.
func (s *Store) purgeRooms(ctx context.Context, tenant string, sum *Purged) (more bool, err error) {
	got := Purged{}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		got, more = Purged{}, false
		rows, err := tx.Query(ctx, `SELECT id, floor_seq, head_seq FROM rooms WHERE tenant = $1
			ORDER BY board, key LIMIT $2 FOR UPDATE`, tenant, purgeRooms)
		if err != nil {
			return err
		}
		var (
			id, floor, head int64
			whole           []int64 // rooms small enough to go at once
			events          int64
			part, upTo      int64 // or else a room, and the last seq of it to go
		)
		if _, err := pgx.ForEachRow(rows, []any{&id, &floor, &head}, func() error {
			more = true
			n := head - floor + 1
			switch {
			case part != 0:
			case events+n <= purgeBatch:
				whole, events = append(whole, id), events+n
			case len(whole) == 0:
				part, upTo = id, floor+purgeBatch-1
			default:
				events = purgeBatch + 1 // no more after this, to keep it simple
			}
			return nil
		}); err != nil || !more {
			return err
		}
		if part != 0 {
			tag, err := tx.Exec(ctx, `DELETE FROM events WHERE room_id = $1 AND seq <= $2`, part, upTo)
			if err != nil {
				return err
			}
			got.Events = tag.RowsAffected()
			if _, err := tx.Exec(ctx, `DELETE FROM search_messages WHERE room_id = $1 AND seq <= $2`, part, upTo); err != nil {
				return err
			}
			_, err = tx.Exec(ctx, `UPDATE rooms SET floor_seq = $2 WHERE id = $1`, part, upTo+1)
			return err
		}
		tag, err := tx.Exec(ctx, `DELETE FROM events WHERE room_id = ANY($1)`, whole)
		if err != nil {
			return err
		}
		got.Events = tag.RowsAffected()
		tag, err = tx.Exec(ctx, `DELETE FROM rooms WHERE id = ANY($1)`, whole)
		got.Rooms = tag.RowsAffected()
		return err
	})
	if err == nil {
		sum.Rooms, sum.Events = sum.Rooms+got.Rooms, sum.Events+got.Events
	}
	return more, err
}

// ForgetParticipant drops what is remembered of a participant that was erased, or its
// next message would not make it known again.
func (s *Store) ForgetParticipant(tenant, participant string) {
	s.participants.drop(participantKey{tenant, participant})
	s.users.drop(participantKey{tenant, participant})
	s.firstSeen.drop(participantKey{tenant, participant})
	s.standings.drop(participantKey{tenant, participant})
	s.joined.dropAll(func(k joinedKey) bool { return k.participant == participant })
	s.ForgetMembers([]string{participant})
}

// ForgetTenant drops what is remembered of a tenant that was purged. Who is in which
// room does not say whose it is, and is forgotten of all.
func (s *Store) ForgetTenant(tenant string) {
	s.usage.forget(tenant)
	s.rooms.dropAll(func(k RoomKey) bool { return k.Tenant == tenant })
	s.participants.dropAll(func(k participantKey) bool { return k.tenant == tenant })
	s.users.dropAll(func(k participantKey) bool { return k.tenant == tenant })
	s.firstSeen.dropAll(func(k participantKey) bool { return k.tenant == tenant })
	s.guards.dropAll(func(k boardKey) bool { return k.tenant == tenant })
	s.standings.dropAll(func(k participantKey) bool { return k.tenant == tenant })
	s.joined.dropAll(func(joinedKey) bool { return true })
	s.members.dropAll(func(joinedKey) bool { return true })
	s.blocklists.dropAll(func(k boardKey) bool { return k.tenant == tenant })
	s.webhooks.drop(tenant)
	s.emoji.dropAll(func(k boardKey) bool { return k.tenant == tenant })
	s.searched.dropAll(func(k boardKey) bool { return k.tenant == tenant })
}
