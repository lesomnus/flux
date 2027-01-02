package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/ratelimit"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

const (
	maxSubs = 50
	// maxWaiting is how many frames may wait for a client before it is too slow.
	maxWaiting = 256
	// maxRef is of a ref, which comes back with every answer.
	maxRef = 256

	helloTimeout = 10 * time.Second
	writeTimeout = 10 * time.Second
	byeTimeout   = 5 * time.Second
	pingInterval = 30 * time.Second
	pongTimeout  = 10 * time.Second
)

type clientFrame struct {
	Op    string          `json:"op"`
	Ref   json.RawMessage `json:"ref"`
	Token string          `json:"token"`
	Board string          `json:"board"`
	Room  string          `json:"room"`
	Event *clientEvent    `json:"event"`
	On    bool            `json:"on"`
	Seq   int64           `json:"seq"`
	// Typing is of a sub: whether to be told who is typing. Without it, yes.
	Typing *bool `json:"typing"`
	// Presence is of a sub as well.
	Presence presenceWish `json:"presence"`
}

// presenceWish is what a client says of the list of who is in the room. Without a word it
// is in it, and is told of it.
type presenceWish struct {
	Show    *bool `json:"show"`
	Receive *bool `json:"receive"`
}

func (w presenceWish) shows() bool    { return w.Show == nil || *w.Show }
func (w presenceWish) receives() bool { return w.Receive == nil || *w.Receive }

type (
	readyFrame struct {
		Op          string               `json:"op"`
		Participant *session.Participant `json:"participant"`
		ExpiresAt   time.Time            `json:"expires_at"`
		ExpiresIn   int64                `json:"expires_in"`
	}
	subFrame struct {
		Op         string          `json:"op"`
		Ref        json.RawMessage `json:"ref,omitempty"`
		Board      string          `json:"board"`
		Room       string          `json:"room"`
		HeadSeq    int64           `json:"head_seq"`
		FloorSeq   int64           `json:"floor_seq"`
		Generation *string         `json:"generation"`
		// Present is nil where there is no list, or none was asked for.
		Present          []store.Sender `json:"present,omitzero"`
		PresentTruncated bool           `json:"present_truncated,omitempty"`
	}
	ackFrame struct {
		Op        string          `json:"op"`
		Ref       json.RawMessage `json:"ref,omitempty"`
		Event     *store.Event    `json:"event"`
		Duplicate bool            `json:"duplicate"`
	}
	eventFrame struct {
		Op    string       `json:"op"`
		Board string       `json:"board"`
		Room  string       `json:"room"`
		Event *store.Event `json:"event"`
	}
	typingFrame struct {
		Op          string       `json:"op"`
		Board       string       `json:"board"`
		Room        string       `json:"room"`
		Participant store.Sender `json:"participant"`
		On          bool         `json:"on"`
	}
	presenceFrame struct {
		Op    string `json:"op"`
		Board string `json:"board"`
		Room  string `json:"room"`
		Count int    `json:"count"`
		// Joined and Left are changes of the list, and Present is all of it.
		Joined    []store.Sender `json:"joined,omitempty"`
		Left      []string       `json:"left,omitempty"`
		Present   []store.Sender `json:"present,omitzero"`
		Truncated bool           `json:"truncated,omitempty"`
	}
	errFrame struct {
		Op  string          `json:"op"`
		Ref json.RawMessage `json:"ref,omitempty"`
		*apiError
	}
	byeFrame struct {
		Op   string `json:"op"`
		Code string `json:"code"`
		*banScope
	}
	// banScope is of the ban that a socket is closed for.
	banScope struct {
		Room  *string    `json:"room"` // null is the whole board
		Until *time.Time `json:"until"`
	}
)

// conn is one socket. Its reader handles frames one after another, so the sends of
// a socket keep their order; its writer is the only one that writes messages.
type conn struct {
	srv    *Server
	ws     *websocket.Conn
	wire   *wire
	origin string
	out    queue

	sess  atomic.Pointer[session.Session]
	timer *time.Timer      // of the hello, then of the session
	rooms map[string]*room // by subject; the reader's own
	typed ratelimit.Bucket // the reader's own
	subs  ratelimit.Bucket // the same
	// person is who the socket is filed under in the hub; the reader's own.
	person participantKey

	taking  sync.Mutex   // the reader's while it does what a frame asks for
	turns   atomic.Int64 // counts the beginnings and the ends of that, so it is odd meanwhile
	once    sync.Once
	code    string // of the bye; empty closes without one
	scope   *banScope
	leaving chan struct{}
}

