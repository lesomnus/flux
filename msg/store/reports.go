package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/lesomnus/flux/msg/session"
)

// listedReports is how many reports of an event come with it.
const listedReports = 20

const resolveReports = `UPDATE reports SET resolved_at = now()
	WHERE room_id = $1 AND event_id = $2 AND resolved_at IS NULL`

type Report struct {
	Participant string    `json:"participant"`
	Name        *string   `json:"name"`
	Reason      string    `json:"reason"`
	At          time.Time `json:"at"`
}

// ReportedEvent is an event with the reports of it that nobody dealt with.
type ReportedEvent struct {
	Board   string    `json:"board"`
	Room    string    `json:"room"`
	Count   int       `json:"count"`
	First   time.Time `json:"first_at"`
	Last    time.Time `json:"last_at"`
	Reports []Report  `json:"reports"`
	Event   *Event    `json:"event"`

	room, id int64
}

// Reported is what became of a report.
type Reported struct {
	Event *Event
	// Count is how many wait for staff, this one included.
	Count int
	// First says that it is the first of those.
	First bool
}

// Report notes that a participant wants staff to look at an event.
func (s *Store) Report(ctx context.Context, k RoomKey, from *session.Participant, target, reason string) (*Reported, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT `+eventColumns+` FROM events WHERE room_id = `+roomID+` AND id = $4`, k.Tenant, k.Board, k.Room, target)
	if err != nil {
		return nil, err
	}
	e, err := pgx.CollectExactlyOneRow(rows, scanEvent)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return nil, refuse("not_found", "no event %s in the room", target)
	case err != nil:
		return nil, err
	case aboutAnother(e.Type) || e.Redacted:
		return nil, refuse("invalid", "the event is redacted, or not a message")
	case e.Sender.ID == from.ID:
		return nil, refuse("invalid", "the message is your own")
	}
	if err := s.ensureParticipant(ctx, k.Tenant, from); err != nil {
		return nil, err
	}
	tag, err := s.pool.Exec(ctx, `
		INSERT INTO reports (room_id, tenant, board, event_id, participant_id, reason)
		SELECT id, tenant, board, $4::uuid, $5::text, $6::text FROM rooms WHERE tenant = $1 AND board = $2 AND key = $3
		ON CONFLICT DO NOTHING`, k.Tenant, k.Board, k.Room, target, from.ID, reason)
	if err != nil {
		return nil, explain(err)
	}
	if tag.RowsAffected() == 0 {
		return nil, refuse("already", "you reported it before")
	}
	out := &Reported{Event: e}
	// Of two at once each may take itself for the first; neither misses that it is.
	err = s.pool.QueryRow(ctx, `
		SELECT count(*), coalesce((array_agg(participant_id ORDER BY id))[1] = $5, false) FROM reports
		WHERE tenant = $1 AND room_id = `+roomID+` AND event_id = $4 AND resolved_at IS NULL`,
		k.Tenant, k.Board, k.Room, target, from.ID).Scan(&out.Count, &out.First)
	return out, err
}

// HideReported holds an event until staff look at its reports.
func (s *Store) HideReported(ctx context.Context, k RoomKey, target string) (*Event, error) {
	return s.setHeld(ctx, k, TypeHold, target, nil)
}

// Dismiss resolves the reports of an event with nothing done about it. When it was
// hidden it is shown again, and the event that says so is returned.
func (s *Store) Dismiss(ctx context.Context, k RoomKey, target, reason, actor string) (*Event, error) {
	a := StaffAction{
		Actor: actor, Action: "dismiss", Board: k.Board, Room: k.Room, Event: target,
		Detail: map[string]any{"reason": reason},
	}
	var held bool
	err := s.pool.QueryRow(ctx, `SELECT held FROM events WHERE room_id = `+roomID+` AND id = $4`,
		k.Tenant, k.Board, k.Room, target).Scan(&held)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, refuse("not_found", "no event %s in the room", target)
	}
	if err != nil {
		return nil, err
	}
	if held {
		return s.setHeld(ctx, k, TypeRelease, target, &a)
	}
	return nil, pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE reports SET resolved_at = now()
			WHERE room_id = `+roomID+` AND event_id = $4 AND resolved_at IS NULL`, k.Tenant, k.Board, k.Room, target)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return refuse("already", "no report of it is open")
		}
		return logStaff(ctx, tx, k.Tenant, a)
	})
}

