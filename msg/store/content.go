package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/lesomnus/flux/msg/session"
)

const (
	// TypeVote is of its sender for options of a poll, one standing per poll.
	TypeVote = "m.vote"
	// TypePollClose ends a poll before its time, or one that has none.
	TypePollClose = "m.poll_close"
	// TypePreview says what is behind the links of its target. Only the server writes it.
	TypePreview = "m.preview"
)

// Whom the results of a poll are shown to before it is closed.
const (
	ResultsAlways = "always"
	ResultsVoted  = "voted"
	ResultsClosed = "closed"
)

// Extra is what an event has that few have.
type Extra struct {
	Silent bool `json:"silent,omitempty"`
	// NoPreviews keeps the links of the message from being looked at.
	NoPreviews bool `json:"no_previews,omitempty"`
	// Avatar is of a sender that the site's backend made up.
	Avatar string `json:"avatar,omitempty"`
	Poll   *Rules `json:"poll,omitempty"`
	Vote   *Vote  `json:"vote,omitempty"`
	// ExpiresIn is in seconds from when the message is written, and gone by then.
	ExpiresIn int64 `json:"expires_in,omitempty"`
}

// Rules are of a poll. They never change.
type Rules struct {
	Options  []string   `json:"options"`
	Multiple bool       `json:"multiple"`
	Named    bool       `json:"named"`
	Results  string     `json:"results"`
	ClosesAt *time.Time `json:"closes_at"`
	// ClosesIn is in seconds from when the message is written, and gone by then.
	ClosesIn int64 `json:"closes_in,omitempty"`
}

// Vote is on an [TypeVote], and on the redaction of one.
type Vote struct {
	Options []int `json:"options,omitempty"`
	// Secret hides who it is from, and Hidden what for.
	Secret bool `json:"secret,omitempty"`
	Hidden bool `json:"hidden,omitempty"`
}

// Poll is a poll as readers get it.
type Poll struct {
	Rules
	Closed bool `json:"closed"`
	// Votes are by option, and nil for who may not see them yet.
	Votes  []int `json:"votes"`
	Voters int   `json:"voters"`

	votes []int
}

// MyVote is the standing vote of who reads.
type MyVote struct {
	ID      string `json:"id"`
	Options []int  `json:"options"`
}

// voter is the sender of a secret vote for everybody else.
var voter = Sender{ID: "voter", Kind: session.KindAnon, Name: "voter"}

// written is what goes in the row: times instead of how long there is.
func (x *Extra) written(now time.Time) (*Extra, *time.Time) {
	if x == nil {
		return nil, nil
	}
	out, expires := *x, (*time.Time)(nil)
	after := func(seconds int64) *time.Time {
		if seconds == 0 {
			return nil
		}
		at := now.UTC().Add(time.Duration(seconds) * time.Second).Truncate(time.Millisecond)
		return &at
	}
	expires, out.ExpiresIn = after(x.ExpiresIn), 0
	if x.Poll != nil {
		p := *x.Poll
		p.ClosesAt, p.ClosesIn = after(p.ClosesIn), 0
		out.Poll = &p
	}
	return &out, expires
}

// encode is the column, NULL for nothing.
func (x *Extra) encode() ([]byte, error) {
	if x == nil {
		return nil, nil
	}
	raw, err := json.Marshal(x)
	if string(raw) == `{}` {
		return nil, err
	}
	return raw, err
}

type tally struct {
	ClosedAt *time.Time
	Voters   int
	Votes    []int
}

func readTally(raw []byte, options int) (t tally, err error) {
	t.Votes = make([]int, options)
	if raw == nil {
		return t, nil
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return t, err
	}
	for k, v := range m {
		switch i, notNumber := strconv.Atoi(k); {
		case k == "voters":
			err = json.Unmarshal(v, &t.Voters)
		case k == "closed_at":
			err = json.Unmarshal(v, &t.ClosedAt)
		case notNumber == nil && i >= 0 && i < options:
			err = json.Unmarshal(v, &t.Votes[i])
		}
		if err != nil {
			return t, err
		}
	}
	return t, nil
}

