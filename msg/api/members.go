package api

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base32"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/ratelimit"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

const (
	// maxInvited is how many a participant adds to a room in one call.
	maxInvited = 50
	maxTitle   = 200
	// userPrefix is before a site's own id where a participant id may stand as well.
	userPrefix = "user:"
)

// changeRate is of all that one participant does here that is not a message.
var changeRate = ratelimit.MustParse("60/m:20")

var errBlocked = refuse("forbidden", "the conversation takes no messages")

func (s *Server) memberRoutes() {
	const (
		board = "/v1/boards/{board}"
		room  = board + "/rooms/{room}"
	)
	s.mux.HandleFunc("POST "+board+"/rooms", s.byParticipant(s.openBoard, s.createRoom))
	s.mux.HandleFunc("POST "+board+"/direct", s.byParticipant(s.openBoard, s.openDirect))
	s.mux.HandleFunc("GET "+board+"/blocks", s.byParticipant(s.openBoard, s.listBlocks))
	s.mux.HandleFunc("PUT "+board+"/blocks/{participant}", s.byParticipant(s.openBoard, s.block(true)))
	s.mux.HandleFunc("DELETE "+board+"/blocks/{participant}", s.byParticipant(s.openBoard, s.block(false)))
	s.mux.HandleFunc("PATCH "+room, s.byParticipant(s.open, s.renameRoom))
	s.mux.HandleFunc("GET "+room+"/members", s.byParticipant(s.open, s.listMembers))
	s.mux.HandleFunc("POST "+room+"/members", s.byParticipant(s.open, s.invite))
	s.mux.HandleFunc("DELETE "+room+"/members/{participant}", s.byParticipant(s.open, s.removeMember))
}

type (
	opener   func(w http.ResponseWriter, r *http.Request, read bool) (*request, error)
	byPerson func(ctx context.Context, w http.ResponseWriter, r *http.Request, q *request) (any, error)
)

// byParticipant serves a call that takes a participant. A change counts against its rate.
func (s *Server) byParticipant(open opener, h byPerson) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		out, err := func() (any, error) {
			q, err := open(w, r, false)
			if err != nil {
				return nil, err
			}
			p := q.participant()
			if p == nil {
				return nil, refuse("forbidden", "the session has no participant")
			}
			ctx := r.Context()
			if r.Method != http.MethodGet {
				ctx = context.WithoutCancel(ctx)
				if wait, ok := s.limits.changes.Allow(participantKey{q.key.Tenant, q.key.Board, p.ID}, changeRate); !ok {
					s.metrics.refused.Inc("members")
					return nil, limited("you are changing too much", wait)
				}
			}
			ctx, cancel := context.WithTimeout(ctx, opTimeout)
			defer cancel()
			return h(ctx, w, r, q)
		}()
		switch {
		case err != nil:
			s.fail(w, r, err)
		case out == nil:
			w.WriteHeader(http.StatusNoContent)
		default:
			reply(w, out)
		}
	}
}

// roomFacts is of a room what has to do with who is in it.
type roomFacts struct {
	Access  directory.RoomAccess `json:"access"`
	History string               `json:"history"`
	Title   string               `json:"title"`
	// Role is what the caller is in a room for members, or null.
	Role *string `json:"role"`
	// Direct is null for a room that is no conversation.
	Direct *direct `json:"direct"`
}

type direct struct {
	People []store.Member `json:"people"`
}

func factsOf(b *directory.Board, q *request, r *store.Room, people []store.Member) roomFacts {
	f := roomFacts{Access: directory.RoomOpen, History: store.HistoryAll, Title: r.Title, Role: nonEmpty(q.member.Role)}
	if isPrivate(b, q.key, r) {
		f.Access = directory.RoomMembers
	}
	if r.SinceJoin {
		f.History = store.HistorySinceJoin
	}
	if r.Direct > 0 {
		if people == nil {
			people = []store.Member{}
		}
		f.Direct = &direct{people}
	}
	return f
}

func (s *Server) roomFacts(ctx context.Context, q *request, r *store.Room) (roomFacts, error) {
	people, err := s.peopleOf(ctx, q, []store.ListedRoom{{Room: *r}})
	return factsOf(q.board, q, r, people[r.ID]), err
}

