package store

import (
	"context"
	"encoding/json"
	"io"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// exportPage is how many rows of an export are in memory at once. No transaction is
// open between two pages, so a slow reader holds nothing up.
const exportPage = 200

// Lines of an export. They are told apart by their kind.
type (
	exportHead struct {
		Kind        string    `json:"kind"`
		Tenant      string    `json:"tenant"`
		Participant string    `json:"participant_id,omitempty"`
		At          time.Time `json:"at"`
	}
	exportEnd struct {
		Kind  string `json:"kind"`
		Lines int    `json:"lines"`
	}
	exportParticipant struct {
		Kind        string          `json:"kind"`
		Participant ParticipantInfo `json:"participant"`
	}
	exportBan struct {
		Kind string   `json:"kind"`
		Ban  Sanction `json:"ban"`
	}
	exportGrant struct {
		Kind  string `json:"kind"`
		Grant Grant  `json:"grant"`
	}
	exportRoom struct {
		Kind string `json:"kind"`
		RoomInfo
	}
	exportEvent struct {
		Kind     string    `json:"kind"`
		Board    string    `json:"board"`
		Room     string    `json:"room"`
		Event    *Event    `json:"event"`
		Original *original `json:"original,omitempty"`
	}
	exportMember struct {
		Kind     string    `json:"kind"`
		Board    string    `json:"board"`
		Room     string    `json:"room"`
		ID       string    `json:"participant_id"`
		Role     string    `json:"role"`
		JoinedAt time.Time `json:"joined_at"`

		room int64
	}
	exportBlock struct {
		Kind    string    `json:"kind"`
		ID      string    `json:"participant_id"`
		Blocked string    `json:"blocked_id"`
		At      time.Time `json:"at"`
	}
	exportHeld struct {
		Kind  string `json:"kind"`
		Board string `json:"board"`
		Room  string `json:"room"`
		Cause string `json:"cause"`
		Event *Event `json:"event"`
	}
	exportFile struct {
		Kind  string    `json:"kind"`
		Board string    `json:"board"`
		Room  string    `json:"room"`
		File  File      `json:"file"`
		At    time.Time `json:"at"`
	}
	exportRead struct {
		Kind    string    `json:"kind"`
		Board   string    `json:"board"`
		Room    string    `json:"room"`
		ReadSeq int64     `json:"read_seq"`
		At      time.Time `json:"at"`

		id int64
	}
	exportMention struct {
		Kind  string    `json:"kind"`
		Board string    `json:"board"`
		Room  string    `json:"room"`
		Event string    `json:"event_id"`
		Seq   int64     `json:"seq"`
		At    time.Time `json:"at"`

		id int64
	}
	exportReport struct {
		Kind     string     `json:"kind"`
		Board    string     `json:"board"`
		Room     string     `json:"room"`
		Event    string     `json:"event_id"`
		Reason   string     `json:"reason"`
		At       time.Time  `json:"at"`
		Resolved *time.Time `json:"resolved_at"`

		id int64
	}
)

// original is what a message said before it was edited, which no other read answers.
type original struct {
	Body    *string         `json:"body"`
	Content json.RawMessage `json:"content"`
}

const originalColumns = `edited_seq IS NOT NULL, CASE WHEN edited_seq IS NOT NULL THEN body END,
	CASE WHEN edited_seq IS NOT NULL THEN content END`

// storedEvent is an event with what an export has of it, and where it is.
type storedEvent struct {
	PlacedEvent
	original *original
}

func scanStored(row pgx.CollectableRow, dest ...any) (storedEvent, error) {
	var (
		v       storedEvent
		edited  bool
		o       original
		content []byte
		err     error
	)
	v.Event, err = scanEventAfter(row, append(dest, &edited, &o.Body, &content)...)
	if edited && !v.Event.Redacted {
		o.Content = content
		v.original = &o
	}
	return v, err
}

func (x *exporter) event(v *storedEvent) any {
	x.link(v.Board, v.Room, v.Event)
	return exportEvent{"event", v.Board, v.Room, v.Event, v.original}
}

// eventsOf reads what a participant wrote, the oldest first: its reactions, or
// everything else. Each has an index of its own.
func (s *Store) eventsOf(ctx context.Context, tenant, participant string, reactions bool, after *storedEvent, limit int) ([]storedEvent, error) {
	q := &query{args: []any{tenant, participant}}
	where := `e.sender_id = $2 AND r.tenant = $1 AND e.type <> 'm.reaction'`
	if reactions {
		where = `e.sender_id = $2 AND r.tenant = $1 AND e.type = 'm.reaction'`
	}
	if after != nil {
		where += ` AND (e.ts, e.room_id, e.seq) > (` + q.arg(after.Event.TS) + `, ` + q.arg(after.room) + `, ` + q.arg(after.Event.Seq) + `)`
	}
	rows, err := s.pool.Query(ctx, `
		SELECT placed_board, placed_room, placed_id, `+originalColumns+`, `+eventColumns+` FROM (
			SELECT e.*, r.board AS placed_board, r.key AS placed_room, r.id AS placed_id
			FROM events e JOIN rooms r ON r.id = e.room_id
			WHERE `+where+` ORDER BY e.ts, e.room_id, e.seq LIMIT `+q.arg(limit)+`
		) AS events ORDER BY ts, placed_id, seq`, q.args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (storedEvent, error) {
		var p PlacedEvent
		v, err := scanStored(row, &p.Board, &p.Room, &p.room)
		v.Board, v.Room, v.room = p.Board, p.Room, p.room
		return v, err
	})
}

// LinkFiles gives the files of an event of a room their URLs.
type LinkFiles func(board, room string, e *Event)

// exporter writes the lines of one export.
type exporter struct {
	s      *Store
	tenant string
	enc    *json.Encoder
	link   LinkFiles
	lines  int
}

func (s *Store) exporter(w io.Writer, link LinkFiles, tenant, participant string) (*exporter, error) {
	x := &exporter{s: s, tenant: tenant, enc: json.NewEncoder(w), link: link}
	if link == nil {
		x.link = func(string, string, *Event) {}
	}
	x.enc.SetEscapeHTML(false)
	return x, x.put(exportHead{"export", tenant, participant, time.Now().UTC()})
}

func (x *exporter) put(line any) error {
	x.lines++
	return x.enc.Encode(line)
}

func (x *exporter) end() error { return x.enc.Encode(exportEnd{"end", x.lines}) }

// export writes a line for each row, a page at a time. The next page begins after the
// last row of the one before, which is nil for the first.
func export[T any](x *exporter, page func(after *T) ([]T, error), line func(*T) any) error {
	var last *T
	for {
		rows, err := page(last)
		if err != nil {
			return err
		}
		for i := range rows {
			if err := x.put(line(&rows[i])); err != nil {
				return err
			}
		}
		if len(rows) < exportPage {
			return nil
		}
		last = &rows[len(rows)-1]
	}
}

// exportList is [export] of a list that has cursors.
func exportList[T any](x *exporter, page func(cursor string) ([]T, string, error), line func(*T) any) error {
	for cursor := ""; ; {
		rows, next, err := page(cursor)
		if err != nil {
			return err
		}
		for i := range rows {
			if err := x.put(line(&rows[i])); err != nil {
				return err
			}
		}
		if next == "" {
			return nil
		}
		cursor = next
	}
}

// people writes who there is and what staff decided about them, for one participant
// or, when it is empty, for all of the tenant.
func (x *exporter) people(ctx context.Context, participant string) error {
	err := export(x, func(after *ParticipantInfo) ([]ParticipantInfo, error) {
		last := ""
		if after != nil {
			last = after.ID
		}
		rows, err := x.s.pool.Query(ctx, `SELECT `+participantInfoColumns+` FROM participants
			WHERE tenant = $1 AND id > $2 AND ($3 = '' OR id = $3) ORDER BY id LIMIT $4`, x.tenant, last, participant, exportPage)
		if err != nil {
			return nil, err
		}
		return pgx.CollectRows(rows, scanParticipantInfo)
	}, func(p *ParticipantInfo) any { return exportParticipant{"participant", *p} })
	if err != nil {
		return err
	}
	q := ListQuery{Participant: participant, Limit: exportPage}
	err = exportList(x, func(cursor string) ([]Sanction, string, error) {
		q.Cursor = cursor
		return x.s.Sanctions(ctx, x.tenant, q)
	}, func(v *Sanction) any { return exportBan{"ban", *v} })
	if err != nil {
		return err
	}
	err = export(x, func(last *exportBlock) ([]exportBlock, error) {
		if last == nil {
			last = &exportBlock{}
		}
		rows, err := x.s.pool.Query(ctx, `SELECT 'block', participant_id, blocked_id, created_at FROM blocks
			WHERE tenant = $1 AND (participant_id, blocked_id) > ($2, $3) AND ($4 = '' OR participant_id = $4)
			ORDER BY participant_id, blocked_id LIMIT $5`, x.tenant, last.ID, last.Blocked, participant, exportPage)
		if err != nil {
			return nil, err
		}
		return pgx.CollectRows(rows, func(row pgx.CollectableRow) (v exportBlock, err error) {
			err = row.Scan(&v.Kind, &v.ID, &v.Blocked, &v.At)
			v.At = v.At.UTC()
			return v, err
		})
	}, func(v *exportBlock) any { return v })
	if err != nil {
		return err
	}
	return exportList(x, func(cursor string) ([]Grant, string, error) {
		q.Cursor = cursor
		return x.s.Grants(ctx, x.tenant, q)
	}, func(v *Grant) any { return exportGrant{"grant", *v} })
}

// ExportParticipant writes everything stored about a participant, a JSON object a
// line. The last line says that it is whole. Without link files have no URLs.
func (s *Store) ExportParticipant(ctx context.Context, tenant, participant string, w io.Writer, link LinkFiles) error {
	x, err := s.exporter(w, link, tenant, participant)
	if err != nil {
		return err
	}
	if err := x.people(ctx, participant); err != nil {
		return err
	}
	for _, reactions := range []bool{false, true} {
		err := export(x, func(after *storedEvent) ([]storedEvent, error) {
			return s.eventsOf(ctx, tenant, participant, reactions, after, exportPage)
		}, x.event)
		if err != nil {
			return err
		}
	}

	// after is the arguments of the queries below.
	after := func(id int64) []any { return []any{tenant, participant, id, exportPage} }
	err = export(x, func(last *HeldItem) ([]HeldItem, error) {
		id := int64(0)
		if last != nil {
			id = last.ID
		}
		rows, err := s.pool.Query(ctx, `SELECT `+heldColumns+fromHeld+`
			WHERE h.tenant = $1 AND h.sender_id = $2 AND h.id > $3 ORDER BY h.id LIMIT $4`, after(id)...)
		if err != nil {
			return nil, err
		}
		return pgx.CollectRows(rows, scanHeld)
	}, func(h *HeldItem) any {
		x.link(h.Board, h.Room, h.Event)
		return exportHeld{"held", h.Board, h.Room, h.Cause, h.Event}
	})
	if err != nil {
		return err
	}
	err = export(x, func(last *exportFile) ([]exportFile, error) {
		id := uuid.Nil.String()
		if last != nil {
			id = last.File.ID
		}
		rows, err := s.pool.Query(ctx, `SELECT id::text, name, size, type, width, height, board, room, created_at FROM files
			WHERE tenant = $1 AND sender_id = $2 AND id > $3 AND event_id IS NULL ORDER BY id LIMIT $4`,
			tenant, participant, id, exportPage)
		if err != nil {
			return nil, err
		}
		return pgx.CollectRows(rows, func(row pgx.CollectableRow) (v exportFile, err error) {
			f := &v.File
			v.Kind = "file"
			err = row.Scan(&f.ID, &f.Name, &f.Size, &f.Type, &f.Width, &f.Height, &v.Board, &v.Room, &v.At)
			v.At = v.At.UTC()
			return v, err
		})
	}, func(v *exportFile) any { return v })
	if err != nil {
		return err
	}
	err = export(x, func(last *exportRead) ([]exportRead, error) {
		id := int64(0)
		if last != nil {
			id = last.id
		}
		rows, err := s.pool.Query(ctx, `
			SELECT r.id, r.board, r.key, m.seq, m.updated_at FROM read_markers m JOIN rooms r ON r.id = m.room_id
			WHERE r.tenant = $1 AND m.participant_id = $2 AND m.room_id > $3 ORDER BY m.room_id LIMIT $4`, after(id)...)
		if err != nil {
			return nil, err
		}
		return pgx.CollectRows(rows, func(row pgx.CollectableRow) (v exportRead, err error) {
			v.Kind = "read"
			err = row.Scan(&v.id, &v.Board, &v.Room, &v.ReadSeq, &v.At)
			v.At = v.At.UTC()
			return v, err
		})
	}, func(v *exportRead) any { return v })
	if err != nil {
		return err
	}
	err = x.members(ctx, `m.participant_id = $2`, participant)
	if err != nil {
		return err
	}
	boards, err := s.mentionedOn(ctx, tenant)
	if err != nil {
		return err
	}
	for _, board := range boards {
		err = export(x, func(last *exportMention) ([]exportMention, error) {
			id := int64(0)
			if last != nil {
				id = last.id
			}
			rows, err := s.pool.Query(ctx, `
				SELECT m.id, m.board, r.key, e.id::text, e.seq, e.ts FROM mentions m
				JOIN rooms r ON r.id = m.room_id JOIN events e ON e.room_id = m.room_id AND e.seq = m.seq
				WHERE m.tenant = $1 AND m.participant_id = $2 AND m.id > $3 AND m.board = $5 ORDER BY m.id LIMIT $4`,
				append(after(id), board)...)
			if err != nil {
				return nil, err
			}
			return pgx.CollectRows(rows, func(row pgx.CollectableRow) (v exportMention, err error) {
				v.Kind = "mention"
				err = row.Scan(&v.id, &v.Board, &v.Room, &v.Event, &v.Seq, &v.At)
				v.At = v.At.UTC()
				return v, err
			})
		}, func(v *exportMention) any { return v })
		if err != nil {
			return err
		}
	}
	if err := x.notifications(ctx, participant); err != nil {
		return err
	}
	err = export(x, func(last *exportReport) ([]exportReport, error) {
		id := int64(0)
		if last != nil {
			id = last.id
		}
		rows, err := s.pool.Query(ctx, `
			SELECT p.id, p.board, r.key, p.event_id::text, p.reason, p.created_at, p.resolved_at
			FROM reports p JOIN rooms r ON r.id = p.room_id
			WHERE p.tenant = $1 AND p.participant_id = $2 AND p.id > $3 ORDER BY p.id LIMIT $4`, after(id)...)
		if err != nil {
			return nil, err
		}
		return pgx.CollectRows(rows, func(row pgx.CollectableRow) (v exportReport, err error) {
			v.Kind = "report"
			err = row.Scan(&v.id, &v.Board, &v.Room, &v.Event, &v.Reason, &v.At, &v.Resolved)
			v.At, v.Resolved = v.At.UTC(), utc(v.Resolved)
			return v, err
		})
	}, func(v *exportReport) any { return v })
	if err != nil {
		return err
	}
	return x.end()
}

// mentionedOn lists the boards of a tenant. The index of mentions goes by the board
// before the participant.
func (s *Store) mentionedOn(ctx context.Context, tenant string) ([]string, error) {
	rows, err := s.pool.Query(ctx, `SELECT DISTINCT board FROM rooms WHERE tenant = $1 ORDER BY board`, tenant)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// ExportTenant writes the participants, rooms and events of a tenant, a JSON object a
// line. The last line says that it is whole.
func (s *Store) ExportTenant(ctx context.Context, tenant string, w io.Writer, link LinkFiles) error {
	x, err := s.exporter(w, link, tenant, "")
	if err != nil {
		return err
	}
	if err := x.people(ctx, ""); err != nil {
		return err
	}
	var last RoomInfo
	for {
		// By the names, which a room keeps, and not by its id, which has no index with the
		// tenant.
		rows, err := s.pool.Query(ctx, `SELECT `+roomInfoColumns+` FROM rooms
			WHERE tenant = $1 AND (board, key) > ($2, $3) ORDER BY board, key LIMIT $4`, tenant, last.Board, last.Room, exportPage)
		if err != nil {
			return err
		}
		rooms, err := pgx.CollectRows(rows, scanRoomInfo)
		if err != nil {
			return err
		}
		for _, r := range rooms {
			if err := x.room(ctx, r); err != nil {
				return err
			}
		}
		if len(rooms) < exportPage {
			return x.end()
		}
		last = rooms[len(rooms)-1]
	}
}

// members writes who is in which rooms, for those that a condition on m and $2 is true of.
func (x *exporter) members(ctx context.Context, where string, arg any) error {
	return export(x, func(last *exportMember) ([]exportMember, error) {
		if last == nil {
			last = &exportMember{}
		}
		rows, err := x.s.pool.Query(ctx, `
			SELECT 'member', r.board, r.key, m.participant_id, m.role, m.joined_at, r.id
			FROM room_members m JOIN rooms r ON r.id = m.room_id
			WHERE r.tenant = $1 AND `+where+` AND (m.room_id, m.participant_id) > ($3, $4)
			ORDER BY m.room_id, m.participant_id LIMIT $5`, x.tenant, arg, last.room, last.ID, exportPage)
		if err != nil {
			return nil, err
		}
		return pgx.CollectRows(rows, func(row pgx.CollectableRow) (v exportMember, err error) {
			err = row.Scan(&v.Kind, &v.Board, &v.Room, &v.ID, &v.Role, &v.JoinedAt, &v.room)
			v.JoinedAt = v.JoinedAt.UTC()
			return v, err
		})
	}, func(v *exportMember) any { return v })
}

func (x *exporter) room(ctx context.Context, r RoomInfo) error {
	if err := x.put(exportRoom{"room", r}); err != nil {
		return err
	}
	if err := x.members(ctx, `m.room_id = $2`, r.id); err != nil || r.Events == 0 {
		return err
	}
	return export(x, func(after *storedEvent) ([]storedEvent, error) {
		seq := int64(0)
		if after != nil {
			seq = after.Event.Seq
		}
		rows, err := x.s.pool.Query(ctx, `SELECT `+originalColumns+`, `+eventColumns+` FROM events
			WHERE room_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`, r.id, seq, exportPage)
		if err != nil {
			return nil, err
		}
		return pgx.CollectRows(rows, func(row pgx.CollectableRow) (storedEvent, error) {
			v, err := scanStored(row)
			v.Board, v.Room = r.Board, r.Room
			v.Event.ConcealVote("", true)
			v.Event.ShowResults()
			return v, err
		})
	}, x.event)
}