// closed is whether a poll takes no votes any more.
func (r *Rules) closed(t *tally) bool {
	return t.ClosedAt != nil || r.ClosesAt != nil && !time.Now().Before(*r.ClosesAt)
}

// fill sets what the columns extra and tally say. The results of a poll are left out
// where not everybody may have them: [Event.ShowResults] is for who may.
func (e *Event) fill(x *Extra, rawTally []byte) error {
	if x == nil {
		return nil
	}
	e.extra = x
	e.Silent, e.Sender.Avatar = x.Silent, x.Avatar
	if x.Vote != nil {
		e.Options = x.Vote.Options
	}
	if x.Poll == nil {
		return nil
	}
	t, err := readTally(rawTally, len(x.Poll.Options))
	e.Poll = &Poll{Rules: *x.Poll, Closed: x.Poll.closed(&t), Voters: t.Voters, votes: t.Votes}
	if e.Poll.Closed || x.Poll.Results == ResultsAlways {
		e.ShowResults()
	}
	return err
}

func (e *Event) ShowResults() {
	if e.Poll != nil {
		e.Poll.Votes = e.Poll.votes
	}
}

// ConcealVote takes out of a vote, and of the redaction of one, what the poll keeps from
// the viewer. Staff get what was voted for, and not by whom.
func (e *Event) ConcealVote(viewer string, staff bool) {
	if e.extra == nil || e.extra.Vote == nil || viewer != "" && e.Sender.ID == viewer {
		return
	}
	if e.extra.Vote.Secret {
		e.Sender = voter
	}
	if e.extra.Vote.Hidden && !staff {
		e.Options = nil
	}
}

// WantsPreviews reports whether its sender minds that links are looked at.
func (e *Event) WantsPreviews() bool { return e.extra == nil || !e.extra.NoPreviews }

