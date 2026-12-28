package api

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/lesomnus/flux/msg/bus"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

// hub knows which sockets of this process are subscribed to which rooms. It has
// one bus subscription per room that has any.
type hub struct {
	looks    looks
	bus      bus.Bus
	store    *store.Store // whose memory of what staff change is dropped
	boards   directory.Directory
	log      *slog.Logger
	node     string // names this process among those on the bus
	interval time.Duration
	stop     chan struct{}
	gaps     *gaps
	people   *people
	metrics  hubMetrics
	alone    bool // there are no other processes on the bus

	controlMu sync.Mutex
	control   bus.Subscription
	toPeople  bus.Subscription

	mu     sync.Mutex
	closed bool
	rooms  map[string]*room // by subject
	conns  map[*conn]struct{}
	wg     sync.WaitGroup // of conns
}

type room struct {
	key     store.RoomKey
	subject string
	sub     bus.Subscription
	since   time.Time
	stale   time.Duration // after which the count of another process is not counted

	mu       sync.RWMutex
	presence bool // the count is told
	conns    map[*conn]*sock
	typing   int              // how many are told who is typing
	others   map[string]heard // presence of other processes
	counted  int              // the count last sent
	whoIsHere

	// telling is held while the other processes are told who is here, so that they hear it in
	// the order it happened. It comes before mu.
	telling  sync.Mutex
	told     map[string]seat
	toldOver bool
}

type heard struct {
	count int
	at    time.Time
}

// signal is the first line of a bus payload. The rest of an event or a typing
// signal is the frame that goes to the sockets as it is, so that it is encoded once
// however many there are. Processes ignore the kinds they do not know.
type signal struct {
	Kind string `json:"k"`
	// From is the participant whose sockets do not need to hear it.
	From  string `json:"from,omitempty"`
	Node  string `json:"node,omitempty"`
	Count int    `json:"count,omitempty"`

	// To are the participants whose sockets the frame is for, on the board below.
	To []string `json:"to,omitempty"`

	// Of the signals about what staff changed, and those to participants.
	Tenant      string `json:"tenant,omitempty"`
	Participant string `json:"participant,omitempty"`
	Board       string `json:"board,omitempty"`
	Room        string `json:"room,omitempty"`
	// Until is when a ban ends, if it does.
	Until *time.Time `json:"until,omitempty"`
}

const (
	signalEvent    = "event"
	signalTyping   = "typing"
	signalPresence = "presence"
)

// maxTypingSockets is how many sockets of a room may be told who is typing. When this
// process has more of them, it tells none: each signal would be that many frames, and
// nobody reads a line about so many people.
const maxTypingSockets = 200

func newHub(b bus.Bus, st *store.Store, dir directory.Directory, log *slog.Logger, interval time.Duration, m hubMetrics) *hub {
	h := &hub{
		bus: b, store: st, boards: dir, log: log, node: rand.Text(), interval: interval, stop: make(chan struct{}), gaps: newGaps(),
		rooms: map[string]*room{}, conns: map[*conn]struct{}{},
		people: newPeople(), metrics: m,
	}
	if k, ok := b.(interface{ Kind() string }); ok {
		h.alone = k.Kind() == "local"
	}
	h.listen()
	go h.countPresence()
	go h.keepOutsidersOut()
	return h
}

func subject(k store.RoomKey) string { return bus.Subject(k.Tenant, k.Board, k.Room) }

func (h *hub) publish(ctx context.Context, subject string, sig signal, frame []byte) error {
	head, err := json.Marshal(sig)
	if err != nil {
		return err
	}
	h.metrics.published.Inc(sig.Kind)
	err = h.bus.Publish(ctx, subject, bytes.Join([][]byte{head, frame}, []byte("\n")))
	if err != nil {
		h.metrics.failed.Inc()
	}
	return err
}