func (s *Server) serveWS(w http.ResponseWriter, r *http.Request) {
	if err := s.limitAddress(s.limits.sockets, s.Limits.Sockets, r); err != nil {
		s.fail(w, r, err)
		return
	}
	under := &wired{ResponseWriter: w}
	ws, err := websocket.Accept(under, r, &websocket.AcceptOptions{
		// The board says which origins are good, and it is not known before the hello.
		InsecureSkipVerify: true,
	})
	if err != nil {
		return // Accept has answered.
	}
	defer ws.CloseNow()
	ws.SetReadLimit(maxEventRequest)

	c := &conn{
		srv: s, ws: ws, wire: under.wire, origin: r.Header.Get("Origin"),
		out: queue{more: make(chan struct{}, 1)}, rooms: map[string]*room{}, leaving: make(chan struct{}),
	}
	if !s.hub.add(c) {
		ws.Close(websocket.StatusGoingAway, "shutdown")
		return
	}
	defer s.hub.remove(c)
	c.run(r.Context())
}

func (c *conn) run(ctx context.Context) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	c.timer = time.AfterFunc(helloTimeout, c.expire)
	defer c.timer.Stop()

	written := make(chan struct{})
	go func() {
		defer close(written)
		defer cancel()
		c.writeAll(ctx)
	}()
	stopPing := c.keepAlive(ctx)
	defer stopPing()

	for {
		typ, raw, err := c.ws.Read(ctx)
		if err != nil || !c.take(ctx, typ, raw) {
			break
		}
		if c.sess.Load() == nil && typ == websocket.MessageText {
			c.bye("") // the first frame was not a good hello
			break
		}
	}
	c.bye("")
	// It is gone at once, and does not wait for the other end to say goodbye as well.
	for _, r := range c.rooms {
		c.srv.hub.leave(c, r)
	}
	<-written
}

// take does what a frame asks for, unless a goodbye is on its way.
func (c *conn) take(ctx context.Context, typ websocket.MessageType, raw []byte) bool {
	c.turns.Add(1)
	defer c.turns.Add(1)
	c.taking.Lock()
	defer c.taking.Unlock()
	if c.left() {
		return false
	}
	var f clientFrame
	if typ != websocket.MessageText {
		c.fail(nil, refuse("invalid", "frames are text"))
	} else if err := unmarshal(raw, &f); err != nil {
		c.fail(nil, err)
	} else {
		c.handle(ctx, &f)
	}
	return true
}

// keepAlive notices a peer that went away without a word. A pong is only seen while the
// reader reads, so one that is missing says nothing when a frame was being handled
// meanwhile, which takes long when the database is slow: then it asks again at once. A
// timer takes no goroutine while it waits.
func (c *conn) keepAlive(ctx context.Context) (stop func()) {
	var (
		mu   sync.Mutex
		t    *time.Timer
		done bool
	)
	mu.Lock()
	defer mu.Unlock()
	t = time.AfterFunc(c.srv.pingInterval, func() {
		pctx, cancel := context.WithTimeout(ctx, c.srv.pongTimeout)
		defer cancel()
		turns, next := c.turns.Load(), c.srv.pingInterval
		if err := c.ws.Ping(pctx); err != nil {
			read := turns%2 == 0 && turns == c.turns.Load() // all the while
			if read || !errors.Is(err, context.DeadlineExceeded) {
				c.ws.CloseNow()
				return
			}
			next = 0
		}
		mu.Lock()
		defer mu.Unlock()
		if !done {
			t.Reset(next)
		}
	})
	return func() {
		mu.Lock()
		defer mu.Unlock()
		done = true
		t.Stop()
	}
}