// peopleOf reads who is in those of the rooms that are conversations.
func (s *Server) peopleOf(ctx context.Context, q *request, rooms []store.ListedRoom) (map[int64][]store.Member, error) {
	var ids []int64
	for i := range rooms {
		if rooms[i].Direct > 0 {
			ids = append(ids, rooms[i].ID)
		}
	}
	return s.Store.PeopleOf(ctx, q.key.Tenant, ids)
}

// memberIn is what the caller is in a room of a list, which has only those it is let in to.
func (s *Server) memberIn(ctx context.Context, q *request, name string, r *store.Room) (store.Membership, error) {
	k := q.key
	k.Room = name
	in := request{board: q.board, sess: q.sess, key: k}
	if q.participant() == nil || !isPrivate(q.board, k, r) {
		return store.Membership{}, nil
	}
	m, err := s.Store.Membership(ctx, k.Tenant, r, in.participant().ID)
	if err == nil && !m.In() {
		m.Role = store.RoleMember // by its token
	}
	return m, err
}

func memberRoomsFor(b *directory.Board, sess *session.Session) any {
	if sess.Participant == nil || b.MemberRooms.Create == directory.AccessOff || !sess.Allowed(b.MemberRooms.Create) {
		return nil
	}
	return map[string]any{"max": b.MemberRooms.Max}
}

func directFor(b *directory.Board, sess *session.Session) any {
	if !mayTalk(b, sess.Participant) || b.Direct.From == directory.AccessStaff {
		return nil
	}
	return map[string]any{"from": b.Direct.From, "max_people": b.Direct.MaxPeople, "staff": b.Direct.Staff}
}

func mayTalk(b *directory.Board, p *session.Participant) bool {
	return p != nil && b.Direct.From != directory.AccessOff && (p.Kind == session.KindUser || b.Direct.Anonymous)
}

// personNamed reads a participant id, or a site's own id after "user:". It reports whether
// it is a user of the site for certain.
func personNamed(tenant, name string) (id string, user bool, err error) {
	if of, ok := strings.CutPrefix(name, userPrefix); ok && of != "" {
		return session.ParticipantID(tenant, session.KindUser, of), true, nil
	}
	if !participantPattern.MatchString(name) {
		return "", false, refuse("invalid", "a participant is named with its id, or with user: and the site's own id")
	}
	return name, false, nil
}

// peopleNamed reads a list of them without what is there twice. Those that are named by
// their ids have to be known, and with users to be users of the site.
func (s *Server) peopleNamed(ctx context.Context, tenant string, names []string, users bool) ([]string, error) {
	var ids, ask []string
	for _, name := range names {
		id, user, err := personNamed(tenant, name)
		if err != nil {
			return nil, err
		}
		if slices.Contains(ids, id) {
			continue
		}
		ids = append(ids, id)
		if !user {
			ask = append(ask, id)
		}
	}
	if len(ask) == 0 {
		return ids, nil
	}
	known, err := s.Store.Known(ctx, tenant, ask)
	if err != nil {
		return nil, err
	}
	for _, id := range ask {
		if kind, ok := known[id]; !ok {
			return nil, refuse("not_found", "nobody here is "+id)
		} else if users && kind != session.KindUser {
			return nil, refuse("forbidden", "the board has no conversations with anonymous participants")
		}
	}
	return ids, nil
}

func checkTitle(t string) error {
	if len(t) > maxTitle || !utf8.ValidString(t) || strings.ContainsRune(t, 0) {
		return refuse("invalid", "title is over 200 bytes, or not text")
	}
	return nil
}

// sinceJoin reads a history setting.
func sinceJoin(history string) (bool, error) {
	switch history {
	case "", store.HistoryAll:
		return false, nil
	case store.HistorySinceJoin:
		return true, nil
	}
	return false, refuse("invalid", "history is all or since_join")
}

// mayChange refuses who is banned or muted, and everybody on a board that is restricted.
func (s *Server) mayChange(ctx context.Context, q *request) (*request, error) {
	if err := refuseRestricted(q.board, store.TypeMessage); err != nil {
		return nil, err
	}
	return s.admit(ctx, q)
}

