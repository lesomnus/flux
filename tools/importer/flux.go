package importer

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"time"
)

// Flux moves a board of an export, `flux export` or `POST T/export`, to the target. It
// holds one room at a time. A nil target counts only.
type Flux struct {
	Target *Target
	// Board is the one of the export.
	Board string
	Rooms Rooms
	// Done hears of each room.
	Done func(from, room string, lines int, got Result, err error)
}

type fluxLine struct {
	Kind        string `json:"kind"`
	Board       string `json:"board"`
	Room        string `json:"room"`
	Lines       *int   `json:"lines"`
	Participant struct {
		ID   string `json:"id"`
		User string `json:"user"`
	} `json:"participant"`
	Event struct {
		TS     time.Time `json:"ts"`
		Sender struct {
			ID string `json:"id"`
		} `json:"sender"`
		Mentions []string `json:"mentions"`
	} `json:"event"`

	Write      *string `json:"write"`
	React      *string `json:"react"`
	Moderation *string `json:"moderation"`
	Closed     bool    `json:"closed"`

	Access  *string `json:"access"`
	History string  `json:"history"`
	Title   string  `json:"title"`
	// Direct is for how many people a conversation was opened.
	Direct *int `json:"direct"`

	// These are of a line `member`.
	Member   string    `json:"participant_id"`
	Role     string    `json:"role"`
	JoinedAt time.Time `json:"joined_at"`

	members []fluxLine
}

// ErrCut is of an export that has no end. What was in it is there.
var ErrCut = errors.New("the export has no last line: it was cut short, so export again and run this again")

// Move reads the export. The numbers are of the lines by their kind that were left out.
func (f *Flux) Move(ctx context.Context, r io.Reader) (left map[string]int, err error) {
	left = map[string]int{}
	users := map[string][]byte{}
	var (
		room  *fluxLine
		lines [][]byte
		last  time.Time
	)
	flush := func() error {
		if room == nil {
			return nil
		}
		from := room.Room
		name, err := f.Rooms.Name(Page{ID: from, Title: from})
		var got Result
		if err == nil && f.Target != nil {
			name, got, err = f.send(ctx, name, room, lines, users)
		}
		f.Done(from, name, len(lines), got, err)
		room, lines, last = nil, nil, time.Time{}
		if errors.Is(err, ErrToken) {
			return err
		}
		return ctx.Err()
	}
	in := bufio.NewReaderSize(r, 1<<20)
	for n := 1; ; n++ {
		raw, readErr := in.ReadBytes('\n')
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return left, readErr
		}
		if raw = bytes.TrimSpace(raw); len(raw) == 0 {
			if readErr != nil {
				return left, errors.Join(flush(), ErrCut)
			}
			continue
		}
		var l fluxLine
		if err := json.Unmarshal(raw, &l); err != nil {
			return left, errors.Join(flush(), fmt.Errorf("line %d is none of an export: %w", n, err))
		}
		switch l.Kind {
		case "export":
		case "participant":
			if l.Participant.User != "" {
				users[l.Participant.ID] = raw
			}
		case "room":
			if err := flush(); err != nil {
				return left, err
			}
			if l.Board != f.Board {
				left["room of another board"]++
				continue
			}
			room = &l
		case "member":
			if room != nil && room.Board == l.Board && room.Room == l.Room {
				room.members = append(room.members, l)
			}
		case "event":
			if l.Board != f.Board {
				continue
			}
			if room == nil || room.Room != l.Room {
				return left, errors.Join(flush(), fmt.Errorf("line %d: an event that does not follow its room", n))
			}
			if l.Event.TS.Before(last) {
				// The clock of their database went back once.
				if raw, err = withTime(raw, last); err != nil {
					return left, err
				}
			} else {
				last = l.Event.TS
			}
			lines = append(lines, raw)
		case "end":
			return left, flush()
		default:
			left[l.Kind]++
		}
	}
}

// send returns the room that it all went to, which is another for a conversation.
func (f *Flux) send(ctx context.Context, name string, room *fluxLine, lines [][]byte, users map[string][]byte) (string, Result, error) {
	name, later, err := f.closeOff(ctx, name, room, lines, users)
	if err != nil {
		return name, Result{}, fmt.Errorf("nothing of it is there, as it is for members: %w", err)
	}
	sum, err := f.sendEvents(ctx, name, room, lines, users)
	if err != nil {
		return name, sum, err
	}
	return name, sum, f.join(ctx, name, later, users)
}