func (c *conn) writeAll(ctx context.Context) {
	var frames [][]byte // taken and not written yet
	for !c.left() {
		if len(frames) == 0 {
			select {
			case <-c.out.more:
				frames = c.out.take()
			case <-c.leaving:
			}
			continue
		}
		n, size := 1, len(frames[0])
		for n < len(frames) && size+len(frames[n]) <= maxFlush {
			size += len(frames[n])
			n++
		}
		if c.write(frames[:n]) != nil {
			return
		}
		c.out.written(n)
		frames = frames[n:]
	}

	if c.code == "shutdown" {
		// Who sent something that is being stored hears of it before the goodbye. It ends
		// by itself, as all that a frame asks for has a time limit.
		c.taking.Lock()
		c.taking.Unlock() //nolint:staticcheck // only to wait
	}
	ctx, cancel := context.WithTimeout(ctx, byeTimeout)
	defer cancel()
	if c.code != "slow" {
		for _, frame := range append(frames, c.out.take()...) {
			if c.ws.Write(ctx, websocket.MessageText, frame) != nil {
				return
			}
		}
	}
	if c.code != "" {
		_ = c.ws.Write(ctx, websocket.MessageText, encode(byeFrame{"bye", c.code, c.scope}))
	}
	c.ws.Close(websocket.StatusNormalClosure, c.code)
}

// write has no context, since the wire has a deadline. A connection that ends otherwise
// is closed under the write.
func (c *conn) write(frames [][]byte) error {
	all := func() error {
		for _, frame := range frames {
			if err := c.ws.Write(context.Background(), websocket.MessageText, frame); err != nil {
				return err
			}
		}
		return nil
	}
	if len(frames) == 1 {
		return all()
	}
	return c.wire.together(all)
}

// queue is the frames that wait for a client.
type queue struct {
	more chan struct{} // told when there are some

	mu      sync.Mutex
	frames  [][]byte
	writing int // how many the writer has taken and not written yet
}

// add reports whether there was room.
func (q *queue) add(frame []byte) bool {
	q.mu.Lock()
	full := len(q.frames)+q.writing >= maxWaiting
	if !full {
		q.frames = append(q.frames, frame)
	}
	q.mu.Unlock()
	select {
	case q.more <- struct{}{}:
	default:
	}
	return !full
}

func (q *queue) take() [][]byte {
	q.mu.Lock()
	defer q.mu.Unlock()
	frames := q.frames
	q.frames = nil
	q.writing += len(frames)
	return frames
}

func (q *queue) written(n int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.writing -= n
}

// bye makes the writer say goodbye and close. Only the first one counts.
func (c *conn) bye(code string) { c.leave(code, nil) }

// banned is a bye that says from where and for how long.
func (c *conn) banned(room *string, until *time.Time) { c.leave("banned", &banScope{room, until}) }

// left reports whether a goodbye is on its way. A client that does not read can hold
// it up for some 15 s, in which nothing more is taken from it.
func (c *conn) left() bool {
	select {
	case <-c.leaving:
		return true
	default:
		return false
	}
}

func (c *conn) leave(code string, scope *banScope) {
	c.once.Do(func() {
		c.code, c.scope = code, scope
		if code != "" {
			c.srv.metrics.hub.byes.Inc(code)
		}
		close(c.leaving)
	})
}

// enqueue never blocks: a client that does not keep up is let go, and catches up
// over HTTP when it is back.
func (c *conn) enqueue(frame []byte) {
	if !c.out.add(frame) {
		c.bye("slow")
	}
}

func encode(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err) // every frame is made of types that encode
	}
	return b
}

func (c *conn) fail(ref json.RawMessage, err error) {
	c.enqueue(encode(errFrame{Op: "err", Ref: ref, apiError: c.srv.explain(err)}))
}

func (c *conn) expire() {
	s := c.sess.Load()
	if s == nil {
		c.fail(nil, refuse("unauthenticated", "no hello came"))
		c.bye("")
	} else if left := time.Until(s.ExpiresAt); left > 0 {
		c.timer.Reset(left) // it was renewed just now
	} else {
		c.bye("expired")
	}
}

func (c *conn) participantID() string {
	if s := c.sess.Load(); s != nil && s.Participant != nil {
		return s.Participant.ID
	}
	return ""
}