func (s *Server) createRoom(ctx context.Context, w http.ResponseWriter, r *http.Request, q *request) (any, error) {
	var body struct {
		Title   string   `json:"title"`
		History string   `json:"history"`
		People  []string `json:"people"`
	}
	if err := decode(w, r, maxSessionRequest, &body); err != nil {
		return nil, err
	}
	q, err := s.mayChange(ctx, q)
	if err != nil {
		return nil, err
	}
	rules := &q.board.MemberRooms
	if rules.Create == directory.AccessOff || !q.sess.Allowed(rules.Create) {
		return nil, refuse("forbidden", "the board does not let you make rooms")
	}
	if err := checkTitle(body.Title); err != nil {
		return nil, err
	}
	since, err := sinceJoin(body.History)
	if err != nil {
		return nil, err
	}
	if len(body.People) > maxInvited {
		return nil, refuse("too_large", "a call adds 50 people at most")
	}
	people, err := s.peopleNamed(ctx, q.key.Tenant, body.People, false)
	if err != nil {
		return nil, err
	}
	me := q.participant()
	people = slices.DeleteFunc(people, func(id string) bool { return id == me.ID })
	q.key.Room = ownNames + strings.ToLower(rand.Text())
	if err := s.Store.CreateRoom(ctx, q.key, me, store.NewRoom{
		Title: body.Title, SinceJoin: since, Members: people, Max: rules.Max,
	}); err != nil {
		return nil, err
	}
	s.metrics.members.Inc("created")
	s.tellMembers(ctx, q.key, []string{me.ID}, store.RoleOwner, false)
	s.tellMembers(ctx, q.key, people, store.RoleMember, false)
	return map[string]any{"room": q.key.Room}, nil
}

func (s *Server) renameRoom(ctx context.Context, w http.ResponseWriter, r *http.Request, q *request) (any, error) {
	var body struct {
		Title *string `json:"title"`
	}
	if err := decode(w, r, maxSessionRequest, &body); err != nil {
		return nil, err
	}
	if body.Title == nil {
		return nil, refuse("invalid", "nothing to change: give title")
	}
	if err := checkTitle(*body.Title); err != nil {
		return nil, err
	}
	if err := s.mayManage(ctx, q); err != nil {
		return nil, err
	}
	if err := s.Store.SetTitle(ctx, q.key, *body.Title); err != nil {
		return nil, err
	}
	s.hub.tellControl(ctx, signal{Kind: signalRoom, Tenant: q.key.Tenant, Board: q.key.Board, Room: q.key.Room}, s.roomFrameOf(ctx, q))
	return nil, nil
}

// roomFrameOf is the frame about a room as it is.
func (s *Server) roomFrameOf(ctx context.Context, q *request) []byte {
	room, err := s.Store.Room(ctx, q.key)
	if err != nil {
		s.Log.Warn("room not read", "error", err)
	}
	write, react := policy(q.board, &room)
	g, err := s.guardOf(ctx, q.board)
	if err != nil {
		s.Log.Warn("guard not read", "error", err)
		g = &q.board.Guard
	}
	return encode(roomFrame{Op: "room", Board: q.key.Board, Room: q.key.Room, Write: write, React: react, Closed: room.Closed, Slow: slowOf(g, &room)})
}

// mayManage refuses who does not own the room.
func (s *Server) mayManage(ctx context.Context, q *request) error {
	if q.board.MemberRooms.Create == directory.AccessOff || q.member.Role != store.RoleOwner {
		return refuse("forbidden", "only owners change the room")
	}
	_, err := s.mayChange(ctx, q)
	return err
}

func (s *Server) listMembers(ctx context.Context, _ http.ResponseWriter, r *http.Request, q *request) (any, error) {
	if !q.member.In() {
		return nil, refuse("forbidden", "the room is not one of members")
	}
	limit, err := readLimit(r)
	if err != nil {
		return nil, err
	}
	rows, next, err := s.Store.Members(ctx, q.key, r.URL.Query().Get("cursor"), limit)
	return page("members", rows, next, err)
}

func checkRole(role string) error {
	if role != "" && role != store.RoleMember && role != store.RoleOwner {
		return refuse("invalid", "role is member or owner")
	}
	return nil
}

