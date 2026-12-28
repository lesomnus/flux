package api

import (
	"cmp"
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"slices"
	"time"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/ratelimit"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

// Who is in a room: the list next to the count, of boards that give one. Each process has
// those of its own sockets and what the others said of theirs, and nothing is stored.

const (
	// maxListed is how many a room may list. With more there is no list of it, since
	// everybody who comes or goes would be a frame for everybody else.
	maxListed = 200
	// listAgain is how few there have to be for a list to be given again. It is less, or
	// one who comes and goes at the limit would have the whole of it sent each time.
	listAgain = maxListed * 9 / 10

	// Processes say all that they have at every third exchange of the counts, and are done
	// without when they said nothing for nine.
	wholeEvery = 3
	hereStale  = 9
)

// subRate is of the subscriptions of one socket on a board with a list, since each may be
// a frame for everybody in the room.
var subRate = ratelimit.MustParse("120/m:100")

// signalHere has a hereLine, for the other processes with sockets in the room.
const signalHere = "here"

// seat is a participant in the list of a room.
type seat struct {
	store.Sender
	// Shadow is of somebody whom nobody else is to notice.
	Shadow bool `json:"shadow,omitempty"`
}

// sock is what a socket is in a room.
type sock struct {
	typing bool // whether it is told who is typing
	hears  bool // whether it is told who is here; not before its sub is answered
	hides  bool // whether it asks to be left out
	person *seat
	listed string // the participant whom it has in the list, if any
}

// held is somebody in the list for as long as they have sockets that are.
type held struct {
	seat
	socks int
}

// heardOf is what another process said of its sockets.
type heardOf struct {
	at    time.Time
	over  bool
	seats map[string]seat
}

// whoIsHere is the list of a room. All but what is told is under the lock of the room.
type whoIsHere struct {
	mode  directory.PresenceList
	mine  map[string]*held    // by participant
	from  map[string]*heardOf // by process
	shown map[string]seat     // both, as those in the room know it
	over  bool                // there are too many
	asked bool                // the other processes, for theirs
}

type hereLine struct {
	// Ask has the others say all that they have.
	Ask bool `json:"ask,omitempty"`
	// All is of an In that has everybody of the process, and not only who came.
	All  bool     `json:"all,omitempty"`
	In   []seat   `json:"in,omitempty"`
	Out  []string `json:"out,omitempty"`
	Over bool     `json:"over,omitempty"` // too many to say
}

func isOver(n int, before bool) bool { return n > maxListed || before && n > listAgain }

// take has a socket in the list or not, by what it is now, and returns whom that may matter
// to. It is called with the lock of the room, as are those below.
func (r *room) take(s *sock) (ids []string) {
	id := ""
	if s.person != nil && s.person.Kind == session.KindUser && (r.mode == directory.PresenceListRequired || r.mode.Given() && !s.hides) {
		id = s.person.ID
	}
	was := s.listed
	s.listed = id
	if id != "" {
		h := r.mine[id]
		if h == nil {
			h = &held{}
			if r.mine == nil {
				r.mine = map[string]*held{}
			}
			r.mine[id] = h
		}
		if id != was {
			h.socks++
		}
		h.seat = *s.person
		ids = append(ids, id)
	}
	if was != "" && was != id {
		if h := r.mine[was]; h.socks > 1 {
			h.socks--
		} else {
			delete(r.mine, was)
		}
		ids = append(ids, was)
	}
	return ids
}

// find is who a participant is, at this process or else at the first that has them.
func (r *room) find(id string) (seat, bool) {
	if h := r.mine[id]; h != nil {
		return h.seat, true
	}
	var (
		found seat
		at    string
	)
	for node, o := range r.from {
		if v, ok := o.seats[id]; ok && (at == "" || node < at) {
			found, at = v, node
		}
	}
	return found, at != ""
}

func (r *room) tooMany() bool {
	for _, o := range r.from {
		if o.over {
			return true
		}
	}
	return isOver(len(r.shown), r.over)
}

// settle tells the sockets of the room what changed about these participants. But is one that
// is about to hear all of it.
func (r *room) settle(ids []string, but *conn) {
	if !r.mode.Given() {
		return
	}
	var (
		joined  []store.Sender
		left    []string
		shadows []func(*conn, *sock) []byte
	)
	if r.shown == nil {
		r.shown = map[string]seat{}
	}
	for _, id := range ids {
		now, in := r.find(id)
		was, had := r.shown[id]
		if in == had && now == was {
			continue
		}
		if in {
			r.shown[id] = now
		} else {
			delete(r.shown, id)
		}
		seen, saw := in && !now.Shadow, had && !was.Shadow
		if seen && saw || seen && !had {
			joined = append(joined, now.Sender)
			continue
		} else if saw && !in {
			left = append(left, id)
			continue
		}
		// They themselves and the others are told different things.
		shadows = append(shadows, func(_ *conn, s *sock) []byte {
			own := s.person != nil && s.person.ID == id
			f := r.frame()
			switch {
			case own && in && had && now.Sender == was.Sender:
				return nil // it is not for them to notice
			case seen || own && in:
				f.Joined = []store.Sender{now.Sender}
			case saw || own:
				f.Left = []string{id}
			default:
				return nil
			}
			return encode(f)
		})
	}
	if over := r.tooMany(); over != r.over {
		r.over = over
		r.showAll(but)
		return
	} else if over {
		return
	}
	if len(joined)+len(left) > 0 {
		f := r.frame()
		f.Joined, f.Left = joined, left
		frame := encode(f)
		r.toHearers(but, func(*conn, *sock) []byte { return frame })
	}
	for _, of := range shadows {
		r.toHearers(but, of)
	}
}

func (r *room) toHearers(but *conn, frame func(*conn, *sock) []byte) {
	for c, s := range r.conns {
		if s.hears && c != but {
			if f := frame(c, s); f != nil {
				c.enqueue(f)
			}
		}
	}
}

func (r *room) frame() presenceFrame {
	return presenceFrame{Op: "presence", Board: r.key.Board, Room: r.key.Room, Count: r.count(r.stale)}
}

// showAll gives the whole list anew, or says that there is none.
func (r *room) showAll(but *conn) {
	f := r.frame()
	f.Present, f.Truncated = r.list(""), r.over
	frame := encode(f)
	r.toHearers(but, func(_ *conn, s *sock) []byte {
		if s.person != nil && r.shown[s.person.ID].Shadow {
			own := f
			own.Present = r.list(s.person.ID)
			return encode(own)
		}
		return frame
	})
}

// list is what a participant is to see, or nobody by the empty id.
func (r *room) list(viewer string) []store.Sender {
	out := []store.Sender{}
	if r.over || !r.mode.Given() {
		return out
	}
	for id, v := range r.shown {
		if !v.Shadow || id == viewer {
			out = append(out, v.Sender)
		}
	}
	slices.SortFunc(out, func(a, b store.Sender) int { return cmp.Compare(a.ID, b.ID) })
	return out
}

// follow has the room go by its board as it is now.
func (h *hub) follow(r *room, b *directory.Board) {
	r.mu.Lock()
	r.presence = b.Features.Presence
	if r.mode == b.Presence.List || !r.mode.Given() && !b.Presence.List.Given() {
		r.mu.Unlock()
		return
	}
	r.mode = b.Presence.List
	for _, s := range r.conns {
		r.take(s)
	}
	r.shown = map[string]seat{}
	for id, m := range r.mine {
		r.shown[id] = m.seat
	}
	for _, o := range r.from {
		for id := range o.seats {
			r.shown[id], _ = r.find(id)
		}
	}
	r.over = r.tooMany()
	r.showAll(nil)
	r.mu.Unlock()
	h.tellHere(r, true)
	h.askHere(r)
}

// seat puts a socket in the list, if it is to be, and answers its sub with the list. Both
// are one step, so that what it hears next is what comes after.
func (h *hub) seat(c *conn, r *room, who *seat, want presenceWish, answer subFrame) {
	r.mu.Lock()
	if s := r.conns[c]; s != nil { // or it was put out just now
		s.person, s.hides, s.hears = who, !want.shows(), want.receives()
		r.settle(r.take(s), c)
		if s.hears && r.mode.Given() {
			viewer := ""
			if who != nil {
				viewer = who.ID
			}
			answer.Present, answer.PresentTruncated = r.list(viewer), r.over
		}
	}
	c.enqueue(encode(answer))
	r.mu.Unlock()
	h.tellHere(r, false)
	h.askHere(r)
}

// reseat is for a socket whose participant changed.
func (h *hub) reseat(c *conn, r *room, who *seat) {
	r.mu.Lock()
	if s := r.conns[c]; s != nil {
		s.person = who
		r.settle(r.take(s), nil)
	}
	r.mu.Unlock()
	h.tellHere(r, false)
}

// seatOf is nil for who has no participant.
func (s *Server) seatOf(ctx context.Context, b *directory.Board, sess *session.Session) (*seat, error) {
	p := asSelf(b, sess.Participant)
	if p == nil {
		return nil, nil
	}
	st, err := s.Store.Standing(ctx, sess.Tenant, p.ID)
	if err != nil {
		return nil, err
	}
	return &seat{store.Sender{ID: p.ID, Kind: p.Kind, Name: p.Name, User: p.User}, st.Shadowed(b.ID)}, nil
}

// reshadow looks again at whether others are to see a participant.
func (h *hub) reshadow(tenant, participant string) {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	st, err := h.store.Standing(ctx, tenant, participant)
	if err != nil {
		h.log.Warn("who is here not checked", "error", err)
		return
	}
	h.mu.Lock()
	rooms := slices.Collect(maps.Values(h.rooms))
	h.mu.Unlock()
	for _, r := range rooms {
		if r.key.Tenant != tenant {
			continue
		}
		shadow := st.Shadowed(r.key.Board)
		var ids []string
		r.mu.Lock()
		for _, s := range r.conns {
			if s.person != nil && s.person.ID == participant && s.person.Shadow != shadow {
				s.person = &seat{s.person.Sender, shadow}
				ids = append(ids, r.take(s)...)
			}
		}
		r.settle(ids, nil)
		r.mu.Unlock()
		if ids != nil {
			h.tellHere(r, false)
		}
	}
}

// tellHere says to the other processes what changed here since they were last told, or all
// that there is.
func (h *hub) tellHere(r *room, whole bool) {
	if h.alone {
		return
	}
	r.telling.Lock()
	defer r.telling.Unlock()

	r.mu.RLock()
	line := hereLine{Over: isOver(len(r.mine), r.toldOver)}
	var now map[string]seat
	if !line.Over {
		now = make(map[string]seat, len(r.mine))
		for id, m := range r.mine {
			now[id] = m.seat
		}
	}
	given, empty := r.mode.Given(), len(r.conns) == 0
	r.mu.RUnlock()

	switch {
	case whole && empty:
		// It ended, and another may have begun in its place. The end was told.
		return
	case !given && len(r.told) == 0 && !r.toldOver:
		return
	case line.Over:
		if r.toldOver && !whole {
			return
		}
		line.All = true
	case whole || r.toldOver:
		line.All, line.In = true, slices.Collect(maps.Values(now))
	default:
		for id, v := range now {
			if was, ok := r.told[id]; !ok || was != v {
				line.In = append(line.In, v)
			}
		}
		for id := range r.told {
			if _, ok := now[id]; !ok {
				line.Out = append(line.Out, id)
			}
		}
		if len(line.In)+len(line.Out) == 0 {
			return
		}
	}
	r.told, r.toldOver = now, line.Over
	h.publishHere(r, line)
}

func (h *hub) publishHere(r *room, line hereLine) {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	// What is lost is made up for when all is said again.
	if err := h.publish(ctx, r.subject, signal{Kind: signalHere, Node: h.node}, encode(line)); err != nil {
		h.log.Debug("who is here not published", "error", err)
	}
}

// askHere asks the others once, when this process begins to have the room.
func (h *hub) askHere(r *room) {
	r.mu.Lock()
	ask := !h.alone && r.mode.Given() && !r.asked
	r.asked = r.asked || ask
	r.mu.Unlock()
	if ask {
		h.publishHere(r, hereLine{Ask: true})
	}
}

// hearHere is called by the bus.
func (h *hub) hearHere(r *room, node string, raw []byte) {
	var line hereLine
	if json.Unmarshal(raw, &line) != nil {
		return
	}
	if line.Ask {
		go h.tellHere(r, true) // the bus must not be called by what it calls
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	o := r.from[node]
	if o == nil {
		o = &heardOf{seats: map[string]seat{}}
		if r.from == nil {
			r.from = map[string]*heardOf{}
		}
		r.from[node] = o
	}
	o.at = time.Now()
	ids := line.Out
	for _, id := range line.Out {
		delete(o.seats, id)
	}
	if line.All {
		ids = slices.Collect(maps.Keys(o.seats))
		o.seats, o.over = map[string]seat{}, line.Over
	}
	for _, v := range line.In {
		o.seats[v.ID] = v
		ids = append(ids, v.ID)
	}
	if len(o.seats) == 0 && !o.over {
		delete(r.from, node)
	}
	r.settle(ids, nil)
}

// dropStale forgets those of processes that say nothing any more.
func (r *room) dropStale(after time.Duration) {
	var ids []string
	r.mu.Lock()
	defer r.mu.Unlock()
	for node, o := range r.from {
		if time.Since(o.at) > after {
			ids = slices.AppendSeq(ids, maps.Keys(o.seats))
			delete(r.from, node)
		}
	}
	r.settle(ids, nil)
}

// occupant is somebody with a socket in a room, as staff are told.
type occupant struct {
	seat
	Hidden bool `json:"hidden,omitempty"`
}

// roll is who has sockets in a room.
type roll struct {
	// Count is of sockets, and Listed of those among People who are in the list.
	Count  int        `json:"count"`
	Listed int        `json:"listed"`
	People []occupant `json:"people"` // maxListed at most, first those of the list
	More   bool       `json:"more,omitempty"`
}

func (o *occupant) rank() int {
	switch {
	case o.Kind != session.KindUser:
		return 2
	case o.Hidden:
		return 1
	}
	return 0
}

func (r *roll) add(p occupant) {
	i := slices.IndexFunc(r.People, func(o occupant) bool { return o.ID == p.ID })
	if i < 0 {
		r.People = append(r.People, p)
	} else {
		p.Hidden = p.Hidden && r.People[i].Hidden
		r.People[i] = p
	}
}

func (r *roll) sort() {
	slices.SortFunc(r.People, func(a, b occupant) int {
		return cmp.Or(cmp.Compare(a.rank(), b.rank()), cmp.Compare(a.ID, b.ID))
	})
}

// roll is of the sockets of this process, whatever the board says.
func (h *hub) roll(k store.RoomKey) roll {
	var out roll
	h.mu.Lock()
	r := h.rooms[subject(k)]
	h.mu.Unlock()
	if r == nil {
		return out
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	out.Count = len(r.conns)
	in := map[string]occupant{}
	for _, s := range r.conns {
		if s.person == nil {
			continue
		}
		o := occupant{*s.person, s.hides && r.mode == directory.PresenceListOptional}
		if was, ok := in[o.ID]; ok {
			o.Hidden = o.Hidden && was.Hidden
		}
		in[o.ID] = o
	}
	out.People = slices.Collect(maps.Values(in))
	out.sort()
	for i := range out.People {
		if out.People[i].rank() == 0 {
			out.Listed++
		}
	}
	if len(out.People) > maxListed {
		out.People, out.More = out.People[:maxListed], true
	}
	return out
}

// callRoll is roll of all processes that answer in time.
func (p *present) callRoll(ctx context.Context, k store.RoomKey) roll {
	out := p.hub.roll(k)
	for _, l := range p.question(ctx, presentLine{Room: &[3]string{k.Tenant, k.Board, k.Room}}) {
		if l.Roll == nil {
			continue
		}
		for _, o := range l.Roll.People {
			out.add(o)
		}
		out.Count += l.Roll.Count
		out.Listed = max(out.Listed, l.Roll.Listed)
		out.More = out.More || l.Roll.More
	}
	out.sort()
	return out
}

// known is the list and the count of a room that this process has had for some time.
func (h *hub) known(k store.RoomKey, viewer string) (count int, in []store.Sender, over, ok bool) {
	h.mu.Lock()
	r := h.rooms[subject(k)]
	h.mu.Unlock()
	if r == nil {
		return 0, nil, false, false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	// Before it heard what the others have it knows its own alone.
	if !h.alone && time.Since(r.since) < h.interval {
		return 0, nil, false, false
	}
	return r.count(r.stale), r.list(viewer), r.over, true
}

type presenceAnswer struct {
	Count        *int           `json:"count"`
	Participants []store.Sender `json:"participants"`
	Truncated    bool           `json:"truncated"`
}

func (s *Server) getPresence(_ http.ResponseWriter, r *http.Request, q *request) (any, error) {
	var out presenceAnswer
	if !q.board.Features.Presence {
		return out, nil
	}
	viewer := ""
	if p := q.participant(); p != nil {
		viewer = p.ID
	}
	count, in, over, ok := s.hub.known(q.key, viewer)
	if !ok {
		all := s.present.callRoll(r.Context(), q.key)
		count, in = all.Count, []store.Sender{}
		listed := 0
		for _, o := range all.People {
			if o.rank() == 0 {
				listed++
				if !o.Shadow || o.ID == viewer {
					in = append(in, o.Sender)
				}
			}
		}
		if over = max(listed, all.Listed) > maxListed; over {
			in = []store.Sender{}
		}
	}
	out.Count = &count
	if q.board.Presence.List.Given() {
		out.Participants, out.Truncated = in, over
	}
	return out, nil
}

// adminPresence is who is in a room, whatever they or the board say of it.
func (s *Server) adminPresence(ctx context.Context, c *staffCall) (any, error) {
	k, err := c.room()
	if err != nil {
		return nil, err
	}
	type person struct {
		store.Sender
		Hidden   bool `json:"hidden"`
		Shadowed bool `json:"shadowed"`
	}
	all := s.present.callRoll(ctx, k)
	people := make([]person, len(all.People))
	for i, o := range all.People {
		people[i] = person{o.Sender, o.Hidden, o.Shadow}
	}
	return map[string]any{"count": all.Count, "participants": people, "truncated": all.More}, nil
}