// prepareContent is [Store.prepare] for the types of this file.
func (s *Store) prepareContent(ctx context.Context, k RoomKey, from *session.Participant, d Draft) (effect, error) {
	var (
		typ, sender    string
		redacted, held bool
		rawExtra, raw  []byte
		sameText       bool
	)
	err := s.pool.QueryRow(ctx, `SELECT type, sender_id, redacted, held, extra, tally, edited_seq IS NOT DISTINCT FROM $5 FROM events
		WHERE room_id = `+roomID+` AND id = $4`, k.Tenant, k.Board, k.Room, *d.Target, d.EditedSeq,
	).Scan(&typ, &sender, &redacted, &held, &rawExtra, &raw, &sameText)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, refuse("not_found", "no event %s in the room", *d.Target)
	}
	if err != nil {
		return nil, err
	}
	x := &Extra{}
	if rawExtra != nil {
		if err := json.Unmarshal(rawExtra, x); err != nil {
			return nil, err
		}
	}
	switch {
	case redacted:
		return nil, refuse("invalid", "the target is redacted")
	case held:
		return nil, refuse("forbidden", "the target waits for staff")
	case typ != TypeMessage:
		return nil, refuse("invalid", "the target is not a message")
	}

	if d.Type == TypePreview {
		found := d.Staff == nil // and not taken off
		if found && (x.NoPreviews || !sameText) {
			return nil, refuse("invalid", "the target changed since its links were read")
		}
		return func(b *pgx.Batch, room int64, back int) {
			if found {
				// The same again under the lock. Dividing by the rows makes the transaction fail
				// when there is none, and the next try is refused above.
				b.Queue(`SELECT 1 / count(*) FROM events WHERE room_id = $1 AND id = $2 AND NOT redacted AND NOT held
					AND edited_seq IS NOT DISTINCT FROM $3 AND (extra ->> 'no_previews') IS DISTINCT FROM 'true'`,
					room, *d.Target, d.EditedSeq)
			}
			// What was said before is over, and this as well if the message was redacted since.
			// When staff take it away it does not come back.
			b.Queue(`UPDATE events SET content = NULL WHERE room_id = $1 AND target = $2 AND type = 'm.preview' AND NOT redacted
				AND (seq < (SELECT head_seq - $3 FROM rooms WHERE id = $1)
					OR EXISTS (SELECT 1 FROM events e WHERE e.room_id = $1 AND e.id = $2 AND e.redacted))`, room, *d.Target, back)
			b.Queue(`UPDATE events SET previews = CASE WHEN json_array_length($3::json -> 'previews') > 0 THEN $3::json -> 'previews' END,
					extra = CASE WHEN $4 THEN coalesce(extra, '{}') || '{"no_previews": true}' ELSE extra END
				WHERE room_id = $1 AND id = $2 AND NOT redacted`, room, *d.Target, []byte(d.Content), d.Staff != nil)
		}, nil
	}

	if x.Poll == nil {
		return nil, refuse("invalid", "the target is not a poll")
	}
	t, err := readTally(raw, len(x.Poll.Options))
	if err != nil {
		return nil, err
	}
	closed := x.Poll.closed(&t)
	if d.Type == TypePollClose {
		switch {
		case sender != from.ID && !from.HasRole(session.RoleModerator):
			return nil, refuse("forbidden", "the poll is somebody else's")
		case closed:
			return nil, refuse("already", "the poll is closed")
		}
		return func(b *pgx.Batch, room int64, _ int) {
			b.Queue(`UPDATE events SET tally = coalesce(tally, '{}') || jsonb_build_object('closed_at', clock_timestamp())
				WHERE room_id = $1 AND id = $2 AND NOT redacted`, room, *d.Target)
		}, nil
	}

	v := d.Extra.Vote
	switch {
	case closed:
		return nil, refuse("forbidden", "the poll is closed")
	case len(v.Options) > 1 && !x.Poll.Multiple:
		return nil, refuse("invalid", "the poll takes one option")
	case slices.Max(v.Options) >= len(x.Poll.Options):
		return nil, refuse("invalid", "the poll has no such option")
	}
	v.Secret, v.Hidden = !x.Poll.Named, x.Poll.Results != ResultsAlways
	return func(b *pgx.Batch, room int64, _ int) { b.Queue(countVote, room, *d.Target, v.keys(), 1) }, nil
}

// keys are what a vote changes of the tally.
func (v *Vote) keys() []string {
	keys := []string{"voters"}
	for _, o := range v.Options {
		keys = append(keys, strconv.Itoa(o))
	}
	return keys
}

const countVote = `UPDATE events e SET tally = coalesce(e.tally, '{}') || (
		SELECT jsonb_object_agg(k, greatest(coalesce((e.tally ->> k)::integer, 0) + $4::integer, 0)) FROM unnest($3::text[]) AS k)
	WHERE e.room_id = $1 AND e.id = $2 AND NOT e.redacted`

// prepareUnvote is for the redaction of a vote. Results that are out do not change any
// more, unless staff take a vote away, or its sender is erased.
func (s *Store) prepareUnvote(ctx context.Context, k RoomKey, from *session.Participant, d Draft, poll string, vote *Vote) (effect, error) {
	var rawExtra, raw []byte
	err := s.pool.QueryRow(ctx, `SELECT extra, tally FROM events WHERE room_id = `+roomID+` AND id = $4 AND NOT redacted`,
		k.Tenant, k.Board, k.Room, poll).Scan(&rawExtra, &raw)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	if err == nil && rawExtra != nil && from.Kind != session.KindStaff {
		x := &Extra{}
		if err := json.Unmarshal(rawExtra, x); err != nil {
			return nil, err
		}
		if x.Poll != nil {
			t, err := readTally(raw, len(x.Poll.Options))
			if err != nil {
				return nil, err
			}
			if x.Poll.closed(&t) {
				return nil, refuse("forbidden", "the poll is closed")
			}
		}
	}
	*d.Extra = Extra{Vote: vote}
	return func(b *pgx.Batch, room int64, _ int) {
		b.Queue(`
			WITH gone AS (
				UPDATE events SET redacted = true
				WHERE room_id = $1 AND id = $5 AND NOT redacted RETURNING 1
			) `+countVote+` AND EXISTS (SELECT 1 FROM gone)`, room, poll, vote.keys(), -1, *d.Target)
	}, nil
}

