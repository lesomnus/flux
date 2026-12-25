package store

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
)

const (
	// MemberCacheTTL is for how long it is remembered whether somebody is in a room. A
	// change is told to other processes, so this is how late one is that did not hear.
	MemberCacheTTL = 30 * time.Second
	// maxMembers is about how many a room has.
	maxMembers = 10_000
	// maxBlocks is about how many others one participant blocks.
	maxBlocks = 1000
	// reportedAround is how many seqs before and after a reported message staff read of a
	// conversation, and maxReported how many messages in all.
	reportedAround = 10
	maxReported    = 200
)

// What members read of a room.
const (
	HistoryAll       = "all"
	HistorySinceJoin = "since_join"
)

// Roles of members.
const (
	RoleMember = "member"
	RoleOwner  = "owner"
)

// Membership is what a participant is in a room. The zero value is not in it.
type Membership struct {
	Role string
	// Floor is the first seq that the member reads.
	Floor int64
	// Blocked says that one of the two people of a conversation blocks the other.
	Blocked bool
}

func (m Membership) In() bool { return m.Role != "" }

// Reader is who a list is for, where it may have rooms that not everybody sees.
type Reader struct {
	ID string
	// Rooms are those that the site let the reader in without being a member.
	Rooms []string
	// Closed says that rooms that do not say are for members.
	Closed bool

	// Staff reads all rooms but conversations, and those on Boards as well.
	Staff  bool
	Boards []string
}

// ReaderOf is the reader of a board that has the session, which may be nil.
func ReaderOf(b *directory.Board, s *session.Session) Reader {
	r := Reader{Closed: b.Access == directory.RoomMembers}
	if s != nil {
		r.Rooms = s.Rooms
		if s.Participant != nil {
			r.ID = s.Participant.ID
		}
	}
	return r
}

// visible is the condition that the reader sees the events of the room with the alias from
// the seq on, which is an expression. It is what the api's enter says of one room, for the
// queries over many. Without a seq it is about the room as a whole.
func (q *query) visible(who Reader, room, seq string) string {
	if who.Staff {
		return `(` + room + `.direct = 0 OR ` + room + `.board = ANY(` + q.arg(orEmpty(who.Boards)) + `::text[]))`
	}
	access := directory.RoomOpen
	if who.Closed {
		access = directory.RoomMembers
	}
	since := ``
	if seq != "" {
		since = ` AND (NOT ` + room + `.since_join OR vm.joined_seq <= ` + seq + `)`
	}
	return `(coalesce(` + room + `.access, ` + q.arg(string(access)) + `::text) = 'open'
		OR ` + room + `.direct = 0 AND ` + room + `.key = ANY(` + q.arg(orEmpty(who.Rooms)) + `::text[])
		OR EXISTS (SELECT 1 FROM room_members vm WHERE vm.room_id = ` + room + `.id AND vm.participant_id = ` + q.arg(who.ID) + since + `))`
}

