package api

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/msg/webhook"
)

const (
	maxBody    = 16 << 10
	maxContent = 64 << 10
	// maxNesting is of content. encoding/json reads 10,000 levels and writes no more,
	// so what comes in just under that cannot be answered inside of a page.
	maxNesting = 100
	maxKey     = 64
	maxType    = 64
	maxRoom    = 200
)

var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// clientEvent is the fields of an event that a client sends.
type clientEvent struct {
	ID      string          `json:"id"`
	Type    string          `json:"type"`
	Body    *string         `json:"body"`
	Content json.RawMessage `json:"content"`
	Target  *string         `json:"target"`
	Thread  *string         `json:"thread"`
	ReplyTo *string         `json:"reply_to"`
	Key     *string         `json:"key"`
	// Mentions are participant ids, and MentionUsers the site's own ids of users.
	Mentions     []string `json:"mentions"`
	MentionUsers []string `json:"mention_users"`
	// Files are uploads of the sender.
	Files []clientFile `json:"files"`

	Poll *clientPoll `json:"poll"`
	// Options are what a vote is for.
	Options   []int `json:"options"`
	Silent    bool  `json:"silent"`
	ExpiresIn int64 `json:"expires_in"`
	// Previews is false for links that nobody is to look at.
	Previews *bool `json:"previews"`
}

// checkRoom checks the name of a room. The dots are refused because a URL cannot
// carry them as a path segment.
func checkRoom(room string) error {
	if room == "" || len(room) > maxRoom || room == "." || room == ".." ||
		!utf8.ValidString(room) || strings.ContainsRune(room, 0) {
		return refuse("invalid", "a room is named with 1..200 bytes of UTF-8")
	}
	return nil
}

// nesting is how many arrays and objects are within one another in valid JSON.
func nesting(raw []byte) int {
	depth, deepest, quoted := 0, 0, false
	for i := 0; i < len(raw); i++ {
		switch c := raw[i]; {
		case quoted && c == '\\':
			i++
		case c == '"':
			quoted = !quoted
		case quoted:
		case c == '[' || c == '{':
			depth++
			deepest = max(deepest, depth)
		case c == ']' || c == '}':
			depth--
		}
	}
	return deepest
}

// draft checks the event and keeps the fields that its type has.
func (e *clientEvent) draft() (store.Draft, error) {
	none := store.Draft{}
	if !uuidPattern.MatchString(e.ID) {
		return none, refuse("invalid", "id is not a lowercase UUID")
	}
	if len(e.Type) > maxType || !strings.Contains(e.Type, ".") || strings.ContainsRune(e.Type, 0) {
		return none, refuse("invalid", "type must have a dot in it and be 64 bytes at most")
	}
	for name, ref := range map[string]**string{"target": &e.Target, "thread": &e.Thread, "reply_to": &e.ReplyTo} {
		if *ref != nil && **ref == "" {
			*ref = nil
		}
		if *ref != nil && !uuidPattern.MatchString(**ref) {
			return none, refuse("invalid", name+" is not an event id")
		}
	}
	if string(e.Content) == "null" {
		e.Content = nil
	}
	if e.Body != nil {
		if len(*e.Body) > maxBody {
			return none, refuse("too_large", "body is over 16 KiB")
		}
		if strings.ContainsRune(*e.Body, 0) {
			return none, refuse("invalid", "body has a NUL in it")
		}
	}
	if len(e.Content) > maxContent {
		return none, refuse("too_large", "content is over 64 KiB")
	}
	if nesting(e.Content) > maxNesting {
		return none, refuse("invalid", "content is nested over 100 deep")
	}
	empty := (e.Body == nil || *e.Body == "") && e.Content == nil

	d := store.Draft{ID: e.ID, Type: e.Type}
	var err error
	if d.Extra, err = e.extra(); err != nil {
		return none, err
	}
	switch e.Type {
	case store.TypeMessage:
		if empty && len(e.Files) == 0 {
			return none, refuse("invalid", "a message needs a body, a content or files")
		}
		d.Body, d.Content, d.Thread, d.ReplyTo = e.Body, e.Content, e.Thread, e.ReplyTo
		return d, nil
	case store.TypeReaction:
		if e.Key == nil || *e.Key == "" || strings.ContainsRune(*e.Key, 0) {
			return none, refuse("invalid", "a reaction needs a key")
		}
		if len(*e.Key) > maxKey {
			return none, refuse("too_large", "key is over 64 bytes")
		}
		d.Key = e.Key
	case store.TypeEdit:
		if empty {
			return none, refuse("invalid", "an edit needs a body or a content")
		}
		d.Body, d.Content = e.Body, e.Content
	case store.TypeRedaction, store.TypePin, store.TypeUnpin, store.TypeVote, store.TypePollClose:
	case store.TypeHold, store.TypeRelease, store.TypePreview:
		return none, refuse("invalid", "only the server sends "+e.Type)
	default:
		d.Body, d.Content, d.Target = e.Body, e.Content, e.Target
		return d, nil
	}
	if e.Target == nil {
		return none, refuse("invalid", "a target is needed")
	}
	d.Target = e.Target
	return d, nil
}

