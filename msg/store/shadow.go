package store

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/lesomnus/flux/msg/session"
)

// CauseShadow is what is held for a shadow ban. Such a row waits for nobody: it is what
// its sender takes for being in the log. It is in no log, so no read finds it that does
// not ask for the shadows of that very participant.
const CauseShadow = "shadow"

// maxShadows is how many of one participant are kept for a room. Older ones go.
const maxShadows = 100

// Shadow keeps an event of a participant who is shadow banned, and answers it as if it
// were stored.
func (s *Store) Shadow(ctx context.Context, k RoomKey, from *session.Participant, d Draft) (*Event, bool, error) {
	mine, err := s.Shadows(ctx, k, from.ID)
	if err != nil {
		return nil, false, err
	}
	if d.Type == TypeVote || d.Type == TypePollClose {
		if e, dup, err := s.Sent(ctx, k, from, d.ID); err != nil || dup {
			return e, dup, err
		}
		if err := s.checkShadowPoll(ctx, k, from, d, mine); err != nil {
			return nil, false, err
		}
	}
	if d.Type == TypeReaction {
		if e, dup, err := s.Sent(ctx, k, from, d.ID); err != nil || dup {
			return e, dup, err
		}
		for _, e := range mine {
			if e.Type == d.Type && deref(e.Target) == *d.Target && deref(e.Key) == *d.Key {
				return nil, false, &Refusal{Code: "already", Message: "already reacted with the key", EventID: e.ID}
			}
		}
		if err := s.standing(ctx, k, from, d); !errors.Is(err, errAgain) {
			return nil, false, err
		}
	}
	h, dup, err := s.Hold(ctx, k, from, d, CauseShadow)
	if err != nil || dup {
		return h.Event, dup, err
	}
	if len(mine) == 0 {
		s.ForgetStanding(k.Tenant, from.ID) // it has some now
	}
	if len(mine) >= maxShadows {
		_, err = s.pool.Exec(ctx, `DELETE FROM held WHERE id IN (
			SELECT id FROM held WHERE room_id = `+roomID+` AND sender_id = $4 AND cause = 'shadow'
			ORDER BY id DESC OFFSET $5)`, k.Tenant, k.Board, k.Room, from.ID, maxShadows)
	}
	return h.Event, false, err
}

// checkShadowPoll refuses a vote, or the end of a poll, for what only its sender knows of
// the poll. [Store.prepareContent] sees to the rest, where the poll is in the log.
func (s *Store) checkShadowPoll(ctx context.Context, k RoomKey, from *session.Participant, d Draft, mine []*Event) error {
	for _, e := range mine {
		switch {
		case e.ID == *d.Target && e.Poll == nil:
			return refuse("invalid", "the target is not a poll")
		case e.ID == *d.Target && e.Poll.Closed || e.Type == TypePollClose && deref(e.Target) == *d.Target:
			if d.Type == TypePollClose {
				return refuse("already", "the poll is closed")
			}
			return refuse("forbidden", "the poll is closed")
		case e.ID == *d.Target && d.Type == TypeVote:
			o := d.Extra.Vote.Options
			if len(o) > 1 && !e.Poll.Multiple || slices.Max(o) >= len(e.Poll.Options) {
				return refuse("invalid", "the poll has no such option, or takes one only")
			}
		case d.Type == TypeVote && e.Type == TypeVote && deref(e.Target) == *d.Target:
			return &Refusal{Code: "already", Message: "already voted; take that back first", EventID: e.ID}
		}
	}
	if d.Type != TypeVote {
		return nil
	}
	if err := s.standingVote(ctx, k, from, *d.Target); !errors.Is(err, errAgain) {
		return err
	}
	return nil
}

// ofShadow reports whether an event relates to one that only its sender knows of.
func (s *Store) ofShadow(ctx context.Context, k RoomKey, from *session.Participant, d Draft) (bool, error) {
	about := d.Target
	if d.Type == TypeMessage {
		about = d.Thread
	}
	if about == nil {
		return false, nil
	}
	mine, err := s.Shadows(ctx, k, from.ID)
	return slices.ContainsFunc(mine, func(e *Event) bool {
		return e.ID == *about && (e.Type == TypeMessage && e.Thread == nil || d.Type != TypeMessage && !aboutAnother(e.Type))
	}), err
}