// standingVote answers a vote on a poll that has one already.
func (s *Store) standingVote(ctx context.Context, k RoomKey, from *session.Participant, target string) error {
	var id string
	err := s.pool.QueryRow(ctx, `SELECT id::text FROM events WHERE room_id = `+roomID+`
		AND type = 'm.vote' AND NOT redacted AND target = $4 AND sender_id = $5`,
		k.Tenant, k.Board, k.Room, target, from.ID).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return errAgain
	}
	if err != nil {
		return err
	}
	return &Refusal{Code: "already", Message: "already voted; take that back first", EventID: id}
}

// addMyVotes fills in what the reader voted. It is asked apart, and only when there is a
// poll with votes among the events: in the statement of a page it cost PostgreSQL 15 % more
// for every page.
func (s *Store) addMyVotes(ctx context.Context, k RoomKey, events []*Event, reader string) error {
	polls := map[string]*Event{}
	var ids []string
	for _, e := range events {
		if e.Poll != nil && e.Poll.Voters > 0 {
			polls[e.ID] = e
			ids = append(ids, e.ID)
		}
	}
	if len(ids) == 0 || reader == "" {
		return nil
	}
	rows, err := s.pool.Query(ctx, `SELECT target::text, id::text, extra -> 'vote' -> 'options' FROM events
		WHERE room_id = `+roomID+` AND target = ANY($4::uuid[]) AND sender_id = $5 AND type = 'm.vote' AND NOT redacted`,
		k.Tenant, k.Board, k.Room, ids, reader)
	if err != nil {
		return err
	}
	var (
		target string
		v      MyVote
	)
	_, err = pgx.ForEachRow(rows, []any{&target, &v.ID, &v.Options}, func() error {
		polls[target].voted(&MyVote{ID: v.ID, Options: slices.Clone(v.Options)})
		return nil
	})
	return err
}

func (e *Event) voted(v *MyVote) {
	if e.MyVote = v; v != nil && e.Poll != nil && e.Poll.Results == ResultsVoted {
		e.ShowResults()
	}
}

// PollOf reads a message that is a poll, with the vote of the reader if there is one.
func (s *Store) PollOf(ctx context.Context, k RoomKey, id, reader string) (*Event, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+eventColumns+` FROM events
		WHERE room_id = `+roomID+` AND id = $4`, k.Tenant, k.Board, k.Room, id)
	if err != nil {
		return nil, err
	}
	e, err := pgx.CollectExactlyOneRow(rows, scanEvent)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && e.Poll == nil {
		return nil, refuse("not_found", "no such poll in the room")
	}
	if err != nil {
		return nil, err
	}
	return e, s.addMyVotes(ctx, k, []*Event{e}, reader)
}

// ListedVote is a vote with whose it is.
type ListedVote struct {
	Participant Sender    `json:"participant"`
	Options     []int     `json:"options"`
	At          time.Time `json:"at"`

	seq int64
}