func (c *conn) handle(ctx context.Context, f *clientFrame) {
	if len(f.Ref) > maxRef {
		c.fail(nil, refuse("invalid", "ref is over 256 bytes"))
		return
	}
	if c.sess.Load() == nil && f.Op != "hello" {
		c.fail(f.Ref, refuse("unauthenticated", "hello comes first"))
		return
	}
	// The frames behind this one wait, and a client that hears nothing for long takes the
	// server for dead. A send goes on with a time of its own once it may enter the room.
	ctx, cancel := context.WithTimeout(ctx, c.srv.opTimeout)
	defer cancel()
	var err error
	switch f.Op {
	case "hello":
		err = c.hello(ctx, f)
	case "ping":
		c.enqueue([]byte(`{"op":"pong"}`))
	case "sub", "unsub", "send", "typing", "read":
		err = c.onRoom(ctx, f)
	default:
		err = refuse("invalid", "unknown op")
	}
	if err != nil {
		c.fail(f.Ref, err)
	}
}

func (c *conn) hello(ctx context.Context, f *clientFrame) error {
	s, err := c.srv.Sessions.Verify(f.Token)
	if err != nil {
		return err
	}
	old := c.sess.Load()
	if old == nil {
		c.timer.Stop() // it came; what it asks for has a time limit as well
	} else if old.Board != s.Board || old.Tenant != s.Tenant {
		return refuse("forbidden", "the connection is for another board")
	}
	b, err := c.srv.board(ctx, s.Board, c.origin)
	if err != nil {
		return err
	}
	if b.Tenant != s.Tenant {
		return refuse("forbidden", "the session is for another board")
	}
	// The session is in place before the bans are read, so that a ban made meanwhile
	// finds either the socket or this.
	c.sess.Store(s)
	back := func() {
		c.sess.Store(old)
		if old != nil { // or it might have run out meanwhile, unseen
			c.timer.Reset(time.Until(old.ExpiresAt))
		}
	}
	if err := c.srv.refuseBanned(ctx, s, ""); err != nil {
		if e := (*apiError)(nil); errors.As(err, &e) {
			c.banned(nil, e.Until)
			return nil
		}
		back()
		return err
	}
	who, err := c.srv.seatOf(ctx, b, s)
	if err != nil {
		back()
		return err
	}
	c.srv.hub.people.move(c, personOf(s))
	c.stay(ctx, b, s)
	for _, r := range c.rooms {
		c.srv.hub.reseat(c, r, who)
	}
	c.timer.Reset(time.Until(s.ExpiresAt))
	c.enqueue(encode(readyFrame{Op: "ready", Participant: asSelf(b, s.Participant), ExpiresAt: s.ExpiresAt, ExpiresIn: secondsLeft(s.ExpiresAt)}))
	return nil
}

// stay ends the subscriptions to rooms that the new session is not let in to. When it
// cannot tell, [hub.recheck] does within a minute or so: a client takes the end for final.
func (c *conn) stay(ctx context.Context, b *directory.Board, s *session.Session) {
	for name, r := range c.rooms {
		err := c.srv.enter(ctx, &request{board: b, sess: s, key: r.key})
		if refusal := (*apiError)(nil); errors.As(err, &refusal) {
			delete(c.rooms, name)
			c.srv.hub.leave(c, r)
			c.enqueue(encode(unsubFrame{Op: "unsub", Board: r.key.Board, Room: r.key.Room, Code: refusal.Code}))
		} else if err != nil && !errors.Is(err, context.Canceled) {
			c.srv.Log.Warn("subscription not checked", "error", err)
		}
	}
}