// hasPrivate reports whether there may be rooms that not everybody sees, on a board or, when
// it is empty, on any of the tenant.
func (s *Store) hasPrivate(ctx context.Context, tenant, board string, who Reader) (is bool, err error) {
	if who.Closed {
		return true, nil
	}
	err = s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM rooms
		WHERE tenant = $1 AND access = 'members' AND ($2 = '' OR board = $2))`, tenant, board).Scan(&is)
	return is, err
}

func orEmpty(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// blockedPair is whether one of the two in the room $r blocks the other. The room is one
// of two people, who may have been more.
func blockedPair(room, tenant, participant string) string {
	return `(EXISTS (SELECT 1 FROM room_members o JOIN blocks b ON b.tenant = ` + tenant + ` AND
			(b.participant_id = o.participant_id AND b.blocked_id = ` + participant + `
			OR b.participant_id = ` + participant + ` AND b.blocked_id = o.participant_id)
		WHERE o.room_id = ` + room + ` AND o.participant_id <> ` + participant + `)
		AND (SELECT count(*) FROM room_members o WHERE o.room_id = ` + room + `) = 2)`
}

// Membership reads what a participant is in a room that [Store.Room] found, from memory
// when it was read within [MemberCacheTTL].
func (s *Store) Membership(ctx context.Context, tenant string, r *Room, participant string) (Membership, error) {
	k := joinedKey{r.ID, participant}
	if m, ok := s.members.get(k); ok {
		return m, nil
	}
	var m Membership
	err := s.pool.QueryRow(ctx, `
		SELECT m.role, CASE WHEN r.since_join THEN m.joined_seq ELSE 1 END,
			CASE WHEN r.direct > 0 THEN `+blockedPair("r.id", "r.tenant", "$3")+` ELSE false END
		FROM room_members m JOIN rooms r ON r.id = m.room_id
		WHERE r.tenant = $1 AND r.id = $2 AND m.participant_id = $3`, tenant, r.ID, participant).
		Scan(&m.Role, &m.Floor, &m.Blocked)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return m, err
	}
	s.members.put(k, m)
	return m, nil
}

// MembersAmong returns those of the participants that are in the room.
func (s *Store) MembersAmong(ctx context.Context, tenant string, room int64, participants []string) (map[string]bool, error) {
	rows, err := s.pool.Query(ctx, `SELECT participant_id FROM room_members
		WHERE tenant = $1 AND room_id = $2 AND participant_id = ANY($3)`, tenant, room, participants)
	if err != nil {
		return nil, err
	}
	in := map[string]bool{}
	var id string
	_, err = pgx.ForEachRow(rows, []any{&id}, func() error { in[id] = true; return nil })
	return in, err
}

// ForgetMembers drops what is remembered of the participants in all rooms.
func (s *Store) ForgetMembers(participants []string) {
	s.members.dropAll(func(k joinedKey) bool { return slices.Contains(participants, k.participant) })
}

// Member is a member of a room as others get to see it.
type Member struct {
	ID string `json:"id"`
	// Kind and Name are null for who was never here.
	Kind     *session.Kind `json:"kind"`
	Name     *string       `json:"name"`
	Role     string        `json:"role"`
	JoinedAt time.Time     `json:"joined_at"`
	// User is Subject on boards that show it, which is the site's own id of a user.
	User    string `json:"user,omitempty"`
	Subject string `json:"-"`
}

func scanMember(row pgx.CollectableRow) (v Member, err error) {
	err = row.Scan(&v.ID, &v.Kind, &v.Name, &v.Subject, &v.Role, &v.JoinedAt)
	v.JoinedAt = v.JoinedAt.UTC()
	return v, err
}

const (
	memberColumns = `m.participant_id, p.kind, p.name, CASE WHEN p.kind = 'user' THEN p.subject ELSE '' END, m.role, m.joined_at`
	fromMembers   = ` FROM room_members m LEFT JOIN participants p ON p.tenant = m.tenant AND p.id = m.participant_id `
)

// Members lists who is in a room, by their ids.
func (s *Store) Members(ctx context.Context, k RoomKey, cursor string, limit int) ([]Member, string, error) {
	after := ""
	if cursor != "" {
		if err := decodeCursor(cursor, "members", &after); err != nil {
			return nil, "", err
		}
	}
	rows, err := s.pool.Query(ctx, `SELECT `+memberColumns+fromMembers+`
		WHERE m.room_id = `+roomID+` AND m.participant_id > $4 ORDER BY m.participant_id LIMIT $5`,
		k.Tenant, k.Board, k.Room, after, limit+1)
	if err != nil {
		return nil, "", explain(err)
	}
	out, err := pgx.CollectRows(rows, scanMember)
	if err != nil {
		return nil, "", explain(err)
	}
	out, next := cut(out, limit, func(m Member) string { return encodeCursor("members", m.ID) })
	return out, next, nil
}

// PeopleOf lists who is in each of some conversations, by the ids of the rooms.
func (s *Store) PeopleOf(ctx context.Context, tenant string, rooms []int64) (map[int64][]Member, error) {
	out := map[int64][]Member{}
	if len(rooms) == 0 {
		return out, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT m.room_id, `+memberColumns+fromMembers+`
		WHERE m.tenant = $1 AND m.room_id = ANY($2) ORDER BY m.participant_id`, tenant, rooms)
	if err != nil {
		return nil, err
	}
	var (
		room int64
		m    Member
	)
	_, err = pgx.ForEachRow(rows, []any{&room, &m.ID, &m.Kind, &m.Name, &m.Subject, &m.Role, &m.JoinedAt}, func() error {
		v := m
		v.JoinedAt = v.JoinedAt.UTC()
		out[room] = append(out[room], v)
		m = Member{}
		return nil
	})
	return out, err
}