func (h *hub) publishEvent(ctx context.Context, k store.RoomKey, e *store.Event) error {
	frame, err := json.Marshal(eventFrame{Op: "event", Board: k.Board, Room: k.Room, Event: e})
	if err != nil {
		return err
	}
	return h.publish(ctx, subject(k), signal{Kind: signalEvent}, frame)
}

func (h *hub) publishTyping(ctx context.Context, k store.RoomKey, p *session.Participant, on bool) error {
	frame, err := json.Marshal(typingFrame{
		Op: "typing", Board: k.Board, Room: k.Room, On: on,
		Participant: store.Sender{ID: p.ID, Kind: p.Kind, Name: p.Name, User: p.User},
	})
	if err != nil {
		return err
	}
	return h.publish(ctx, subject(k), signal{Kind: signalTyping, From: p.ID}, frame)
}

// deliver is called by the bus.
func (h *hub) deliver(r *room, payload []byte) {
	if head, line, _ := bytes.Cut(payload, []byte("\n")); bytes.HasPrefix(head, []byte(`{"k":"`+signalHere+`"`)) {
		var sig signal
		if json.Unmarshal(head, &sig) == nil && sig.Node != h.node {
			h.hearHere(r, sig.Node, line)
		}
		return
	}
	r.deliver(h.node, payload)
}

func (r *room) deliver(node string, payload []byte) {
	head, frame, _ := bytes.Cut(payload, []byte("\n"))
	var sig signal
	if json.Unmarshal(head, &sig) != nil {
		return
	}
	switch sig.Kind {
	case signalEvent, signalTyping:
		r.mu.RLock()
		defer r.mu.RUnlock()
		typing := sig.Kind == signalTyping
		if typing && (r.typing == 0 || r.typing > maxTypingSockets) {
			return
		}
		for c, s := range r.conns {
			if typing && !s.typing {
				continue
			}
			if sig.From == "" || sig.From != c.participantID() {
				c.enqueue(frame)
			}
		}
	case signalOwn:
		r.mu.RLock()
		defer r.mu.RUnlock()
		for c := range r.conns {
			if slices.Contains(sig.To, c.participantID()) {
				c.enqueue(frame)
			}
		}
	case signalPresence:
		if sig.Node == node {
			return
		}
		r.mu.Lock()
		defer r.mu.Unlock()
		if sig.Count == 0 {
			delete(r.others, sig.Node)
		} else {
			r.others[sig.Node] = heard{sig.Count, time.Now()}
		}
	}
}

// count is called with the lock of the room.
func (r *room) count(stale time.Duration) int {
	n := len(r.conns)
	for node, o := range r.others {
		if time.Since(o.at) > stale {
			delete(r.others, node)
			continue
		}
		n += o.count
	}
	return n
}

func (r *room) presenceFrame(count int) []byte {
	b, _ := json.Marshal(presenceFrame{Op: "presence", Board: r.key.Board, Room: r.key.Room, Count: count})
	return b
}

func (h *hub) join(c *conn, k store.RoomKey, b *directory.Board, typing bool) (*room, error) {
	h.mu.Lock()
	defer h.mu.Unlock()

	r := h.rooms[subject(k)]
	if r == nil {
		r = &room{
			key: k, subject: subject(k), presence: b.Features.Presence, since: time.Now(), stale: 3 * h.interval,
			conns: map[*conn]*sock{}, others: map[string]heard{}, whoIsHere: whoIsHere{mode: b.Presence.List},
		}
		sub, err := h.bus.Subscribe(r.subject, func(p []byte) { h.deliver(r, p) })
		if err != nil {
			return nil, err
		}
		r.sub = sub
		h.rooms[r.subject] = r
	}
	r.mu.Lock()
	if r.conns[c] == nil {
		r.conns[c] = &sock{}
	}
	r.mu.Unlock()
	r.hear(c, typing)
	return r, nil
}

// hear changes whether a socket is told who is typing, unless it was put out of the room meanwhile.
func (r *room) hear(c *conn, typing bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	s := r.conns[c]
	if s == nil || s.typing == typing {
		return
	}
	s.typing = typing
	if typing {
		r.typing++
	} else {
		r.typing--
	}
}

