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
	// MaxFollows is of one participant on a board, counted without a lock.
	MaxFollows = 1000
	// maxLooked is how many seqs before the head of a room are looked at for one notice
	// or digest. Of the messages that concern the participant 200 are counted.
	maxLooked = 20_000
	// digestItems is how many messages a digest has, and digestRooms how many rooms are
	// looked at for it.
	digestItems = 20
	digestRooms = 100
	// keptNotices is for how long it is remembered that somebody was told. It is longer
	// than any pause.
	keptNotices = "2 days"
)

// notifiable is a message that somebody may be told of. Whatever hides a message from
// readers has to be in it.
const notifiable = `e.type = 'm.message' AND NOT e.redacted AND NOT e.held AND e.extra -> 'silent' IS NULL`

// NotifyLevel is what a participant chose, or empty.
func (s *Store) NotifyLevel(ctx context.Context, tenant, board, participant string) (level directory.NotifyLevel, err error) {
	err = s.pool.QueryRow(ctx, `SELECT level FROM notify_prefs WHERE tenant = $1 AND participant_id = $2 AND board = $3`,
		tenant, participant, board).Scan(&level)
	if errors.Is(err, pgx.ErrNoRows) {
		err = nil
	}
	return level, err
}

// SetNotifyLevel writes down what a participant chose. Empty follows the board.
func (s *Store) SetNotifyLevel(ctx context.Context, tenant, board string, p *session.Participant, level directory.NotifyLevel) error {
	if level == "" {
		_, err := s.pool.Exec(ctx, `DELETE FROM notify_prefs WHERE tenant = $1 AND participant_id = $2 AND board = $3`,
			tenant, p.ID, board)
		return err
	}
	if err := s.ensureParticipant(ctx, tenant, p); err != nil {
		return err
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO notify_prefs (tenant, participant_id, board, level) VALUES ($1, $2, $3, $4)
		ON CONFLICT (tenant, participant_id, board) DO UPDATE SET level = excluded.level, updated_at = now()`,
		tenant, p.ID, board, string(level))
	return err
}

func (s *Store) Follows(ctx context.Context, k RoomKey, participant string) (following bool, err error) {
	err = s.pool.QueryRow(ctx, `SELECT following FROM follows
		WHERE tenant = $1 AND participant_id = $2 AND board = $3 AND room = $4`,
		k.Tenant, participant, k.Board, k.Room).Scan(&following)
	if errors.Is(err, pgx.ErrNoRows) {
		err = nil
	}
	return following, err
}

// Follow has a participant follow a room, or stop.
func (s *Store) Follow(ctx context.Context, k RoomKey, p *session.Participant, on bool) error {
	if on {
		var n int
		if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM follows
			WHERE tenant = $1 AND participant_id = $2 AND board = $3 AND room <> $4 AND following`,
			k.Tenant, p.ID, k.Board, k.Room).Scan(&n); err != nil {
			return explain(err)
		}
		if n >= MaxFollows {
			return refuse("too_large", "a participant follows %d rooms at most", MaxFollows)
		}
	}
	if err := s.ensureParticipant(ctx, k.Tenant, p); err != nil {
		return err
	}
	// Whoever stops following a room that they never followed has a row only if writing
	// there may make them a follower; it is not told apart.
	_, err := s.pool.Exec(ctx, `
		INSERT INTO follows AS f (tenant, participant_id, board, room, following) VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (tenant, participant_id, board, room)
		DO UPDATE SET following = excluded.following, updated_at = now() WHERE f.following <> excluded.following`,
		k.Tenant, p.ID, k.Board, k.Room, on)
	return explain(err)
}

// Followed is a room that somebody follows.
type Followed struct {
	Room  string    `json:"room"`
	Since time.Time `json:"since"`
}