// Reports lists the events of a tenant with open reports, the last to be reported
// for the first time first. It reads all open reports of the tenant.
func (s *Store) Reports(ctx context.Context, tenant string, rq HeldQuery) ([]ReportedEvent, string, error) {
	q := &query{args: []any{tenant}}
	where := `tenant = $1 AND resolved_at IS NULL
		AND EXISTS (SELECT 1 FROM events e WHERE e.room_id = reports.room_id AND e.id = event_id)`
	if rq.Board != "" {
		where += ` AND board = ` + q.arg(rq.Board)
	}
	if rq.Room != "" {
		where += ` AND room_id = (SELECT id FROM rooms WHERE tenant = $1 AND board = ` + q.arg(rq.Board) + ` AND key = ` + q.arg(rq.Room) + `)`
	}
	having := ``
	if rq.Cursor != "" {
		var last int64
		if err := decodeCursor(rq.Cursor, "reports", &last); err != nil {
			return nil, "", err
		}
		having = ` HAVING min(id) < ` + q.arg(last)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT g_board, g_room, g_count, g_first, g_last, room_id, g_id, `+eventColumns+` FROM (
			SELECT e.*, r.board AS g_board, r.key AS g_room, g.count AS g_count, g.first AS g_first, g.last AS g_last, g.id AS g_id
			FROM (
				SELECT room_id, event_id, count(*), min(created_at) AS first, max(created_at) AS last, min(id) AS id
				FROM reports WHERE `+where+` GROUP BY room_id, event_id`+having+`
				ORDER BY min(id) DESC LIMIT `+q.arg(rq.Limit+1)+`
			) g JOIN rooms r ON r.id = g.room_id JOIN events e ON e.room_id = g.room_id AND e.id = g.event_id
		) AS events ORDER BY g_id DESC`, q.args...)
	if err != nil {
		return nil, "", explain(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (v ReportedEvent, err error) {
		v.Event, err = scanEventAfter(row, &v.Board, &v.Room, &v.Count, &v.First, &v.Last, &v.room, &v.id)
		v.First, v.Last, v.Reports = v.First.UTC(), v.Last.UTC(), []Report{}
		return v, err
	})
	if err != nil {
		return nil, "", explain(err)
	}
	out, next := cut(out, rq.Limit, func(v ReportedEvent) string { return encodeCursor("reports", v.id) })
	return out, next, s.addReports(ctx, tenant, out)
}

func (s *Store) addReports(ctx context.Context, tenant string, of []ReportedEvent) error {
	type key struct {
		room  int64
		event string
	}
	var (
		at     = map[key]*ReportedEvent{}
		rooms  []int64
		events []string
	)
	for i := range of {
		v := &of[i]
		at[key{v.room, v.Event.ID}] = v
		rooms, events = append(rooms, v.room), append(events, v.Event.ID)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT r.room_id, r.event_id::text, r.participant_id, p.name, r.reason, r.created_at
		FROM unnest($2::bigint[], $3::uuid[]) AS w (room_id, event_id)
		CROSS JOIN LATERAL (
			SELECT * FROM reports WHERE tenant = $1 AND room_id = w.room_id AND event_id = w.event_id
				AND resolved_at IS NULL ORDER BY id DESC LIMIT $4
		) r LEFT JOIN participants p ON p.tenant = $1 AND p.id = r.participant_id
		ORDER BY r.id DESC`, tenant, rooms, events, listedReports)
	if err != nil {
		return err
	}
	var (
		k key
		r Report
	)
	_, err = pgx.ForEachRow(rows, []any{&k.room, &k.event, &r.Participant, &r.Name, &r.Reason, &r.At}, func() error {
		r.At = r.At.UTC()
		if v := at[k]; v != nil {
			v.Reports = append(v.Reports, r)
		}
		return nil
	})
	return err
}