// Known tells the kinds of those participants of a tenant that ever wrote or joined.
func (s *Store) Known(ctx context.Context, tenant string, ids []string) (map[string]session.Kind, error) {
	rows, err := s.pool.Query(ctx, `SELECT id, kind FROM participants WHERE tenant = $1 AND id = ANY($2)`, tenant, ids)
	if err != nil {
		return nil, err
	}
	var (
		out  = map[string]session.Kind{}
		id   string
		kind session.Kind
	)
	_, err = pgx.ForEachRow(rows, []any{&id, &kind}, func() error { out[id] = kind; return nil })
	return out, err
}

// lockMembers locks the room, so that where its members join is where the log is.
func lockMembers(ctx context.Context, tx pgx.Tx, k RoomKey) (id, head int64, direct int, err error) {
	err = tx.QueryRow(ctx, `SELECT id, head_seq, direct FROM rooms WHERE tenant = $1 AND board = $2 AND key = $3 FOR NO KEY UPDATE`,
		k.Tenant, k.Board, k.Room).Scan(&id, &head, &direct)
	if errors.Is(err, pgx.ErrNoRows) {
		err = errNoRoom
	}
	return id, head, direct, err
}

// join adds members to a room and returns those that were not in it. A role that is
// not empty is given to those that were as well. Whoever joins has read what is there.
func join(ctx context.Context, tx pgx.Tx, tenant string, room, joined int64, role string, ids []string) ([]string, error) {
	give := role
	if role == "" {
		give = RoleMember
	}
	rows, err := tx.Query(ctx, `
		INSERT INTO room_members (room_id, tenant, participant_id, role, joined_seq)
		SELECT $1::bigint, $2::text, p, $3::text, $4::bigint FROM unnest($5::text[]) p ORDER BY p
		ON CONFLICT DO NOTHING RETURNING participant_id`, room, tenant, give, joined, ids)
	if err != nil {
		return nil, err
	}
	added, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	if role != "" {
		if _, err := tx.Exec(ctx, `UPDATE room_members SET role = $3
			WHERE room_id = $1 AND participant_id = ANY($2) AND role <> $3`, room, ids, role); err != nil {
			return nil, err
		}
	}
	_, err = tx.Exec(ctx, `INSERT INTO read_markers AS m (room_id, participant_id, seq)
		SELECT $1::bigint, p, $2::bigint FROM unnest($3::text[]) p ORDER BY p
		ON CONFLICT (room_id, participant_id) DO UPDATE SET seq = greatest(m.seq, excluded.seq)`, room, joined-1, added)
	return added, err
}

// MemberChange is who is to be in a room from now on, and who not.
type MemberChange struct {
	Add, Remove []string
	// Role is given to all of Add, or when it is empty that of a member to those new.
	Role string
	// By is who does it, a participant. One that is blocked by, or blocks, any of Add is
	// refused.
	By string
	// Actor is the staff that does it, for the log.
	Actor string
}

