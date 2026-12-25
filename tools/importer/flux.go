package importer

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
			got, err = f.send(ctx, name, room, lines, users)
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

func (f *Flux) send(ctx context.Context, name string, room *fluxLine, lines [][]byte, users map[string][]byte) (Result, error) {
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