func (s *Store) Followed(ctx context.Context, tenant, board, participant, cursor string, limit int) ([]Followed, string, error) {
	last := ""
	if cursor != "" {
		if err := decodeCursor(cursor, "follows", &last); err != nil {
			return nil, "", err
		}
	}
	rows, err := s.pool.Query(ctx, `SELECT room, updated_at FROM follows
		WHERE tenant = $1 AND participant_id = $2 AND board = $3 AND following AND room > $4 ORDER BY room LIMIT $5`,
		tenant, participant, board, last, limit+1)
	if err != nil {
		return nil, "", explain(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (v Followed, err error) {
		err = row.Scan(&v.Room, &v.Since)
		v.Since = v.Since.UTC()
		return v, err
	})
	if err != nil {
		return nil, "", explain(err)
	}
	out, next := cut(out, limit, func(v Followed) string { return encodeCursor("follows", v.Room) })
	return out, next, nil
}

// NoteMessages has whom the messages of a room between two seqs concern told of them
// some time after. Whoever cannot be reached is left out: they have no browser, and
// hook says whether a webhook would hear of a user of the site. With digest, mentions
// and replies are put down for the next one.
func (s *Store) NoteMessages(ctx context.Context, k RoomKey, from, to int64, n *directory.Notifications, hook, digest bool) error {
	_, err := s.pool.Exec(ctx, `
		WITH r AS (
			SELECT id, direct > 0 AS talk FROM rooms WHERE tenant = $1 AND board = $2 AND key = $3
		), m AS (
			SELECT e.room_id, e.seq, e.sender_id, e.sender_kind, e.mentions, e.reply_to, e.thread FROM events e JOIN r ON e.room_id = r.id
			WHERE e.seq BETWEEN $4 AND $5 AND `+notifiable+`
		), joined AS (
			INSERT INTO follows (tenant, participant_id, board, room, following)
			SELECT DISTINCT $1, sender_id, $2, $3, true FROM m WHERE $6 AND sender_kind IN ('anon', 'user')
			ON CONFLICT DO NOTHING
		), who AS (
			SELECT p, seq, true AS direct FROM (
				SELECT unnest(mentions) AS p, seq, sender_id FROM m
				UNION ALL
				SELECT o.sender_id, m.seq, m.sender_id FROM m
				JOIN events o ON o.room_id = m.room_id AND o.id IN (m.reply_to, m.thread)
				UNION ALL
				SELECT vm.participant_id, m.seq, m.sender_id FROM m
				JOIN r ON r.talk JOIN room_members vm ON vm.room_id = m.room_id
			) d WHERE p <> sender_id
			UNION ALL
			SELECT f.participant_id, x.seq, false FROM follows f
			CROSS JOIN LATERAL (SELECT min(seq) AS seq FROM m WHERE m.sender_id <> f.participant_id) x
			WHERE f.tenant = $1 AND f.board = $2 AND f.room = $3 AND f.following AND x.seq IS NOT NULL
		), wanted AS (
			SELECT p, min(seq) AS seq, min(seq) FILTER (WHERE direct) AS direct FROM who
			LEFT JOIN notify_prefs n ON n.tenant = $1 AND n.participant_id = p AND n.board = $2
			WHERE CASE coalesce(n.level, $7) WHEN 'all' THEN true WHEN 'mentions' THEN direct ELSE false END
			GROUP BY p
		), known AS (
			SELECT w.*, EXISTS (SELECT 1 FROM participants
				WHERE tenant = $1 AND id = w.p AND kind = 'user') AS vouched
			FROM wanted w
		), digested AS (
			INSERT INTO digests (tenant, board, participant_id, room_id, from_seq)
			SELECT $1, $2, p, r.id, direct FROM known, r WHERE $8 AND vouched AND direct IS NOT NULL
			ON CONFLICT DO NOTHING
		)
		INSERT INTO notices AS n (tenant, board, participant_id, room_id, from_seq, due_at)
		SELECT $1, $2, p, r.id, seq, now() + make_interval(secs => $9) FROM known, r
		WHERE $10 AND vouched OR EXISTS (
			SELECT 1 FROM push_subscriptions WHERE tenant = $1 AND participant_id = p AND board = $2)
		ORDER BY p
		ON CONFLICT (room_id, participant_id) DO UPDATE SET updated_at = now(),
			from_seq = greatest(excluded.from_seq, n.seen_seq + 1),
			-- The pause ends early for who read what they were told of.
			due_at = greatest(excluded.due_at, CASE WHEN NOT EXISTS (SELECT 1 FROM read_markers
				WHERE room_id = n.room_id AND participant_id = n.participant_id AND seq >= n.seen_seq)
				THEN n.sent_at + make_interval(secs => $11) END)
			WHERE n.due_at IS NULL`,
		k.Tenant, k.Board, k.Room, from, to, n.AutoFollow, string(n.Level), digest, n.Window.Seconds(), hook, n.Pause.Seconds())
	return explain(err)
}

// DueNotice names a participant who is to be told of a room.
type DueNotice struct {
	Key         RoomKey
	Participant string

	room int64
}

// DueNotices finds notices of all tenants whose time has come. It takes none, so another
// process may find the same.
func (s *Store) DueNotices(ctx context.Context, limit int) ([]DueNotice, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT n.tenant, n.board, r.key, n.participant_id, n.room_id FROM notices n JOIN rooms r ON r.id = n.room_id
		WHERE n.due_at <= now() ORDER BY n.due_at LIMIT $1`, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (d DueNotice, err error) {
		err = row.Scan(&d.Key.Tenant, &d.Key.Board, &d.Key.Room, &d.Participant, &d.room)
		return d, err
	})
}

// DropNotice forgets what waits for a participant about a room.
func (s *Store) DropNotice(ctx context.Context, d DueNotice) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE notices n SET due_at = NULL, updated_at = now(), seen_seq = (SELECT head_seq FROM rooms WHERE id = n.room_id)
		WHERE room_id = $1 AND participant_id = $2 AND tenant = $3 AND due_at <= now()`, d.room, d.Participant, d.Key.Tenant)
	return err
}

