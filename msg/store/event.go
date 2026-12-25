package store

import (
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/lesomnus/flux/msg/session"
)

// Event types flux gives a meaning to.
const (
	TypeMessage   = "m.message"
	TypeReaction  = "m.reaction"
	TypeEdit      = "m.edit"
	TypeRedaction = "m.redaction"
	TypePin       = "m.pin"
	TypeUnpin     = "m.unpin"
	// TypeHold hides its target from everybody but its sender, and TypeRelease shows
	// it again. Only the server writes them.
	TypeHold    = "m.hold"
	TypeRelease = "m.release"
)

type Sender struct {
	ID   string       `json:"id"`
	Kind session.Kind `json:"kind"`
	Name string       `json:"name"`
	// User is the site's own id of a user, for boards that show it. Nothing that is read
	// here has it: see [Store.Users].
	User string `json:"user,omitempty"`
	// Avatar is the URL of a picture, of senders that the site's backend made up.
	Avatar string `json:"avatar,omitempty"`
}

// Event is an event as the protocol shows it.
type Event struct {
	ID        string          `json:"id"`
	Seq       int64           `json:"seq"`
	Type      string          `json:"type"`
	TS        time.Time       `json:"ts"`
	Sender    Sender          `json:"sender"`
	Body      *string         `json:"body"`
	Content   json.RawMessage `json:"content"`
	Target    *string         `json:"target"`
	Thread    *string         `json:"thread"`
	ReplyTo   *string         `json:"reply_to"`
	Key       *string         `json:"key"`
	RelatesTo *string         `json:"relates_to"`
	Mentions  []string        `json:"mentions"` // of participants
	EditedSeq *int64          `json:"edited_seq"`
	Redacted  bool            `json:"redacted"`
	// Held says that it waits for staff: only they and its sender get its text.
	Held bool `json:"held,omitempty"`
	// Shadow says that nobody but its sender knows of it, see [CauseShadow]. No answer
	// tells of it.
	Shadow bool `json:"-"`
	// Files have no URL until somebody makes one for the reader.
	Files      []File          `json:"files,omitempty"`
	Reactions  json.RawMessage `json:"reactions"`
	ReplyCount int             `json:"reply_count"`
	Score      int             `json:"score"`
	// MyReactions maps a key to the id of the caller's reaction.
	MyReactions map[string]string `json:"my_reactions,omitempty"`

	Silent    bool       `json:"silent,omitempty"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	// Previews are what the last [TypePreview] of it said.
	Previews json.RawMessage `json:"previews,omitempty"`
	Poll     *Poll           `json:"poll,omitempty"`
	MyVote   *MyVote         `json:"my_vote,omitempty"`
	// Options are what a vote is for.
	Options []int `json:"options,omitempty"`

	extra *Extra
}

const eventColumns = `id::text, seq, type, ts, sender_id, sender_kind, sender_name,
	CASE WHEN edited_seq IS NULL THEN body ELSE edited_body END,
	CASE WHEN edited_seq IS NULL THEN content ELSE edited_content END,
	target::text, thread::text, reply_to::text, key, relates_to::text,
	coalesce(mentions, '{}'), edited_seq, redacted, held AND NOT redacted, reactions, reply_count, score,
	CASE WHEN redacted THEN NULL ELSE files END, extra, tally, previews, CASE WHEN redacted THEN NULL ELSE expires_at END`

// Preview is the event that a draft would make, before it has a seq.
func (d *Draft) Preview(from *session.Participant) *Event {
	e := &Event{
		ID: d.ID, Type: d.Type, TS: time.Now().UTC(), Sender: Sender{ID: from.ID, Kind: from.Kind, Name: from.Name},
		Body: d.Body, Content: d.Content, Target: d.Target, Thread: d.Thread, ReplyTo: d.ReplyTo, Key: d.Key,
		Mentions: append([]string{}, d.Mentions...), Files: append([]File(nil), d.Files...),
		Reactions: json.RawMessage(`{}`),
	}
	e.fillDraft(d, e.TS)
	return e
}

// fillDraft sets what the draft has that few have, as if it were written at a time.
func (e *Event) fillDraft(d *Draft, at time.Time) {
	x, expires := d.Extra.written(at)
	_ = e.fill(x, nil) // which fails only for a bad tally
	e.ExpiresAt = expires
}

func scanEvent(row pgx.CollectableRow) (*Event, error) { return scanEventAfter(row) }

// scanEventAfter scans the columns before those of the event into dest.
func scanEventAfter(row pgx.CollectableRow, dest ...any) (*Event, error) {
	var (
		e                         Event
		content, reactions, files []byte
		rawExtra, votes, previews []byte
	)
	err := row.Scan(append(dest, &e.ID, &e.Seq, &e.Type, &e.TS, &e.Sender.ID, &e.Sender.Kind, &e.Sender.Name,
		&e.Body, &content, &e.Target, &e.Thread, &e.ReplyTo, &e.Key, &e.RelatesTo,
		&e.Mentions, &e.EditedSeq, &e.Redacted, &e.Held, &reactions, &e.ReplyCount, &e.Score, &files,
		&rawExtra, &votes, &previews, &e.ExpiresAt)...)
	if err == nil && files != nil {
		err = json.Unmarshal(files, &e.Files)
	}
	if err == nil && rawExtra != nil {
		x := &Extra{}
		if err = json.Unmarshal(rawExtra, x); err == nil {
			err = e.fill(x, votes)
		}
	}
	e.TS, e.ExpiresAt = e.TS.UTC(), utc(e.ExpiresAt)
	e.Content, e.Reactions, e.Previews = content, reactions, previews
	return &e, err
}

// Conceal takes the text and the files out of an event that is held, unless the viewer sent it.
// Everything read for a participant goes through it.
func (e *Event) Conceal(viewer string) {
	if e.Held && (viewer == "" || e.Sender.ID != viewer) {
		e.Body, e.Content, e.Files, e.Previews, e.Poll = nil, nil, nil, nil, nil
	}
}