// policy is who may write and react in the room.
func policy(b *directory.Board, r *store.Room) (write, react directory.Access) {
	write, react = b.Write, b.React
	if r.Write != "" {
		write = r.Write
	}
	if r.React != "" {
		react = r.React
	}
	return write, react
}

// send stores an event, which is published after that. It is the one way in, whether the event
// came over HTTP or a socket.
func (s *Server) send(ctx context.Context, q *request, ev *clientEvent) (*store.Event, bool, error) {
	if q.participant() == nil {
		return nil, false, refuse("forbidden", "the session only reads")
	}
	d, err := ev.draft()
	if err != nil {
		return nil, false, err
	}
	if d.Mentions, err = ev.mentions(q); err != nil {
		return nil, false, err
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), opTimeout)
	defer cancel()

	if q, err = s.admit(ctx, q); err != nil {
		return nil, false, err
	}
	room, err := s.Store.RoomPolicy(ctx, q.key)
	if err != nil {
		return nil, false, err
	}
	if room.Closed && d.Type != store.TypeRedaction {
		return nil, false, refuse("forbidden", "the room is closed")
	}
	if q.member.Blocked && d.Type != store.TypeRedaction {
		return nil, false, errBlocked
	}
	write, react := policy(q.board, &room)
	ok := false
	switch d.Type {
	case store.TypeReaction:
		ok = q.sess.Allowed(react)
	case store.TypeRedaction:
		ok = q.sess.Allowed(write) || q.sess.Allowed(react)
	case store.TypePin, store.TypeUnpin:
		ok = q.sess.Allowed(write) && q.sess.Allowed(directory.AccessWriters)
	case store.TypeVote:
		ok = q.sess.Allowed(react)
	default:
		ok = q.sess.Allowed(write)
	}
	if !ok {
		return nil, false, refuse("forbidden", "the policy of the room does not allow it")
	}
	if err := s.mayContain(ctx, q, &d); err != nil {
		return nil, false, err
	}

	if err := s.limitSend(q, d.Type); err != nil {
		return nil, false, err
	}
	guard, err := s.guardOf(ctx, q.board)
	if err != nil {
		return nil, false, err
	}
	if d.Type != store.TypeRedaction { // taking back is always free
		if err := s.proven(q, guard); err != nil {
			return nil, false, err
		}
	}
	if q.shadowed && (d.Type == store.TypePin || d.Type == store.TypeUnpin) {
		return nil, false, refuse("forbidden", "the policy of the room does not allow it")
	}
	from, cause, err := q.participant(), "", s.pace(q, guard, &room, d.Type)
	if err == nil {
		err = s.attach(ctx, q, ev, &d)
	}
	if err == nil {
		from, cause, err = s.review(ctx, q, guard, &room, &d)
	}
	if err == nil {
		err = s.paid(q, guard, &room, d.Type)
	}
	if err != nil {
		// It may be the answer of one that got through that was lost.
		if e, dup, sentErr := s.Store.Sent(ctx, q.key, q.participant(), d.ID); sentErr == nil && dup {
			s.link(ctx, q.board, q.key.Room, e)
			return e, true, nil
		}
		return nil, false, err
	}
	if cause != "" {
		return s.hold(ctx, q.key, from, d, cause)
	}
	if q.shadowed && d.Type != store.TypeRedaction {
		return s.shadow(ctx, q, from, d)
	}
	e, dup, err := s.Store.Append(ctx, q.key, from, d)
	if refusal := (*store.Refusal)(nil); d.Type == store.TypeRedaction && errors.As(err, &refusal) && refusal.Code == "not_found" {
		return s.withdraw(ctx, q, d, err)
	}
	if err != nil {
		return nil, false, err
	}
	s.link(ctx, q.board, q.key.Room, e)
	if dup {
		return e, true, nil
	}
	s.notify(ctx, q.key, e)
	return e, false, nil
}

// notify queues what webhooks are told of an event that was just stored. The sockets
// hear of it by [Server.publishStored].
func (s *Server) notify(ctx context.Context, k store.RoomKey, e *store.Event) {
	if b, err := s.Directory.Board(ctx, k.Board); err == nil {
		s.Previews.Notify(ctx, b, k, e)
	}
	if len(e.Mentions) > 0 && !e.Silent {
		s.notice(ctx, k, webhook.MentionCreated, map[string]any{"event": e})
	}
	switch {
	case e.Poll != nil:
		s.metrics.polls.Inc("created")
	case e.Type == store.TypeVote:
		s.metrics.polls.Inc("voted")
	case e.Type == store.TypePollClose:
		s.metrics.polls.Inc("closed")
	}
	if e.Type == store.TypeMessage {
		s.notice(ctx, k, webhook.MessageCreated, map[string]any{"event": e})
	}
}