// Votes lists who voted for what, the latest first. Whether the poll is one that tells is
// for the caller to see to.
func (s *Store) Votes(ctx context.Context, k RoomKey, poll, cursor string, limit int) ([]ListedVote, string, error) {
	q := &query{args: []any{k.Tenant, k.Board, k.Room, poll}}
	sql := `SELECT sender_id, sender_kind, sender_name, extra -> 'vote' -> 'options', ts, seq FROM events
		WHERE room_id = ` + roomID + ` AND target = $4 AND type = 'm.vote' AND NOT redacted`
	if cursor != "" {
		var last int64
		if err := decodeCursor(cursor, "votes", &last); err != nil {
			return nil, "", err
		}
		sql += ` AND seq < ` + q.arg(last)
	}
	rows, err := s.pool.Query(ctx, sql+` ORDER BY seq DESC LIMIT `+q.arg(limit+1), q.args...)
	if err != nil {
		return nil, "", explain(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (v ListedVote, err error) {
		err = row.Scan(&v.Participant.ID, &v.Participant.Kind, &v.Participant.Name, &v.Options, &v.At, &v.seq)
		v.At = v.At.UTC()
		return v, err
	})
	if err != nil {
		return nil, "", explain(err)
	}
	out, next := cut(out, limit, func(v ListedVote) string { return encodeCursor("votes", v.seq) })
	return out, next, nil
}

// byStaff appends an event about another that staff ask for.
func (s *Store) byStaff(ctx context.Context, k RoomKey, d Draft, actor, action string) (*Event, error) {
	id, err := uuid.NewV7()
	if err != nil {
		return nil, err
	}
	d.ID = id.String()
	d.Staff = &StaffAction{Actor: actor, Action: action, Board: k.Board, Room: k.Room, Event: *d.Target}
	e, _, err := s.Append(ctx, k, &staff, d)
	return e, err
}

// ClosePollByStaff closes a poll whoever's it is.
func (s *Store) ClosePollByStaff(ctx context.Context, k RoomKey, target, actor string) (*Event, error) {
	return s.byStaff(ctx, k, Draft{Type: TypePollClose, Target: &target}, actor, "close_poll")
}

// RemovePreviews takes the previews off a message, for good.
func (s *Store) RemovePreviews(ctx context.Context, k RoomKey, target, actor string) (*Event, error) {
	return s.byStaff(ctx, k, Draft{Type: TypePreview, Target: &target, Content: json.RawMessage(`{"previews":[]}`)}, actor, "remove_previews")
}

// expiredContent is on the redaction of a message whose time was over.
var expiredContent = json.RawMessage(`{"reason":"expired"}`)

// Expire redacts messages of all tenants whose time is over, limit at most, and returns
// how many it was. Those that staff have reports of wait until they looked.
func (s *Store) Expire(ctx context.Context, limit int) (int, error) {
	type place struct {
		RoomKey
		ID string
	}
	// Those that are gone by now, the ones of the last time among them.
	if _, err := s.pool.Exec(ctx, `DELETE FROM expiring x WHERE x.expires_at <= now() AND NOT EXISTS (
			SELECT 1 FROM events e WHERE e.room_id = x.room_id AND e.id = x.event_id AND NOT e.redacted)`); err != nil {
		return 0, err
	}
	rows, err := s.pool.Query(ctx, `
		SELECT r.tenant, r.board, r.key, e.id::text
		FROM expiring x JOIN rooms r ON r.id = x.room_id JOIN events e ON e.room_id = x.room_id AND e.id = x.event_id
		WHERE x.expires_at <= now() AND NOT e.redacted AND NOT e.held AND NOT EXISTS (
			SELECT 1 FROM reports p WHERE p.tenant = r.tenant AND p.room_id = e.room_id AND p.event_id = e.id AND p.resolved_at IS NULL)
		ORDER BY x.expires_at LIMIT $1`, limit)
	if err != nil {
		return 0, err
	}
	due, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (p place, err error) {
		return p, row.Scan(&p.Tenant, &p.Board, &p.Room, &p.ID)
	})
	if err != nil {
		return 0, err
	}
	n := 0
	for _, p := range due {
		id, err := uuid.NewV7()
		if err != nil {
			return n, err
		}
		_, _, err = s.Append(ctx, p.RoomKey, &staff, Draft{ID: id.String(), Type: TypeRedaction, Target: &p.ID, Content: expiredContent})
		if refusal := (*Refusal)(nil); errors.As(err, &refusal) && (refusal.Code == "already" || refusal.Code == "not_found") {
			continue
		}
		if err != nil {
			return n, err
		}
		n++
	}
	return n, nil
}
