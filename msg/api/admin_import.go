package api

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

const (
	maxImport      = 4 << 20
	maxImportLines = 1000
	importTimeout  = time.Minute
	// maxImportClock is how far the clock of another system may be ahead.
	maxImportClock = time.Minute
	// maxImportID is of what another system calls somebody.
	maxImportID = 255
)

// importedLine is a line of an export, as far as an import reads it.
type importedLine struct {
	Kind  string `json:"kind"`
	Board string `json:"board"`
	Room  string `json:"room"`
	// Access is of a line `room`.
	Access      directory.RoomAccess `json:"access"`
	Participant struct {
		ID   string       `json:"id"`
		Kind session.Kind `json:"kind"`
		User string       `json:"user"`
	} `json:"participant"`
	Event struct {
		clientEvent
		TS     time.Time `json:"ts"`
		Sender struct {
			ID   string       `json:"id"`
			Kind session.Kind `json:"kind"`
			User string       `json:"user"`
			Name string       `json:"name"`
		} `json:"sender"`
		Redacted bool `json:"redacted"`
		// Files hides those of a send, which are uploads that are here.
		Files []store.File `json:"files"`
	} `json:"event"`
	Original *struct {
		Body    *string         `json:"body"`
		Content json.RawMessage `json:"content"`
	} `json:"original"`
}

// importReader reads the lines of one call.
type importReader struct {
	tenant *directory.Tenant
	// users are the site's ids of users by the participant ids that `participant` lines give.
	users map[string]string
}

// adminImport writes history. It does not come by [Server.send] or [Server.notify], so
// nobody hears of it.
func (s *Server) adminImport(ctx context.Context, c *staffCall) (any, error) {
	k, err := c.room()
	if err != nil {
		return nil, err
	}
	raw, err := io.ReadAll(http.MaxBytesReader(c.w, c.Body, maxImport))
	if err != nil {
		if _, ok := err.(*http.MaxBytesError); ok {
			return nil, err
		}
		return nil, refuse("invalid", "the body could not be read")
	}
	tenant, err := s.Directory.Tenant(ctx, c.tenant)
	if err != nil {
		return nil, err
	}
	events, private, err := readImport(tenant, raw)
	if err != nil {
		return nil, err
	}
	expiring := 0
	if age := c.board.Retention.MaxAge; age > 0 {
		oldest := time.Now().Add(-age)
		for _, e := range events {
			if e.TS.Before(oldest) {
				expiring++
			}
		}
	}

	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), importTimeout)
	defer cancel()
	out, err := s.Store.Import(ctx, k, events, private || strings.HasPrefix(k.Room, ownNames), c.caller.String())
	if err != nil {
		return nil, err
	}
	return struct {
		store.Imported
		Expiring int `json:"expiring"`
	}{out, expiring}, nil
}

func atLine(n int, err error) error {
	if e, ok := err.(*apiError); ok {
		return refuse(e.Code, fmt.Sprintf("line %d: %s", n, e.Message))
	}
	return err
}

func readImport(tenant *directory.Tenant, raw []byte) (_ []store.ImportEvent, private bool, _ error) {
	type numbered struct {
		n int
		importedLine
	}
	var (
		lines []numbered
		place *importedLine
		in    = importReader{tenant: tenant, users: map[string]string{}}
		n     int
	)
	for text := range bytes.Lines(raw) {
		n++
		if len(bytes.TrimSpace(text)) == 0 {
			continue
		}
		if n > maxImportLines {
			return nil, false, refuse("too_large", "over 1000 lines")
		}
		var l importedLine
		if err := unmarshal(text, &l); err != nil {
			return nil, false, atLine(n, err)
		}
		switch l.Kind {
		case "participant":
			if p := l.Participant; p.Kind == session.KindUser && p.User != "" {
				if err := checkUser(p.User); err != nil {
					return nil, false, atLine(n, err)
				}
				in.users[p.ID] = p.User
			}
		case "event":
			if place != nil && (place.Board != l.Board || place.Room != l.Room) {
				return nil, false, atLine(n, refuse("invalid", "events of more than one room"))
			}
			place = &l
			if staysBehind(&l) {
				continue
			}
			lines = append(lines, numbered{n, l})
		case "room":
			private = private || l.Access == directory.RoomMembers
		case "export", "member", "block", "ban", "grant", "end":
		default:
			return nil, false, atLine(n, refuse("invalid", "kind is not one of an export"))
		}
	}
	// Once all are read, since the participants may come after.
	events := make([]store.ImportEvent, len(lines))
	for i := range lines {
		e, err := in.event(&lines[i].importedLine)
		if err != nil {
			return nil, false, atLine(lines[i].n, err)
		}
		e.Line = lines[i].n
		events[i] = e
	}
	return events, private, nil
}

func checkUser(user string) error {
	if user == "" || len(user) > maxImportID || strings.ContainsRune(user, 0) {
		return refuse("invalid", "user is not 1..255 bytes")
	}
	return nil
}