func (s *Server) invite(ctx context.Context, w http.ResponseWriter, r *http.Request, q *request) (any, error) {
	var body struct {
		People []string `json:"people"`
		Role   string   `json:"role"`
	}
	if err := decode(w, r, maxSessionRequest, &body); err != nil {
		return nil, err
	}
	if err := s.mayManage(ctx, q); err != nil {
		return nil, err
	}
	if err := checkRole(body.Role); err != nil {
		return nil, err
	}
	if len(body.People) == 0 || len(body.People) > maxInvited {
		return nil, refuse("invalid", "people are 1 to 50")
	}
	people, err := s.peopleNamed(ctx, q.key.Tenant, body.People, false)
	if err != nil {
		return nil, err
	}
	return s.changeMembers(ctx, q.key, store.MemberChange{Add: people, Role: body.Role, By: q.participant().ID})
}

// removeMember is also how somebody leaves.
func (s *Server) removeMember(ctx context.Context, _ http.ResponseWriter, r *http.Request, q *request) (any, error) {
	me, id := q.participant().ID, r.PathValue("participant")
	if id == "me" {
		id = me
	}
	id, _, err := personNamed(q.key.Tenant, id)
	if err != nil {
		return nil, err
	}
	if !q.member.In() {
		return nil, refuse("forbidden", "the room is not one of members")
	}
	if id != me {
		if err := s.mayManage(ctx, q); err != nil {
			return nil, err
		}
	}
	return s.changeMembers(ctx, q.key, store.MemberChange{Remove: []string{id}})
}

// changeMembers does it and tells everybody whom it is about.
func (s *Server) changeMembers(ctx context.Context, k store.RoomKey, c store.MemberChange) (any, error) {
	added, removed, err := s.Store.SetMembers(ctx, k, c)
	if err != nil {
		return nil, err
	}
	told := added
	role := store.RoleMember
	if c.Role != "" {
		told, role = c.Add, c.Role
	}
	s.metrics.members.Add(uint64(len(added)), "joined")
	s.metrics.members.Add(uint64(len(removed)), "left")
	s.tellMembers(ctx, k, told, role, false)
	s.tellMembers(ctx, k, removed, "", false)
	return map[string]any{"added": orNone(added), "removed": orNone(removed)}, nil
}

func orNone(ids []string) []string {
	if ids == nil {
		return []string{}
	}
	return ids
}

// membershipFrame tells a participant what it is in a room from now on.
type membershipFrame struct {
	Op     string  `json:"op"`
	Board  string  `json:"board"`
	Room   string  `json:"room"`
	Role   *string `json:"role"` // null is not in it
	Direct bool    `json:"direct"`
}

// tellMembers has every server know of a change of what some participants are in a room,
// and then the participants. An empty role is of those who are not in it any more.
func (s *Server) tellMembers(ctx context.Context, k store.RoomKey, ids []string, role string, direct bool) {
	// The bus takes payloads of 1 MiB at most.
	for some := range slices.Chunk(ids, 500) {
		s.hub.tellControl(ctx, signal{Kind: signalMembers, Tenant: k.Tenant, Board: k.Board, Room: k.Room, To: some}, nil)
		s.hub.tellPeople(ctx, k, some, membershipFrame{Op: "membership", Board: k.Board, Room: k.Room, Role: nonEmpty(role), Direct: direct})
	}
}

// directRoom names the conversation of some people the same whoever asks and in whatever
// order.
func directRoom(b *directory.Board, people []string) string {
	sorted := slices.Sorted(slices.Values(people))
	sum := sha256.Sum256([]byte(b.Tenant + "\x00" + b.ID + "\x00" + strings.Join(sorted, "\x00")))
	return ownNames + "dm-" + strings.ToLower(base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(sum[:20]))
}