// SetMembers changes who is in a room, and returns those who were not and those who are
// not any more.
func (s *Store) SetMembers(ctx context.Context, k RoomKey, c MemberChange) (added, removed []string, err error) {
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		added, removed = nil, nil
		room, head, direct, err := lockMembers(ctx, tx, k)
		if err != nil {
			return err
		}
		if direct > 0 && (len(c.Add) > 0 || direct == 2) {
			return refuse("forbidden", "the people of a conversation do not change")
		}
		if c.By != "" {
			if err := refuseBlocked(ctx, tx, k.Tenant, append([]string{c.By}, c.Add...), c.By); err != nil {
				return err
			}
		}
		if len(c.Add) > 0 {
			var n int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM room_members WHERE room_id = $1`, room).Scan(&n); err != nil {
				return err
			}
			if n+len(c.Add) > maxMembers {
				return refuse("too_large", "a room has %d members at most", maxMembers)
			}
			if added, err = join(ctx, tx, k.Tenant, room, head+1, c.Role, c.Add); err != nil {
				return err
			}
		}
		if len(c.Remove) > 0 {
			rows, err := tx.Query(ctx, `DELETE FROM room_members WHERE room_id = $1 AND participant_id = ANY($2)
				RETURNING participant_id`, room, c.Remove)
			if err != nil {
				return err
			}
			if removed, err = pgx.CollectRows(rows, pgx.RowTo[string]); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `DELETE FROM read_markers WHERE room_id = $1 AND participant_id = ANY($2)`, room, removed); err != nil {
				return err
			}
			// What they are to be told of the room.
			for _, sql := range []string{
				`DELETE FROM notices WHERE tenant = $1 AND room_id = $2 AND participant_id = ANY($3)`,
				`DELETE FROM digests WHERE tenant = $1 AND room_id = $2 AND participant_id = ANY($3)`,
				`DELETE FROM pushes p USING push_subscriptions v WHERE p.tenant = $1 AND p.room_id = $2
					AND v.id = p.subscription_id AND v.tenant = p.tenant AND v.participant_id = ANY($3)`,
				`DELETE FROM follows f USING rooms r WHERE r.id = $2 AND f.tenant = $1 AND f.board = r.board
					AND f.room = r.key AND f.participant_id = ANY($3)`,
			} {
				if _, err := tx.Exec(ctx, sql, k.Tenant, room, removed); err != nil {
					return err
				}
			}
		}
		if c.Actor == "" {
			return nil
		}
		detail := map[string]any{}
		if len(c.Add) > 0 {
			detail["add"] = c.Add
		}
		if len(c.Remove) > 0 {
			detail["remove"] = c.Remove
		}
		if c.Role != "" {
			detail["role"] = c.Role
		}
		return logStaff(ctx, tx, k.Tenant, StaffAction{Actor: c.Actor, Action: "set_members", Board: k.Board, Room: k.Room, Detail: detail})
	})
	s.ForgetMembers(append(slices.Clone(c.Add), c.Remove...))
	return added, removed, explain(err)
}

// refuseBlocked refuses when any two of the people block each other, or, with by, when one
// of them and by do.
func refuseBlocked(ctx context.Context, tx pgx.Tx, tenant string, people []string, by string) error {
	var blocked bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM blocks WHERE tenant = $1
		AND participant_id = ANY($2) AND blocked_id = ANY($2) AND ($3 = '' OR participant_id = $3 OR blocked_id = $3))`,
		tenant, people, by).Scan(&blocked)
	if err == nil && blocked {
		err = refuse("forbidden", "one of the people blocks another")
	}
	return err
}

// NewRoom is a member-only room that a participant makes.
type NewRoom struct {
	Title     string
	SinceJoin bool
	Members   []string
	// Max is how many rooms one participant owns.
	Max int
}