// Shadows are the events of a participant in a room that nobody else knows of, by seq.
func (s *Store) Shadows(ctx context.Context, k RoomKey, participant string) ([]*Event, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+heldColumns+fromHeld+`
		WHERE r.tenant = $1 AND r.board = $2 AND r.key = $3 AND h.sender_id = $4
			AND h.cause = 'shadow' AND h.rejected_at IS NULL
		ORDER BY h.id DESC LIMIT $5`, k.Tenant, k.Board, k.Room, participant, maxShadows)
	if err != nil {
		return nil, err
	}
	es, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*Event, error) {
		h, err := scanHeld(row)
		return h.Event, err
	})
	es = slices.DeleteFunc(es, func(e *Event) bool { return e.ExpiresAt != nil && !time.Now().Before(*e.ExpiresAt) })
	slices.Reverse(es)
	slices.SortStableFunc(es, func(a, b *Event) int { return cmp.Compare(a.Seq, b.Seq) })
	return es, err
}

// HideMine takes out of an event what the log does not say of the one who reads it.
func (e *Event) HideMine() {
	e.MyReactions, e.MyVote = nil, nil
	if e.Poll != nil && !e.Poll.Closed && e.Poll.Results != ResultsAlways {
		e.Poll.Votes = nil
	}
}

// Overlay adds shadows to a page of a list for the one who sent them: those that pick
// takes are put among the events, and what the others say of an event of the page is added
// to its summary. The page is in the order of seqs, or against it with desc. With atEnd the
// shadows come after the page, since its order is another.
func Overlay(page, shadows []*Event, desc, atEnd bool, pick func(*Event) bool) []*Event {
	var add []*Event
	for _, e := range shadows {
		if pick(e) {
			add = append(add, e)
		}
	}
	// A shadow took the seq that the next real event got as well, so it comes before that.
	order := func(a, b *Event) int {
		c := cmp.Compare(a.Seq, b.Seq)
		if c == 0 && a.Shadow != b.Shadow {
			c = 1
			if a.Shadow {
				c = -1
			}
		}
		if desc {
			return -c
		}
		return c
	}
	if atEnd {
		slices.SortStableFunc(add, order)
	}
	page = append(page, add...)
	if !atEnd {
		slices.SortStableFunc(page, order)
	}

	byID := make(map[string]*Event, len(page))
	for _, e := range page {
		byID[e.ID] = e
	}
	for _, e := range shadows {
		switch e.Type {
		case TypeMessage:
			if t := byID[deref(e.Thread)]; t != nil {
				t.ReplyCount++
			}
		case TypeReaction:
			t := byID[deref(e.Target)]
			if t == nil || t.Redacted {
				continue
			}
			n := map[string]int{}
			_ = json.Unmarshal(t.Reactions, &n)
			n[deref(e.Key)]++
			t.Reactions, _ = json.Marshal(n)
			t.Score++
			if t.MyReactions == nil {
				t.MyReactions = map[string]string{}
			}
			t.MyReactions[deref(e.Key)] = e.ID
		case TypeVote:
			t := byID[deref(e.Target)]
			if t == nil || t.Poll == nil {
				continue
			}
			t.Poll.Voters++
			for _, o := range e.Options {
				if o < len(t.Poll.votes) {
					t.Poll.votes[o]++
				}
			}
			t.voted(&MyVote{ID: e.ID, Options: e.Options})
		case TypePollClose:
			if t := byID[deref(e.Target)]; t != nil && t.Poll != nil {
				t.Poll.Closed = true
				t.ShowResults()
			}
		case TypeEdit:
			t := byID[deref(e.Target)]
			if t == nil || t.Redacted || t.EditedSeq != nil && *t.EditedSeq > e.Seq {
				continue
			}
			t.Body, t.Content, t.EditedSeq = e.Body, e.Content, &e.Seq
		}
	}
	return page
}