func (in *importReader) event(l *importedLine) (store.ImportEvent, error) {
	ev := l.Event
	out := store.ImportEvent{TS: ev.TS.UTC().Truncate(time.Microsecond), Redacted: ev.Redacted}
	switch {
	case ev.TS.Before(time.Unix(0, 0)):
		return out, refuse("invalid", "ts is missing, or before 1970")
	case ev.TS.After(time.Now().Add(maxImportClock)):
		return out, refuse("invalid", "ts is in the future")
	}
	from, err := in.sender(l)
	if err != nil {
		return out, err
	}
	out.From = *from

	reason := string(ev.Content)
	ev.Poll = nil // its votes stay behind: [pollText]
	if l.Original != nil {
		ev.Body, ev.Content = l.Original.Body, l.Original.Content
	}
	// What a client may not send is checked as something like it that it may.
	switch {
	case ev.Type == store.TypeHold || ev.Type == store.TypeRelease:
		if from.Kind != session.KindStaff {
			return out, refuse("invalid", ev.Type+" is by staff")
		}
		ev.Type = store.TypeUnpin
	case ev.Redacted:
		ev.Body, ev.Content = new("-"), nil
	}
	if p := l.Event.Poll; p != nil && ev.Body != nil && !ev.Redacted {
		ev.Body = new(pollText(*ev.Body, p.Options))
	}
	if len(ev.Files) > 0 && (ev.Body == nil || *ev.Body == "") {
		// The files do not come along, and it may have been nothing else.
		var names []string
		for _, f := range ev.Files {
			names = append(names, f.Name)
		}
		ev.Body = new(strings.ReplaceAll(strings.Join(names, ", "), "\x00", ""))
	}
	if out.Draft, err = ev.draft(); err != nil {
		return out, err
	}
	out.Type = l.Event.Type
	if ev.Redacted {
		out.Body = nil
	} else if out.Type == store.TypeMessage {
		out.Mentions, err = in.mentions(ev.Mentions, from.ID)
	}
	if out.Type == store.TypeRedaction && from.Kind == session.KindStaff {
		// It has clients take the name off as well.
		var why struct {
			Reason string `json:"reason"`
		}
		if json.Unmarshal([]byte(reason), &why) == nil && why.Reason == "erased" {
			out.Content = json.RawMessage(`{"reason":"erased"}`)
		}
	}
	return out, err
}

func (in *importReader) sender(l *importedLine) (*session.Participant, error) {
	p := l.Event.Sender
	known := participantPattern.MatchString(p.ID)
	if !utf8.ValidString(p.ID) || strings.ContainsRune(p.ID, 0) || len(p.ID) > maxImportID {
		return nil, refuse("invalid", "sender.id is over 255 bytes, or not text")
	}
	switch p.Kind {
	case session.KindStaff:
		return &session.Participant{ID: "staff", Kind: session.KindStaff, Name: "staff"}, nil
	case session.KindSystem:
		if p.ID != "system" && !senderID.MatchString(strings.TrimPrefix(p.ID, "system:")) {
			return nil, refuse("invalid", "sender.id is not that of a message of the site")
		}
		return &session.Participant{ID: p.ID, Kind: p.Kind, Name: cmp.Or(session.CleanName(p.Name), "system")}, nil
	case session.KindUser, session.KindAnon:
	default:
		return nil, refuse("invalid", "sender.kind is anon, user, staff or system")
	}
	if p.ID == store.ErasedSender {
		return &session.Participant{ID: p.ID, Kind: p.Kind, Name: p.ID}, nil
	}
	if p.Kind == session.KindAnon {
		switch {
		case known:
			return session.ImportedParticipant(p.Kind, p.ID, p.Name), nil
		case p.ID == "":
			return nil, refuse("invalid", "an anonymous sender needs an id")
		}
		return session.ImportedAnon(in.tenant, p.ID, p.Name), nil
	}
	user := p.User
	if user == "" {
		user = in.users[p.ID]
	}
	if user != "" {
		return session.ImportedUser(in.tenant, user, p.Name), checkUser(user)
	}
	if !known {
		return nil, refuse("invalid", "a sender of the kind user needs the site's id of it as user")
	}
	return session.ImportedParticipant(p.Kind, p.ID, p.Name), nil
}

func (in *importReader) mentions(ids []string, sender string) ([]string, error) {
	if len(ids) > maxMentions {
		return nil, refuse("too_large", "a message mentions 20 at most")
	}
	var out []string
	for _, id := range ids {
		if user := in.users[id]; user != "" {
			id = session.ParticipantID(in.tenant.ID, session.KindUser, user)
		} else if !participantPattern.MatchString(id) {
			return nil, refuse("invalid", "mentions has something that is no participant id")
		}
		if id != sender && !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	return out, nil
}