// forget takes a socket out. It is called with the lock of the room.
func (r *room) forget(c *conn) {
	s := r.conns[c]
	if s == nil {
		return
	}
	if s.typing {
		r.typing--
	}
	delete(r.conns, c)
	s.person = nil
	r.settle(r.take(s), nil)
}

func (h *hub) leave(c *conn, r *room) {
	h.mu.Lock()
	r.mu.Lock()
	r.forget(c)
	empty, presence := len(r.conns) == 0, r.presence
	r.mu.Unlock()
	if empty && h.rooms[r.subject] == r {
		delete(h.rooms, r.subject)
		// Before anybody can begin the room anew, as this would undo what that one says.
		h.tellHere(r, false)
		if err := r.sub.Unsubscribe(); err != nil {
			h.log.Warn("unsubscribe", "error", err)
		}
	} else {
		empty = false
	}
	h.mu.Unlock()

	if !empty {
		h.tellHere(r, false)
	} else if presence {
		h.publishPresence(r, 0)
	}
}

func (h *hub) publishPresence(r *room, count int) error {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	err := h.publish(ctx, r.subject, signal{Kind: signalPresence, Node: h.node, Count: count}, nil)
	if err != nil {
		h.log.Warn("presence not published", "error", err)
	}
	return err
}

// showPresence tells one socket the count as this process knows it now.
func (h *hub) showPresence(c *conn, r *room) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.presence {
		c.enqueue(r.presenceFrame(r.count(r.stale)))
	}
}

// countPresence exchanges the counts with the other processes, and tells the
// sockets of a room when its count is not what they were told last.
func (h *hub) countPresence() {
	t := time.NewTicker(h.interval)
	defer t.Stop()
	for round := 1; ; round++ {
		select {
		case <-h.stop:
			return
		case <-t.C:
		}
		h.listen()
		h.mu.Lock()
		rooms := slices.Collect(maps.Values(h.rooms))
		h.mu.Unlock()

		down := false
		for _, r := range rooms {
			r.mu.Lock()
			if !r.presence {
				r.mu.Unlock()
				continue
			}
			local, n, list := len(r.conns), r.count(r.stale), r.mode.Given()
			if n != r.counted {
				r.counted = n
				frame := r.presenceFrame(n)
				for c := range r.conns {
					c.enqueue(frame)
				}
			}
			r.mu.Unlock()
			if local > 0 && !down {
				down = h.publishPresence(r, local) != nil // one failure a round is enough to log
			}
			if list && !h.alone {
				r.dropStale(hereStale * h.interval)
				if round%wholeEvery == 0 && !down {
					h.tellHere(r, true)
				}
			}
		}
	}
}

// add registers a connection, unless the server is going down.
func (h *hub) add(c *conn) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return false
	}
	h.conns[c] = struct{}{}
	h.wg.Add(1)
	return true
}

func (h *hub) remove(c *conn) {
	h.people.move(c, participantKey{})
	h.mu.Lock()
	delete(h.conns, c)
	h.mu.Unlock()
	h.wg.Done()
}

// byesPerSecond is how fast sockets are closed at the end. Their clients come back within
// half a second, all to the servers that are left.
const byesPerSecond = 2000

func (h *hub) shutdown(ctx context.Context) error {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return errors.New("api: shut down twice")
	}
	h.closed = true
	close(h.stop)
	defer h.unlisten()
	conns := slices.Collect(maps.Keys(h.conns)) // and there will be no others
	h.mu.Unlock()
	for i, c := range conns {
		if i > 0 && i%(byesPerSecond/20) == 0 {
			select {
			case <-time.After(time.Second / 20):
			case <-ctx.Done(): // the rest at once
			}
		}
		c.bye("shutdown")
	}

	done := make(chan struct{})
	go func() { h.wg.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