// CreateRoom makes a member-only room with an owner. The key must be one of nobody's.
func (s *Store) CreateRoom(ctx context.Context, k RoomKey, owner *session.Participant, n NewRoom) error {
	if err := s.ensureParticipant(ctx, k.Tenant, owner); err != nil {
		return err
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := refuseBlocked(ctx, tx, k.Tenant, append([]string{owner.ID}, n.Members...), owner.ID); err != nil {
			return err
		}
		var room int64
		err := tx.QueryRow(ctx, `
			INSERT INTO rooms (tenant, board, key, access, since_join, title)
			SELECT $1::text, $2::text, $3::text, 'members', $4::boolean, $5::text
			WHERE (SELECT count(*) FROM room_members m JOIN rooms r ON r.id = m.room_id
				WHERE m.participant_id = $6 AND m.role = 'owner' AND r.tenant = $1 AND r.board = $2) < $7
			RETURNING id`, k.Tenant, k.Board, k.Room, n.SinceJoin, n.Title, owner.ID, n.Max).Scan(&room)
		if errors.Is(err, pgx.ErrNoRows) {
			return refuse("too_large", "you own %d rooms already", n.Max)
		}
		if err != nil {
			return err
		}
		if _, err := join(ctx, tx, k.Tenant, room, 1, RoleMember, n.Members); err != nil {
			return err
		}
		_, err = join(ctx, tx, k.Tenant, room, 1, RoleOwner, []string{owner.ID})
		return err
	})
	s.ForgetRoom(k)
	return explain(err)
}

// SetTitle names a room.
func (s *Store) SetTitle(ctx context.Context, k RoomKey, title string) error {
	_, err := s.pool.Exec(ctx, `UPDATE rooms SET title = $4 WHERE tenant = $1 AND board = $2 AND key = $3`,
		k.Tenant, k.Board, k.Room, title)
	s.ForgetRoom(k)
	return explain(err)
}

// OpenDirect finds the conversation of some people, or begins it. People are all of
// them. By is the one who asks, or empty for staff. With shared each of the others has to
// be in a member-only room of the board with by.
func (s *Store) OpenDirect(ctx context.Context, k RoomKey, by *session.Participant, people []string, shared bool, actor string) (created bool, joined []string, err error) {
	asks := ""
	if by != nil {
		if err := s.ensureParticipant(ctx, k.Tenant, by); err != nil {
			return false, nil, err
		}
		asks = by.ID
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		created, joined = false, nil
		tag, err := tx.Exec(ctx, `
			INSERT INTO rooms (tenant, board, key, access, since_join, direct)
			VALUES ($1, $2, $3, 'members', true, $4) ON CONFLICT DO NOTHING`, k.Tenant, k.Board, k.Room, len(people))
		if err != nil {
			return err
		}
		created = tag.RowsAffected() == 1
		room, head, direct, err := lockMembers(ctx, tx, k)
		if err != nil {
			return err
		}
		if direct == 0 {
			return refuse("unavailable", "the name of the conversation is taken")
		}
		if created {
			if err := refuseBlocked(ctx, tx, k.Tenant, people, ""); err != nil {
				return err
			}
			if shared {
				if err := refuseStrangers(ctx, tx, k, asks, people); err != nil {
					return err
				}
			}
		}
		// Two people cannot leave, so one that is missing was erased and may be somebody again.
		// Of more, whoever left comes back by asking and not because another did.
		in := people
		if !created && len(people) > 2 && by != nil {
			in = []string{by.ID}
		}
		if joined, err = join(ctx, tx, k.Tenant, room, head+1, "", in); err != nil || actor == "" || !created {
			return err
		}
		return logStaff(ctx, tx, k.Tenant, StaffAction{
			Actor: actor, Action: "open_direct", Board: k.Board, Room: k.Room, Detail: map[string]any{"people": people},
		})
	})
	s.ForgetRoom(k)
	s.ForgetMembers(people)
	return created, joined, explain(err)
}

// refuseStrangers refuses when one of the people is in no member-only room with by.
func refuseStrangers(ctx context.Context, tx pgx.Tx, k RoomKey, by string, people []string) error {
	var known int
	err := tx.QueryRow(ctx, `
		SELECT count(DISTINCT o.participant_id) FROM room_members m
		JOIN rooms r ON r.id = m.room_id AND r.tenant = $1 AND r.board = $2 AND r.direct = 0
		JOIN room_members o ON o.room_id = m.room_id AND o.participant_id <> $3 AND o.participant_id = ANY($4)
		WHERE m.participant_id = $3`, k.Tenant, k.Board, by, people).Scan(&known)
	if err == nil && known < len(people)-1 {
		err = refuse("forbidden", "you are in no room with one of the people")
	}
	return err
}

