package api

import (
	"net/http"
	"strconv"
	"time"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/store"
)

// maxCounts is how many rooms one call counts.
const maxCounts = 100

func (s *Server) readRoutes() {
	const board = "/v1/boards/{board}"
	s.mux.HandleFunc("GET "+board+"/counts", s.onBoard(true, s.getCounts))
	s.mux.HandleFunc("GET "+board+"/rooms", s.onBoard(true, s.getRooms))
	s.mux.HandleFunc("GET "+board+"/unread", s.onBoard(false, s.getUnread))
	s.mux.HandleFunc("GET "+board+"/mentions", s.onBoard(false, s.getMentions))
}

// onBoard serves a call about a board and no room of it. With read, one open to the
// public needs no session.
func (s *Server) onBoard(read bool, h func(*http.Request, *request) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q, err := s.openBoard(w, r, read)
		if err != nil {
			s.fail(w, r, err)
			return
		}
		out, err := h(r, q)
		if err != nil {
			s.fail(w, r, err)
			return
		}
		reply(w, out)
	}
}

func readLimit(r *http.Request) (int, error) {
	v := r.URL.Query().Get("limit")
	if v == "" {
		return defaultLimit, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		return 0, refuse("invalid", "limit is not a positive number")
	}
	return min(n, maxLimit), nil
}

func (s *Server) getCounts(r *http.Request, q *request) (any, error) {
	names := r.URL.Query()["room"]
	if len(names) == 0 {
		return nil, refuse("invalid", "name the rooms: ?room=...&room=...")
	}
	if len(names) > maxCounts {
		return nil, refuse("too_large", "a call counts 100 rooms at most")
	}
	for _, name := range names {
		if err := checkRoom(name); err != nil {
			return nil, err
		}
	}
	rooms, err := s.Store.Counts(r.Context(), q.key.Tenant, q.key.Board, store.ReaderOf(q.board, q.sess), names)
	return map[string]any{"rooms": rooms}, err
}

// listedRoom is a room of a list as the protocol shows it.
type listedRoom struct {
	Room         string           `json:"room"`
	Messages     int64            `json:"messages"`
	HeadSeq      int64            `json:"head_seq"`
	LastActivity *time.Time       `json:"last_activity"`
	Write        directory.Access `json:"write"`
	React        directory.Access `json:"react"`
	Closed       bool             `json:"closed"`
	CanWrite     bool             `json:"can_write"`
	CanReact     bool             `json:"can_react"`
	ReadSeq      *int64           `json:"read_seq"`
	Unread       *int64           `json:"unread"`
	roomFacts
}

func (s *Server) getRooms(r *http.Request, q *request) (any, error) {
	which := store.RoomsAll
	switch r.URL.Query().Get("mine") {
	case "1", "true":
		which = store.RoomsMine
	case "", "0", "false":
		if !q.board.Features.RoomList {
			return nil, refuse("forbidden", "the board does not list its rooms")
		}
	default:
		return nil, refuse("invalid", "mine is 1 or 0")
	}
	order := store.RoomsByActivity
	if o := r.URL.Query().Get("order"); o != "" {
		order = store.RoomOrder(o)
	}
	return s.listRooms(r, q, which, order)
}

func (s *Server) getUnread(r *http.Request, q *request) (any, error) {
	return s.listRooms(r, q, store.RoomsUnread, store.RoomsByActivity)
}

func (s *Server) listRooms(r *http.Request, q *request, which store.Which, order store.RoomOrder) (any, error) {
	limit, err := readLimit(r)
	if err != nil {
		return nil, err
	}
	rq := store.ReaderRoomsQuery{Which: which, Order: order, Cursor: r.URL.Query().Get("cursor"), Limit: limit, Reader: store.ReaderOf(q.board, q.sess)}
	switch v := r.URL.Query().Get("direct"); v {
	case "":
	case "0", "1":
		direct := v == "1"
		rq.Direct = &direct
	default:
		return nil, refuse("invalid", "direct is 1 or 0")
	}
	if p := q.participant(); p == nil && which != store.RoomsAll {
		// With no session either: a public board has no rooms of nobody's.
		if q.sess == nil {
			return nil, refuse("unauthenticated", "a session is needed")
		}
		return nil, refuse("forbidden", "the session has no participant")
	}
	rooms, next, err := s.Store.ReaderRooms(r.Context(), q.key.Tenant, q.key.Board, rq)
	if err != nil {
		return nil, err
	}
	people, err := s.peopleOf(r.Context(), q, rooms)
	if err != nil {
		return nil, err
	}
	out := make([]listedRoom, len(rooms))
	for i := range rooms {
		room := &rooms[i]
		in := *q
		in.key.Room = room.Name
		if in.member, err = s.memberIn(r.Context(), q, room.Name, &room.Room); err != nil {
			return nil, err
		}
		mayWrite, mayReact, err := s.rights(r.Context(), &in, &room.Room) // from memory after the first
		if err != nil {
			return nil, err
		}
		write, react := policy(q.board, &room.Room)
		out[i] = listedRoom{
			Room: room.Name, Messages: room.Messages, HeadSeq: room.HeadSeq, LastActivity: room.LastActivity(),
			Write: write, React: react, Closed: room.Closed, CanWrite: mayWrite, CanReact: mayReact,
			ReadSeq: room.Read, Unread: room.Unread(),
			roomFacts: factsOf(q.board, &in, &room.Room, people[room.ID]),
		}
	}
	return page("rooms", out, next, nil)
}

func (s *Server) getMentions(r *http.Request, q *request) (any, error) {
	limit, err := readLimit(r)
	if err != nil {
		return nil, err
	}
	p := q.participant()
	if p == nil {
		return nil, refuse("forbidden", "the session has no participant")
	}
	found, next, err := s.Store.Mentions(r.Context(), q.key.Tenant, q.key.Board, store.ReaderOf(q.board, q.sess), r.URL.Query().Get("cursor"), limit)
	es := make([]*store.Event, len(found))
	for i, m := range found {
		es[i] = m.Event
	}
	s.nameSenders(r.Context(), q.board, es...) // all with one query
	for _, m := range found {
		m.Event.Conceal(p.ID)
		s.link(r.Context(), q.board, m.Room, m.Event)
	}
	return page("mentions", found, next, err)
}