func (s *Server) openDirect(ctx context.Context, w http.ResponseWriter, r *http.Request, q *request) (any, error) {
	var body struct {
		People []string `json:"people"`
	}
	if err := decode(w, r, maxSessionRequest, &body); err != nil {
		return nil, err
	}
	q, err := s.mayChange(ctx, q)
	if err != nil {
		return nil, err
	}
	me, rules := q.participant(), &q.board.Direct
	if !mayTalk(q.board, me) {
		return nil, refuse("forbidden", "the board has no conversations for you")
	}
	if len(body.People) > directory.MostDirectPeople {
		return nil, refuse("too_large", "too many people")
	}
	people, err := s.peopleNamed(ctx, q.key.Tenant, body.People, !rules.Anonymous)
	if err != nil {
		return nil, err
	}
	if !slices.Contains(people, me.ID) {
		people = append(people, me.ID)
	}
	if err := s.checkDirect(q.board, people); err != nil {
		return nil, err
	}
	q.key.Room = directRoom(q.board, people)
	if rules.From == directory.AccessStaff {
		if room, err := s.Store.RoomPolicy(ctx, q.key); err != nil {
			return nil, err
		} else if !room.Exists() {
			return nil, refuse("forbidden", "staff begins the conversations of the board")
		}
	}
	return s.beginDirect(ctx, q.key, me, people, rules.From == directory.AccessShared, "")
}

func (s *Server) checkDirect(b *directory.Board, people []string) error {
	if len(people) < 2 {
		return refuse("invalid", "a conversation takes somebody else")
	}
	if len(people) > b.Direct.MaxPeople {
		return refuse("too_large", "the board has no conversations of so many")
	}
	return nil
}

func (s *Server) beginDirect(ctx context.Context, k store.RoomKey, by *session.Participant, people []string, shared bool, actor string) (any, error) {
	created, joined, err := s.Store.OpenDirect(ctx, k, by, people, shared, actor)
	if err != nil {
		return nil, err
	}
	if created {
		s.metrics.members.Inc("direct")
	}
	s.tellMembers(ctx, k, joined, store.RoleMember, true)
	room, err := s.Store.Room(ctx, k)
	if err != nil {
		return nil, err
	}
	in, err := s.Store.PeopleOf(ctx, k.Tenant, []int64{room.ID})
	return map[string]any{"room": k.Room, "created": created, "people": in[room.ID]}, err
}

func (s *Server) listBlocks(ctx context.Context, _ http.ResponseWriter, r *http.Request, q *request) (any, error) {
	limit, err := readLimit(r)
	if err != nil {
		return nil, err
	}
	rows, next, err := s.Store.Blocks(ctx, q.key.Tenant, q.participant().ID, r.URL.Query().Get("cursor"), limit)
	return page("blocks", rows, next, err)
}

func (s *Server) block(on bool) byPerson {
	return func(ctx context.Context, _ http.ResponseWriter, r *http.Request, q *request) (any, error) {
		me := q.participant()
		id, _, err := personNamed(q.key.Tenant, r.PathValue("participant"))
		if err != nil {
			return nil, err
		}
		if id == me.ID {
			return nil, refuse("invalid", "that is you")
		}
		changed, err := s.Store.Block(ctx, q.key.Tenant, me, id, on)
		if err != nil || !changed {
			return nil, err
		}
		s.metrics.members.Inc(map[bool]string{true: "blocked", false: "unblocked"}[on])
		both := []string{me.ID, id}
		s.hub.tellControl(ctx, signal{Kind: signalMembers, Tenant: q.key.Tenant, To: both}, nil)
		// What the two may write to one another changed. Who is blocked learns that much.
		k := q.key
		k.Room = directRoom(q.board, both)
		if room, err := s.Store.RoomPolicy(ctx, k); err == nil && room.Exists() {
			s.hub.tellPeople(ctx, k, both, standingFrame{Op: "standing", Board: k.Board, Room: &k.Room})
		}
		return nil, nil
	}
}

// staffReader is staff of a tenant as a reader of its rooms.
func (s *Server) staffReader(ctx context.Context, tenant string) (store.Reader, error) {
	who := store.Reader{Staff: true}
	boards, err := s.Store.DirectBoards(ctx, tenant)
	if err != nil {
		return who, err
	}
	for _, id := range boards {
		if b, err := s.Directory.Board(ctx, id); err == nil && b.Tenant == tenant && b.Direct.Staff == directory.StaffAll {
			who.Boards = append(who.Boards, id)
		}
	}
	return who, nil
}