// closeOff has a room for members be one before there is anything to read in it, with those
// in it who may read all of it. The others are to come when the events are there.
func (f *Flux) closeOff(ctx context.Context, name string, room *fluxLine, lines [][]byte, users map[string][]byte) (_ string, later []fluxLine, err error) {
	// A room that follows its board does not say so. Who has members is not for everybody.
	if (room.Access == nil || *room.Access != "members") && len(room.members) == 0 {
		return name, nil, nil
	}
	if room.Direct != nil && *room.Direct == len(room.members) {
		people := make([]string, len(room.members))
		for i, m := range room.members {
			people[i] = whoIs(m.Member, users)
		}
		var out struct {
			Room string `json:"room"`
		}
		body, err := json.Marshal(map[string]any{"people": people})
		if err != nil {
			return name, nil, err
		}
		var refused *refusal
		if err := f.Target.callBoard(ctx, "POST", "/direct", "application/json", body, &out); err == nil {
			return out.Room, nil, nil
		} else if !errors.As(err, &refused) || refused.status >= 500 {
			return name, nil, err
		}
		// The board has no conversations, or none of so many.
	}
	set := map[string]any{"access": "members", "title": room.Title}
	if room.History != "" {
		set["history"] = room.History
	}
	body, err := json.Marshal(set)
	if err != nil {
		return name, nil, err
	}
	if err := f.Target.call(ctx, "PATCH", name, "", "application/json", body, new(any)); err != nil {
		return name, nil, err
	}
	now := room.members
	if room.History == "since_join" && len(lines) > 0 {
		var first fluxLine
		if err := json.Unmarshal(lines[0], &first); err != nil {
			return name, nil, err
		}
		now = nil
		for _, m := range room.members {
			if m.JoinedAt.After(first.Event.TS) {
				later = append(later, m)
			} else {
				now = append(now, m)
			}
		}
	}
	return name, later, f.join(ctx, name, now, users)
}

func (f *Flux) join(ctx context.Context, name string, members []fluxLine, users map[string][]byte) error {
	roles := map[string][]string{}
	for _, m := range members {
		roles[m.Role] = append(roles[m.Role], whoIs(m.Member, users))
	}
	for role, who := range roles {
		for some := range slices.Chunk(who, batchLines) {
			body, err := json.Marshal(map[string]any{"add": some, "role": role})
			if err != nil {
				return err
			}
			if err := f.Target.call(ctx, "POST", name, "/members", "application/json", body, new(any)); err != nil {
				return fmt.Errorf("its members are not all there: %w", err)
			}
		}
	}
	return nil
}

// whoIs names a participant so that it is the same user in another tenant.
func whoIs(id string, users map[string][]byte) string {
	var l fluxLine
	if raw := users[id]; raw != nil && json.Unmarshal(raw, &l) == nil && l.Participant.User != "" {
		return "user:" + l.Participant.User
	}
	return id
}

func (f *Flux) sendEvents(ctx context.Context, name string, room *fluxLine, lines [][]byte, users map[string][]byte) (Result, error) {
	var sum Result
	for len(lines) > 0 {
		// The users of a batch have to be in it, at most 21 for an event.
		var (
			batch [][]byte
			named = map[string]bool{}
			size  int
			n     int
		)
		for n < len(lines) && len(batch) < batchLines-25 && (n == 0 || size+len(lines[n]) < batchBytes) {
			var l fluxLine
			if err := json.Unmarshal(lines[n], &l); err != nil {
				return sum, err
			}
			for _, id := range append(l.Event.Mentions, l.Event.Sender.ID) {
				if u := users[id]; u != nil && !named[id] {
					named[id] = true
					batch, size = append(batch, u), size+len(u)
				}
			}
			batch, size = append(batch, lines[n]), size+len(lines[n])
			n++
		}
		got, err := f.Target.Import(ctx, name, batch)
		if err != nil {
			return sum, err
		}
		sum.add(got)
		lines = lines[n:]
	}
	set := map[string]any{}
	for k, v := range map[string]*string{"write": room.Write, "react": room.React, "moderation": room.Moderation} {
		if v != nil {
			set[k] = *v
		}
	}
	if room.Closed {
		set["closed"] = true
	}
	if len(set) == 0 {
		return sum, nil
	}
	body, err := json.Marshal(set)
	if err != nil {
		return sum, err
	}
	if err := f.Target.call(ctx, "PATCH", name, "", "application/json", body, new(any)); err != nil {
		return sum, fmt.Errorf("its events are there, its settings are not: %w", err)
	}
	return sum, nil
}

func withTime(raw []byte, ts time.Time) ([]byte, error) {
	var line, event map[string]json.RawMessage
	if err := json.Unmarshal(raw, &line); err != nil {
		return nil, err
	}
	if err := json.Unmarshal(line["event"], &event); err != nil {
		return nil, err
	}
	var err error
	if event["ts"], err = json.Marshal(ts); err != nil {
		return nil, err
	}
	if line["event"], err = json.Marshal(event); err != nil {
		return nil, err
	}
	return json.Marshal(line)
}
