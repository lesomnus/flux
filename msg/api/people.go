package api

import (
	"bytes"
	"context"
	"encoding/json"
	"slices"
	"sync"

	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

// peopleSubject carries what is for the sockets of a participant, whatever rooms
// they are subscribed to. Every process hears all of it and looks for theirs: a
// subject for each participant would cost a goroutine for each.
const peopleSubject = "flux.people"

// signalPeople has a frame for the sockets of those it is to.
const signalPeople = "people"

type (
	readFrame struct {
		Op      string `json:"op"`
		Board   string `json:"board"`
		Room    string `json:"room"`
		ReadSeq int64  `json:"read_seq"`
	}
	mentionFrame struct {
		Op    string       `json:"op"`
		Board string       `json:"board"`
		Room  string       `json:"room"`
		Event *store.Event `json:"event"`
	}
)

// people finds the sockets of a participant on a board.
type people struct {
	mu    sync.RWMutex
	conns map[participantKey][]*conn
}

func newPeople() *people { return &people{conns: map[participantKey][]*conn{}} }

func personOf(s *session.Session) participantKey {
	if s == nil || s.Participant == nil {
		return participantKey{}
	}
	return participantKey{s.Tenant, s.Board, s.Participant.ID}
}

// move files a socket under who it is now; the zero key is nobody. It is called by
// the reader of the socket alone.
func (p *people) move(c *conn, to participantKey) {
	if c.person == to {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if c.person != (participantKey{}) {
		// A copy, since a delivery may be going over the old one.
		left := slices.DeleteFunc(slices.Clone(p.conns[c.person]), func(o *conn) bool { return o == c })
		if len(left) == 0 {
			delete(p.conns, c.person)
		} else {
			p.conns[c.person] = left
		}
	}
	if to != (participantKey{}) {
		p.conns[to] = append(slices.Clip(p.conns[to]), c)
	}
	c.person = to
}

func (p *people) of(k participantKey) []*conn {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.conns[k]
}

// deliver is called by the bus.
func (p *people) deliver(payload []byte) {
	head, frame, _ := bytes.Cut(payload, []byte("\n"))
	var sig signal
	if json.Unmarshal(head, &sig) != nil || sig.Kind != signalPeople {
		return
	}
	for _, id := range sig.To {
		for _, c := range p.of(participantKey{sig.Tenant, sig.Board, id}) {
			c.enqueue(frame)
		}
	}
}

// tellPeople may fail like any delivery: what the frame says can be read over HTTP.
func (h *hub) tellPeople(ctx context.Context, k store.RoomKey, to []string, frame any) {
	sig := signal{Kind: signalPeople, Tenant: k.Tenant, Board: k.Board, To: to}
	if err := h.publish(ctx, peopleSubject, sig, encode(frame)); err != nil {
		h.log.Warn("participants not told", "error", err)
	}
}

// maxMentions is how many a message names, as sent.
const maxMentions = 20

// mentions are the participants that a message names, without its sender. Whether
// there are any such is not looked up.
func (e *clientEvent) mentions(q *request) ([]string, error) {
	if e.Type != store.TypeMessage {
		return nil, nil
	}
	if len(e.Mentions)+len(e.MentionUsers) > maxMentions {
		return nil, refuse("too_large", "a message mentions 20 at most")
	}
	var ids []string
	add := func(id string) {
		if id != q.participant().ID && !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	for _, id := range e.Mentions {
		if !participantPattern.MatchString(id) {
			return nil, refuse("invalid", "mentions has something that is no participant id")
		}
		add(id)
	}
	for _, user := range e.MentionUsers {
		if user == "" {
			return nil, refuse("invalid", "mention_users has an empty id")
		}
		add(session.ParticipantID(q.key.Tenant, session.KindUser, user))
	}
	return ids, nil
}