// PutOffNotice has it looked at later.
func (s *Store) PutOffNotice(ctx context.Context, d DueNotice, by time.Duration) error {
	_, err := s.pool.Exec(ctx, `UPDATE notices SET due_at = now() + make_interval(secs => $4)
		WHERE room_id = $1 AND participant_id = $2 AND tenant = $3 AND due_at <= now()`,
		d.room, d.Participant, d.Key.Tenant, by.Seconds())
	return err
}

// Notified is a participant as the site knows it.
type Notified struct {
	ID string `json:"id"`
	// User is the site's own id, or empty when it has none.
	User string `json:"user"`
	Name string `json:"name"`
}

// placeKind says of a room for members that it is one, and of a conversation.
type placeKind struct {
	Private bool `json:"private,omitempty"`
	Direct  bool `json:"direct,omitempty"`
}

// Missed is what a participant is told of a room.
type Missed struct {
	Key RoomKey `json:"-"`
	placeKind
	Participant Notified `json:"participant"`
	// Reason is the strongest there is: mention, reply, direct or follow.
	Reason string `json:"reason"`
	Count  int    `json:"count"`
	// Text is how the message begins, without its markup. Whoever composes sets it.
	Text string `json:"text"`
	// Event is the latest message with that reason.
	Event *Event `json:"event"`
}

// What became of a notice.
const (
	NoticeSent = "sent"
	// NoticeNothing is that what there was is read, gone, or not wanted any more.
	NoticeNothing = "nothing"
	NoticeCapped  = "capped"
	// NoticeTaken is that another process has it.
	NoticeTaken = "taken"
)