// adminMembers lists who is in a room.
func (s *Server) adminMembers(ctx context.Context, c *staffCall) (any, error) {
	k, err := c.room()
	if err != nil {
		return nil, err
	}
	if _, err := s.Store.RoomInfo(ctx, k); err != nil {
		return nil, err
	}
	limit, err := c.limit()
	if err != nil {
		return nil, err
	}
	rows, next, err := s.Store.Members(ctx, k, c.URL.Query().Get("cursor"), limit)
	return page("members", rows, next, err)
}

const (
	// maxMemberChange is how many one call of staff adds and removes together.
	maxMemberChange  = 1000
	maxMemberRequest = 512 << 10
)

func (s *Server) adminSetMembers(ctx context.Context, c *staffCall) (any, error) {
	k, err := c.room()
	if err != nil {
		return nil, err
	}
	var body struct {
		Add    []string `json:"add"`
		Remove []string `json:"remove"`
		Role   string   `json:"role"`
	}
	if err := decode(c.w, c.Request, maxMemberRequest, &body); err != nil {
		return nil, err
	}
	if n := len(body.Add) + len(body.Remove); n == 0 || n > maxMemberChange {
		return nil, refuse("invalid", "add and remove are 1 to 1000 together")
	}
	if err := checkRole(body.Role); err != nil {
		return nil, err
	}
	change := store.MemberChange{Role: body.Role, Actor: c.caller.String()}
	for _, l := range []struct {
		from []string
		to   *[]string
	}{{body.Add, &change.Add}, {body.Remove, &change.Remove}} {
		seen := map[string]bool{}
		for _, name := range l.from {
			// The site knows its people, who need not have been here.
			id, _, err := personNamed(c.tenant, name)
			if err != nil {
				return nil, err
			}
			if !seen[id] {
				seen[id] = true
				*l.to = append(*l.to, id)
			}
		}
	}
	return s.changeMembers(ctx, k, change)
}

func (s *Server) adminDirect(ctx context.Context, c *staffCall) (any, error) {
	var body struct {
		People []string `json:"people"`
	}
	if err := c.decode(&body); err != nil {
		return nil, err
	}
	if c.board.Direct.From == directory.AccessOff {
		return nil, refuse("forbidden", "the board has no conversations")
	}
	var people []string
	for _, name := range body.People {
		id, _, err := personNamed(c.tenant, name)
		if err != nil {
			return nil, err
		}
		if !slices.Contains(people, id) {
			people = append(people, id)
		}
	}
	if err := s.checkDirect(c.board, people); err != nil {
		return nil, err
	}
	k := store.RoomKey{Tenant: c.tenant, Board: c.board.ID, Room: directRoom(c.board, people)}
	return s.beginDirect(ctx, k, nil, people, false, c.caller.String())
}

// hidesDirect reports whether staff read of the room only what was reported.
func hidesDirect(b *directory.Board, r *store.Room) bool {
	return r.Direct > 0 && b.Direct.Staff != directory.StaffAll
}

// adminDirectEvents is the events of a conversation for staff. That they look is logged,
// whether they get all of it or what was reported.
func (s *Server) adminDirectEvents(ctx context.Context, c *staffCall, q *request) (any, error) {
	v := c.URL.Query()
	if v.Get("cursor") == "" && v.Get("before") == "" && v.Get("after") == "" {
		err := s.Store.LogStaff(ctx, c.tenant, store.StaffAction{
			Actor: c.caller.String(), Action: "read_direct", Board: q.key.Board, Room: q.key.Room,
		})
		if err != nil {
			return nil, err
		}
	}
	if c.board.Direct.Staff == directory.StaffAll {
		return s.list(c.Request, q)
	}
	room, err := s.Store.Room(ctx, q.key)
	if err != nil {
		return nil, err
	}
	es, err := s.Store.Reported(ctx, q.key)
	if err != nil {
		return nil, err
	}
	s.show(ctx, q, es)
	return map[string]any{
		"events": orEmpty(es), "head_seq": room.HeadSeq, "floor_seq": room.FloorSeq,
		"generation": room.Generation(), "only_reported": true,
	}, nil
}