// Block has a participant not hear from another, or hear again. It reports whether that
// changed anything.
func (s *Store) Block(ctx context.Context, tenant string, by *session.Participant, whom string, on bool) (bool, error) {
	sql, args := `DELETE FROM blocks WHERE tenant = $1 AND participant_id = $2 AND blocked_id = $3`, []any{tenant, by.ID, whom}
	if on {
		if err := s.ensureParticipant(ctx, tenant, by); err != nil {
			return false, err
		}
		var n int
		if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM blocks WHERE tenant = $1 AND participant_id = $2`, tenant, by.ID).Scan(&n); err != nil {
			return false, err
		}
		if n >= maxBlocks {
			return false, refuse("too_large", "you block %d already", maxBlocks)
		}
		sql = `INSERT INTO blocks (tenant, participant_id, blocked_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`
	}
	tag, err := s.pool.Exec(ctx, sql, args...)
	s.ForgetMembers([]string{by.ID, whom})
	return tag.RowsAffected() > 0, explain(err)
}

// Blocked is somebody whom a participant blocks.
type Blocked struct {
	ID   string    `json:"id"`
	Name *string   `json:"name"`
	At   time.Time `json:"at"`
}

// Blocks lists whom a participant blocks, by their ids.
func (s *Store) Blocks(ctx context.Context, tenant, participant, cursor string, limit int) ([]Blocked, string, error) {
	after := ""
	if cursor != "" {
		if err := decodeCursor(cursor, "blocks", &after); err != nil {
			return nil, "", err
		}
	}
	rows, err := s.pool.Query(ctx, `SELECT b.blocked_id, p.name, b.created_at FROM blocks b
		LEFT JOIN participants p ON p.tenant = b.tenant AND p.id = b.blocked_id
		WHERE b.tenant = $1 AND b.participant_id = $2 AND b.blocked_id > $3 ORDER BY b.blocked_id LIMIT $4`,
		tenant, participant, after, limit+1)
	if err != nil {
		return nil, "", explain(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (v Blocked, err error) {
		err = row.Scan(&v.ID, &v.Name, &v.At)
		v.At = v.At.UTC()
		return v, err
	})
	if err != nil {
		return nil, "", explain(err)
	}
	out, next := cut(out, limit, func(v Blocked) string { return encodeCursor("blocks", v.ID) })
	return out, next, nil
}

// DirectBoards lists the boards of a tenant that have conversations.
func (s *Store) DirectBoards(ctx context.Context, tenant string) ([]string, error) {
	rows, err := s.pool.Query(ctx, `SELECT DISTINCT board FROM rooms WHERE tenant = $1 AND access = 'members' AND direct > 0`, tenant)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// Reported reads the messages of a room that have open reports, with those around them,
// the oldest first.
func (s *Store) Reported(ctx context.Context, k RoomKey) ([]*Event, error) {
	rows, err := s.pool.Query(ctx, `
		WITH near AS MATERIALIZED (
			SELECT DISTINCT e.seq FROM reports p JOIN events e ON e.room_id = p.room_id AND e.id = p.event_id
			WHERE p.tenant = $1 AND p.room_id = `+roomID+` AND p.resolved_at IS NULL
		)
		SELECT `+eventColumns+` FROM events WHERE room_id = `+roomID+` AND EXISTS (
			SELECT 1 FROM near WHERE events.seq BETWEEN near.seq - $4::bigint AND near.seq + $4::bigint)
		ORDER BY seq LIMIT $5`, k.Tenant, k.Board, k.Room, reportedAround, maxReported)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanEvent)
}

// IsReported reports whether an event of a room has an open report.
func (s *Store) IsReported(ctx context.Context, k RoomKey, event string) (is bool, err error) {
	err = s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM reports
		WHERE tenant = $1 AND room_id = `+roomID+` AND event_id = $4 AND resolved_at IS NULL)`,
		k.Tenant, k.Board, k.Room, event).Scan(&is)
	return is, explain(err)
}