// missed reads what a participant missed of a room, of the strongest reason first and
// the latest first within one. Its arguments: the room, the participant, the tenant, the
// board, the name of the room, the level of the board, from and to which seq, and the access
// of rooms of the board that do not say. Of a room for members there is nothing for others.
const missed = `
	WITH me AS (
		SELECT coalesce((SELECT level FROM notify_prefs WHERE tenant = $3 AND participant_id = $2 AND board = $4), $6) AS level,
			coalesce((SELECT following FROM follows WHERE tenant = $3 AND participant_id = $2 AND board = $4 AND room = $5), false) AS following,
			coalesce((SELECT seq FROM read_markers WHERE room_id = $1 AND participant_id = $2), 0) AS read
	), found AS (
		SELECT e.*, CASE WHEN $2 = ANY(e.mentions) THEN 1
			WHEN EXISTS (SELECT 1 FROM events o
				WHERE o.room_id = $1 AND o.id IN (e.reply_to, e.thread) AND o.sender_id = $2) THEN 2
			WHEN v.direct > 0 THEN 3
			WHEN me.following AND me.level = 'all' THEN 4 END AS reason
		FROM events e, me, rooms v WHERE v.id = $1 AND e.room_id = $1 AND e.seq > me.read AND e.seq BETWEEN $7 AND $8 AND e.sender_id <> $2
			AND me.level <> 'off' AND ` + notifiable + `
			AND (coalesce(v.access, $9) = 'open' OR EXISTS (SELECT 1 FROM room_members vm
				WHERE vm.room_id = $1 AND vm.participant_id = $2 AND (NOT v.since_join OR vm.joined_seq <= e.seq)))
	), counted AS (
		SELECT * FROM found WHERE reason IS NOT NULL ORDER BY reason = 4, seq DESC LIMIT 200
	)
	SELECT (count(*) OVER ())::integer, reason, ` + eventColumns + ` FROM counted events `

var reasons = [...]string{1: "mention", 2: "reply", 3: "direct", 4: "follow"}