func (c *conn) onRoom(ctx context.Context, f *clientFrame) error {
	s := c.sess.Load()
	if f.Board != s.Board {
		return refuse("forbidden", "the session is for another board")
	}
	if err := checkRoom(f.Room); err != nil {
		return err
	}
	b, err := c.srv.board(ctx, f.Board, c.origin)
	if err != nil {
		return err
	}
	if b.Tenant != s.Tenant {
		return refuse("forbidden", "the session is for another board")
	}
	q := &request{board: b, sess: s, key: store.RoomKey{Tenant: s.Tenant, Board: s.Board, Room: f.Room}}

	if f.Op != "unsub" {
		if err := c.srv.enter(ctx, q); err != nil {
			return err
		}
	}
	switch f.Op {
	case "sub":
		return c.sub(ctx, f, q)
	case "unsub":
		if r := c.rooms[subject(q.key)]; r != nil {
			delete(c.rooms, r.subject)
			c.srv.hub.leave(c, r)
		}
		return nil
	case "send":
		if f.Event == nil {
			return refuse("invalid", "no event")
		}
		e, dup, err := c.srv.timedSend(ctx, q, f.Event)
		if err != nil {
			return err
		}
		c.enqueue(encode(ackFrame{Op: "ack", Ref: f.Ref, Event: e, Duplicate: dup}))
		return nil
	case "typing":
		return c.typing(ctx, f, q)
	}
	_, err = c.srv.markRead(ctx, q, f.Seq)
	return err
}

// sub joins the room first and reads its head after, so an event is either under
// the head it answers or delivered. The flush makes that true of events that other
// processes take in.
func (c *conn) sub(ctx context.Context, f *clientFrame, q *request) error {
	r := c.rooms[subject(q.key)]
	fresh := r == nil || !r.has(c) // or it was ended from here
	typing := f.Typing == nil || *f.Typing
	if q.board.Presence.List.Given() {
		if wait, ok := c.subs.Take(subRate, time.Now()); !ok {
			c.srv.metrics.refused.Inc("sub")
			return limited("too many subscriptions", wait)
		}
	}
	if fresh {
		if r == nil && len(c.rooms) >= maxSubs {
			return refuse("too_large", "a connection holds 50 subscriptions")
		}
		var err error
		if r, err = c.srv.hub.join(c, q.key, q.board, typing); err != nil {
			return err
		}
		c.rooms[r.subject] = r
		if err := c.srv.Bus.Flush(ctx); err != nil && ctx.Err() == nil {
			c.srv.Log.Warn("bus flush", "error", err)
			c.srv.hub.gaps.add(r.subject)
		}
	} else {
		r.hear(c, typing)
	}
	room, err := c.srv.Store.Room(ctx, q.key)
	if err == nil {
		err = c.srv.refuseBanned(ctx, q.sess, q.key.Room)
	}
	if err == nil {
		// Once more, now that a change finds the socket in the room.
		err = c.srv.enter(ctx, q)
	}
	if err == nil {
		room.HeadSeq, err = c.srv.headFor(ctx, q, room.HeadSeq)
	}
	var who *seat
	if err == nil {
		who, err = c.srv.seatOf(ctx, q.board, q.sess)
	}
	if err != nil {
		if fresh {
			delete(c.rooms, r.subject)
			c.srv.hub.leave(c, r)
		}
		return err
	}
	c.srv.hub.follow(r, q.board)
	c.srv.hub.seat(c, r, who, f.Presence, subFrame{
		Op: "sub", Ref: f.Ref, Board: q.key.Board, Room: q.key.Room,
		HeadSeq: room.HeadSeq, FloorSeq: max(room.FloorSeq, q.member.Floor), Generation: room.Generation(),
	})
	c.srv.hub.showPresence(c, r)
	return nil
}

func (c *conn) typing(ctx context.Context, f *clientFrame, q *request) error {
	if !q.board.Features.Typing || c.rooms[subject(q.key)] == nil {
		return nil
	}
	room, err := c.srv.Store.RoomPolicy(ctx, q.key)
	if err != nil {
		return err
	}
	if may, _, err := c.srv.rights(ctx, q, &room); err != nil || !may {
		return err
	}
	if wait, ok := c.typed.Take(c.srv.Limits.Typing, time.Now()); !ok {
		c.srv.metrics.refused.Inc("typing")
		return limited("too many typing signals", wait)
	}
	// A robot shows its name this way as well. Any signal may be lost, so nobody is told.
	guard, err := c.srv.guardOf(ctx, q.board)
	if err != nil {
		return err
	}
	if in, err := c.srv.admit(ctx, q); err != nil || in.shadowed || c.srv.proven(in, guard) != nil {
		return nil
	}
	if err := c.srv.hub.publishTyping(ctx, q.key, asSelf(q.board, q.participant()), f.On); err != nil {
		c.srv.Log.Debug("typing not published", "error", err) // it may be lost
	}
	return nil
}