// SendNotice takes a notice that is due, and queues what it has for the browsers of the
// participant and for the webhooks. compose makes the push message.
func (s *Store) SendNotice(ctx context.Context, d DueNotice, n *directory.Notifications, access directory.RoomAccess, hooks []int64,
	kind string, compose func(*Missed) (push, hook []byte, err error)) (result string, err error) {
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// Whoever notes more of the room for them waits for this lock, and finds that
		// nothing is due.
		var from, head int64
		err := tx.QueryRow(ctx, `
			SELECT n.from_seq, r.head_seq FROM notices n JOIN rooms r ON r.id = n.room_id
			WHERE n.room_id = $1 AND n.participant_id = $2 AND n.tenant = $3 AND n.due_at <= now()
			FOR UPDATE OF n SKIP LOCKED`, d.room, d.Participant, d.Key.Tenant).Scan(&from, &head)
		if errors.Is(err, pgx.ErrNoRows) {
			result = NoticeTaken
			return nil
		}
		if err != nil {
			return err
		}
		result, err = s.sendNotice(ctx, tx, d, from, head, n, access, hooks, kind, compose)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE notices SET due_at = NULL, seen_seq = $3, updated_at = now(),
			sent_at = CASE WHEN $4 THEN now() ELSE sent_at END WHERE room_id = $1 AND participant_id = $2`,
			d.room, d.Participant, head, result == NoticeSent)
		return err
	})
	return result, err
}

func (s *Store) sendNotice(ctx context.Context, tx pgx.Tx, d DueNotice, from, head int64, n *directory.Notifications,
	access directory.RoomAccess, hooks []int64, kind string, compose func(*Missed) (push, hook []byte, err error)) (string, error) {
	v := Missed{Key: d.Key}
	rows, err := tx.Query(ctx, missed+`ORDER BY reason, seq DESC LIMIT 1`,
		d.room, d.Participant, d.Key.Tenant, d.Key.Board, d.Key.Room, string(n.Level), max(from, head-maxLooked), head, string(access))
	if err != nil {
		return "", err
	}
	v.Event, err = pgx.CollectExactlyOneRow(rows, func(row pgx.CollectableRow) (*Event, error) {
		var reason int
		e, err := scanEventAfter(row, &v.Count, &reason)
		v.Reason = reasons[reason]
		return e, err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return NoticeNothing, nil
	}
	if err != nil {
		return "", err
	}
	if err := tx.QueryRow(ctx, `SELECT coalesce(access, $2) = 'members', direct > 0 FROM rooms WHERE id = $1`,
		d.room, string(access)).Scan(&v.Private, &v.placeKind.Direct); err != nil {
		return "", err
	}
	if v.Participant, err = notified(ctx, tx, d.Key.Tenant, d.Participant); err != nil {
		return "", err
	}
	if v.Participant.User == "" {
		hooks = nil
	}
	var browsers []int64
	rows, err = tx.Query(ctx, `SELECT id FROM push_subscriptions WHERE tenant = $1 AND participant_id = $2 AND board = $3`,
		d.Key.Tenant, d.Participant, d.Key.Board)
	if err != nil {
		return "", err
	}
	if browsers, err = pgx.CollectRows(rows, pgx.RowTo[int64]); err != nil {
		return "", err
	}
	if len(browsers) == 0 && len(hooks) == 0 {
		return NoticeNothing, nil
	}
	tag, err := tx.Exec(ctx, `
		INSERT INTO notify_days AS c (tenant, participant_id, board, day, sent)
		VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC')::date, 1)
		ON CONFLICT (tenant, participant_id, board, day) DO UPDATE SET sent = c.sent + 1 WHERE c.sent < $4`,
		d.Key.Tenant, d.Participant, d.Key.Board, n.Daily)
	if err != nil {
		return "", err
	}
	if tag.RowsAffected() == 0 {
		return NoticeCapped, nil
	}
	push, hook, err := compose(&v)
	if err != nil {
		return "", err
	}
	if len(browsers) > 0 {
		if _, err := tx.Exec(ctx, `
			INSERT INTO pushes (tenant, subscription_id, room_id, seq, payload)
			SELECT $1, unnest($2::bigint[]), $3, $4, $5`, d.Key.Tenant, browsers, d.room, v.Event.Seq, push); err != nil {
			return "", err
		}
	}
	if len(hooks) > 0 {
		if err := enqueue(ctx, tx, d.Key.Tenant, hooks, Notice{Kind: kind, Board: d.Key.Board, Room: d.Key.Room, Data: hook}); err != nil {
			return "", err
		}
	}
	return NoticeSent, nil
}

func notified(ctx context.Context, tx pgx.Tx, tenant, participant string) (Notified, error) {
	v := Notified{ID: participant}
	err := tx.QueryRow(ctx, `SELECT CASE WHEN kind = 'user' THEN subject ELSE '' END, name FROM participants
		WHERE tenant = $1 AND id = $2`, tenant, participant).Scan(&v.User, &v.Name)
	if errors.Is(err, pgx.ErrNoRows) {
		err = nil
	}
	return v, err
}

// DigestItem is a message in a digest.
type DigestItem struct {
	Room string `json:"room"`
	placeKind
	Reason string `json:"reason"`
	Text   string `json:"text"`
	Event  *Event `json:"event"`
}

// Digest is what a user of the site did not read of what was said to them.
type Digest struct {
	Participant Notified     `json:"participant"`
	Count       int          `json:"count"`
	Items       []DigestItem `json:"items"`
}

// LockDigests is as [Store.LockSweep], for who makes digests.
func (s *Store) LockDigests(ctx context.Context) (unlock func(), err error) {
	return s.lockAlone(ctx, digestLock, false)
}

const digestLock = 0x64696765 // "dige"

// BoardOf is a board of a tenant.
type BoardOf struct{ Tenant, Board string }

// DigestBoards lists the boards with something for a digest.
func (s *Store) DigestBoards(ctx context.Context) ([]BoardOf, error) {
	rows, err := s.pool.Query(ctx, `SELECT DISTINCT tenant, board FROM digests ORDER BY tenant, board`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[BoardOf])
}

// DropDigests forgets what a board has for digests from before a time.
func (s *Store) DropDigests(ctx context.Context, b BoardOf, before time.Time) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM digests WHERE tenant = $1 AND board = $2 AND created_at < $3`, b.Tenant, b.Board, before)
	return err
}

// DigestFor lists participants of a board with something for a digest from before a
// time.
func (s *Store) DigestFor(ctx context.Context, b BoardOf, before time.Time, limit int) ([]string, error) {
	rows, err := s.pool.Query(ctx, `SELECT DISTINCT participant_id FROM digests
		WHERE tenant = $1 AND board = $2 AND created_at < $3 LIMIT $4`, b.Tenant, b.Board, before, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// SendDigest takes what there is for the digest of a participant, and queues the digest
// for the webhooks when something of it is unread. Rooms are left out that skip says.
func (s *Store) SendDigest(ctx context.Context, b BoardOf, participant string, level directory.NotifyLevel, access directory.RoomAccess, hooks []int64,
	kind string, skip func(room string) bool, compose func(*Digest) ([]byte, error)) (sent bool, err error) {
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		sent = false
		rows, err := tx.Query(ctx, `
			WITH gone AS (
				DELETE FROM digests WHERE tenant = $1 AND participant_id = $2 AND board = $3 RETURNING room_id, from_seq
			)
			SELECT r.id, r.key, gone.from_seq, r.head_seq, coalesce(r.access, $5) = 'members', r.direct > 0 FROM gone JOIN rooms r ON r.id = gone.room_id
			ORDER BY r.updated_at DESC LIMIT $4`, b.Tenant, participant, b.Board, digestRooms, string(access))
		if err != nil {
			return err
		}
		type place struct {
			ID         int64
			Key        string
			From, Head int64
			Private    bool
			Direct     bool
		}
		places, err := pgx.CollectRows(rows, pgx.RowToStructByPos[place])
		if err != nil {
			return err
		}
		d := Digest{Items: []DigestItem{}}
		for _, p := range places {
			if skip(p.Key) {
				continue
			}
			rows, err := tx.Query(ctx, missed+`WHERE reason < 4 ORDER BY seq DESC LIMIT $10`,
				p.ID, participant, b.Tenant, b.Board, p.Key, string(level), max(p.From, p.Head-maxLooked), p.Head, string(access), digestItems)
			if err != nil {
				return err
			}
			n := 0
			items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (v DigestItem, err error) {
				var reason int
				v.Event, err = scanEventAfter(row, &n, &reason)
				v.Room, v.Reason, v.placeKind = p.Key, reasons[reason], placeKind{p.Private, p.Direct}
				return v, err
			})
			if err != nil {
				return err
			}
			d.Count, d.Items = d.Count+n, append(d.Items, items...)
		}
		if d.Count == 0 {
			return nil
		}
		slices.SortStableFunc(d.Items, func(a, b DigestItem) int { return b.Event.TS.Compare(a.Event.TS) })
		d.Items = d.Items[:min(len(d.Items), digestItems)]
		if d.Participant, err = notified(ctx, tx, b.Tenant, participant); err != nil || d.Participant.User == "" {
			return err
		}
		raw, err := compose(&d)
		if err != nil {
			return err
		}
		sent = true
		return enqueue(ctx, tx, b.Tenant, hooks, Notice{Kind: kind, Board: b.Board, Data: raw})
	})
	return sent, err
}

func (s *Store) tidyNotices(ctx context.Context) error {
	var errs []error
	for _, sql := range []string{
		`DELETE FROM notices WHERE due_at IS NULL AND updated_at < now() - interval '` + keptNotices + `'`,
		`DELETE FROM notify_days WHERE day < (now() AT TIME ZONE 'UTC')::date - 1`,
		`DELETE FROM digests WHERE created_at < now() - interval '3 days'`,
		`DELETE FROM pushes WHERE created_at < now() - interval '` + keptPushes + `'`,
		deadSubscriptions,
	} {
		_, err := s.pool.Exec(ctx, sql)
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}
