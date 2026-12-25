package store

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/lesomnus/flux/msg/session"
)

const (
	// StatsKept is for how many days analytics are kept.
	StatsKept = 400
	// StatsTop is how many rooms and writers of a board are kept of a day that is over.
	StatsTop = 50

	statsLock = 0x73746174 // "stat"

	// statsMarks is how many rows of another table one [Store.CountMatters] takes.
	statsMarks = 50_000
	// statsTrims is how many days of boards one [Store.TrimStats] looks at.
	statsTrims = 200
	// statsSettled is the age at which a row with a lower id is not to come any more:
	// longer than a write may take.
	statsSettled = "15 seconds"
)

// LockStats is [Store.LockSweep] for whoever fills the analytics in.
func (s *Store) LockStats(ctx context.Context, wait bool) (unlock func(), err error) {
	return s.lockAlone(ctx, statsLock, wait)
}

// StatsRange is what is to be counted of the log of a room: after From, up to To.
type StatsRange struct {
	Room     int64
	From, To int64
	// known says that there is a cursor.
	known  bool
	cursor int64
}

// StatsBehind finds the rooms of every tenant, among the next after the given one, that
// have something to count. missed is how many seqs retention removed before that. The
// next call goes on from last, which is 0 when there are no more rooms.
func (s *Store) StatsBehind(ctx context.Context, after int64, limit int) (behind []StatsRange, missed, last int64, err error) {
	rows, err := s.pool.Query(ctx, `
		WITH page AS MATERIALIZED (
			SELECT id, floor_seq, head_seq FROM rooms WHERE id > $1 ORDER BY id LIMIT $2
		), behind AS (
			SELECT p.*, c.seq FROM page p LEFT JOIN stats_cursors c ON c.room_id = p.id
			WHERE p.head_seq > coalesce(c.seq, 0)
		)
		SELECT n.count, coalesce(n.last, 0), b.id, b.floor_seq, b.head_seq, b.seq
		FROM (SELECT count(*), max(id) AS last FROM page) n LEFT JOIN behind b ON true ORDER BY b.id`, after, limit)
	if err != nil {
		return nil, 0, 0, err
	}
	var (
		seen                  int
		room, floor, head, at *int64
	)
	if _, err = pgx.ForEachRow(rows, []any{&seen, &last, &room, &floor, &head, &at}, func() error {
		if room == nil {
			return nil
		}
		r := StatsRange{Room: *room, To: *head}
		if at != nil {
			r.known, r.cursor = true, *at
		}
		r.From = max(r.cursor, *floor-1)
		missed += r.From - r.cursor
		behind = append(behind, r)
		return nil
	}); err != nil {
		return nil, 0, 0, err
	}
	if seen < limit {
		last = 0
	}
	return behind, missed, last, nil
}

// Split cuts what is over n seqs off, to be counted after the first part.
func (r StatsRange) Split(n int64) (first StatsRange, rest *StatsRange) {
	if r.To-r.From <= n {
		return r, nil
	}
	first = r
	first.To = r.From + n
	return first, &StatsRange{Room: r.Room, From: first.To, To: r.To, known: true, cursor: first.To}
}

type statsKey struct {
	tenant, board string
	day           string
}

// compare is the order in which rows are written.
func (k statsKey) compare(o statsKey) int {
	return slices.Compare([]string{k.tenant, k.board, k.day}, []string{o.tenant, o.board, o.day})
}

type statsRoomKey struct {
	statsKey
	room int64
}

type statsWriterKey struct {
	statsKey
	participant string
}

type statsWriter struct {
	identified bool
	messages   int64
}

// statsTally is what a few thousand events come to.
type statsTally struct {
	days    map[statsKey]*StatsDay
	hours   map[statsKey]*[24]int64
	rooms   map[statsRoomKey]*[2]int64 // messages and reactions
	writers map[statsWriterKey]*statsWriter
}

func at[K comparable, V any](m map[K]*V, k K) *V {
	v := m[k]
	if v == nil {
		v = new(V)
		m[k] = v
	}
	return v
}

type statsEvent struct {
	tenant, board string
	room          int64
	ts            time.Time
	typ           string
	direct        bool // in a conversation
	reply, poll   bool
	sender        string
	kind          session.Kind
	quiet         bool    // a redaction that is none of a message, or since its time came
	target        *string // who wrote what is redacted
	files, bytes  int64
}

func (t *statsTally) add(e *statsEvent) {
	ts := e.ts.UTC()
	day := ts.Format(time.DateOnly)
	for _, board := range [...]string{e.board, ""} {
		k := statsKey{e.tenant, board, day}
		d := at(t.days, k)
		switch e.typ {
		case TypeMessage:
			d.Messages++
			d.Files += e.files
			d.FileBytes += e.bytes
			at(t.hours, k)[ts.Hour()]++
			if e.reply {
				d.Replies++
			}
			if e.kind == session.KindAnon {
				d.AnonymousMessages++
			}
			if e.poll {
				d.Polls++
			}
			// Nobody can tell apart those who were erased, and the site is nobody.
			if (e.kind == session.KindUser || e.kind == session.KindAnon) && e.sender != erased {
				w := at(t.writers, statsWriterKey{k, e.sender})
				w.identified = e.kind == session.KindUser
				// Who only wrote in conversations is among the people, with no messages.
				if !e.direct {
					w.messages++
				}
			}
		case TypeReaction:
			d.Reactions++
		case TypeVote:
			d.Votes++
		case TypeRedaction:
			switch {
			case e.quiet:
			case e.target == nil && e.kind == session.KindStaff, e.target != nil && *e.target != erased && *e.target != e.sender:
				d.Removed++
			default:
				d.Withdrawn++
			}
		}
	}
	if !e.direct && (e.typ == TypeMessage || e.typ == TypeReaction) {
		r := at(t.rooms, statsRoomKey{statsKey{e.tenant, e.board, day}, e.room})
		if e.typ == TypeMessage {
			r[0]++
		} else {
			r[1]++
		}
	}
}

// CountStats counts ranges that [Store.StatsBehind] found, all of them or none. One that
// was counted meanwhile, or whose room is gone, is left out.
func (s *Store) CountStats(ctx context.Context, ranges []StatsRange) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var fresh, ids, from, to []int64
		want := map[int64]StatsRange{}
		for _, r := range ranges {
			want[r.Room] = r
			ids = append(ids, r.Room)
			if !r.known {
				fresh = append(fresh, r.Room)
			}
		}
		if len(fresh) > 0 {
			if _, err := tx.Exec(ctx, `INSERT INTO stats_cursors (room_id, seq)
				SELECT id, 0 FROM rooms WHERE id = ANY($1) ORDER BY id FOR KEY SHARE
				ON CONFLICT DO NOTHING`, fresh); err != nil {
				return err
			}
		}
		// Whoever lost the lock on the job without noticing finds the cursor moved here.
		rows, err := tx.Query(ctx, `SELECT room_id, seq FROM stats_cursors WHERE room_id = ANY($1) ORDER BY room_id FOR UPDATE`, ids)
		if err != nil {
			return err
		}
		ids = nil
		var room, seq int64
		if _, err := pgx.ForEachRow(rows, []any{&room, &seq}, func() error {
			if r := want[room]; r.cursor == seq {
				ids, from, to = append(ids, room), append(from, r.From), append(to, r.To)
			}
			return nil
		}); err != nil {
			return err
		}

		rows, err = tx.Query(ctx, `
			SELECT r.tenant, r.board, r.id, r.direct > 0, e.ts, e.type, e.thread IS NOT NULL, coalesce(e.extra ? 'poll', false), e.sender_id, e.sender_kind,
				e.relates_to IS NOT NULL OR coalesce(t.type = 'm.vote', false)
					OR (e.type = 'm.redaction' AND e.sender_kind = 'staff' AND coalesce(e.content ->> 'reason' = 'expired', false)),
				t.sender_id, coalesce(f.count, 0), coalesce(f.bytes, 0)
			FROM unnest($1::bigint[], $2::bigint[], $3::bigint[]) AS w (room_id, after, upto)
			JOIN rooms r ON r.id = w.room_id
			JOIN events e ON e.room_id = w.room_id AND e.seq > w.after AND e.seq <= w.upto
			LEFT JOIN events t ON e.type = 'm.redaction' AND t.room_id = e.room_id AND t.id = e.target
			LEFT JOIN LATERAL (
				SELECT count(*), sum((v ->> 'size')::bigint)::bigint AS bytes FROM json_array_elements(e.files) v
			) f ON e.files IS NOT NULL
			WHERE e.type IN ('m.message', 'm.reaction', 'm.vote', 'm.redaction') AND e.ts >= now() - make_interval(days => $4)`,
			ids, from, to, StatsKept)
		if err != nil {
			return err
		}
		t := statsTally{
			map[statsKey]*StatsDay{}, map[statsKey]*[24]int64{}, map[statsRoomKey]*[2]int64{}, map[statsWriterKey]*statsWriter{},
		}
		var e statsEvent
		if _, err := pgx.ForEachRow(rows, []any{
			&e.tenant, &e.board, &e.room, &e.direct, &e.ts, &e.typ, &e.reply, &e.poll, &e.sender, &e.kind, &e.quiet, &e.target, &e.files, &e.bytes,
		}, func() error {
			t.add(&e)
			return nil
		}); err != nil {
			return err
		}
		if err := t.write(ctx, tx); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE stats_cursors c SET seq = w.upto
			FROM unnest($1::bigint[], $2::bigint[]) AS w (room_id, upto) WHERE c.room_id = w.room_id`, ids, to)
		return err
	})
}

// statsColumns are the parts of keys, for unnest.
type statsColumns struct{ tenant, board, day []string }

func (c *statsColumns) add(k statsKey) {
	c.tenant, c.board, c.day = append(c.tenant, k.tenant), append(c.board, k.board), append(c.day, k.day)
}

func (t *statsTally) write(ctx context.Context, tx pgx.Tx) error {
	if len(t.writers) > 0 {
		var (
			c          statsColumns
			who        []string
			identified []bool
			messages   []int64
		)
		for k, w := range t.writers {
			c.add(k.statsKey)
			who, identified, messages = append(who, k.participant), append(identified, w.identified), append(messages, w.messages)
		}
		// A row that the statement inserted has no xmax: it is somebody not counted that day.
		rows, err := tx.Query(ctx, `
			WITH put AS (
				INSERT INTO stats_writers AS w (tenant, board, day, participant_id, identified, messages)
				SELECT tenant, board, day::date, who, identified, messages
				FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::boolean[], $6::bigint[])
					AS v (tenant, board, day, who, identified, messages)
				ORDER BY 1, 2, 3, 4
				ON CONFLICT (tenant, board, day, participant_id) DO UPDATE SET messages = w.messages + excluded.messages
				RETURNING tenant, board, day, participant_id, identified, xmax = 0 AS fresh
			)
			SELECT put.tenant, put.board, put.day::text,
				count(*) FILTER (WHERE identified), count(*) FILTER (WHERE NOT identified),
				count(*) FILTER (WHERE identified AND first), count(*) FILTER (WHERE NOT identified AND first)
			FROM put CROSS JOIN LATERAL (SELECT EXISTS (
				SELECT 1 FROM participants p WHERE p.tenant = put.tenant AND p.id = put.participant_id
					AND (p.first_seen AT TIME ZONE 'UTC')::date = put.day) AS first) f
			WHERE fresh GROUP BY 1, 2, 3`, c.tenant, c.board, c.day, who, identified, messages)
		if err != nil {
			return err
		}
		var (
			k                               statsKey
			users, anon, newUsers, newAnons int64
		)
		if _, err := pgx.ForEachRow(rows, []any{&k.tenant, &k.board, &k.day, &users, &anon, &newUsers, &newAnons}, func() error {
			d := at(t.days, k)
			d.Users, d.Anonymous, d.NewUsers, d.NewAnonymous = users, anon, newUsers, newAnons
			return nil
		}); err != nil {
			return err
		}
	}

	var (
		c                   statsColumns
		rooms               []int64
		messages, reactions []int64
	)
	for k, n := range t.rooms {
		c.add(k.statsKey)
		rooms, messages, reactions = append(rooms, k.room), append(messages, n[0]), append(reactions, n[1])
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO stats_rooms AS s (tenant, board, day, room_id, messages, reactions)
		SELECT tenant, board, day::date, room, messages, reactions
		FROM unnest($1::text[], $2::text[], $3::text[], $4::bigint[], $5::bigint[], $6::bigint[])
			AS v (tenant, board, day, room, messages, reactions)
		ON CONFLICT (tenant, board, day, room_id) DO UPDATE
			SET messages = s.messages + excluded.messages, reactions = s.reactions + excluded.reactions`,
		c.tenant, c.board, c.day, rooms, messages, reactions); err != nil {
		return err
	}

	batch := &pgx.Batch{}
	keys := make([]statsKey, 0, len(t.days))
	for k := range t.days {
		keys = append(keys, k)
	}
	slices.SortFunc(keys, statsKey.compare)
	for _, k := range keys {
		d, hours := t.days[k], at(t.hours, k)
		batch.Queue(`
			INSERT INTO stats_days AS d (tenant, board, day, messages, anonymous_messages, replies, reactions, polls, votes, files, file_bytes,
				users, anonymous, new_users, new_anonymous, removed, withdrawn, hours)
			VALUES ($1, $2, $3::text::date, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
			ON CONFLICT (tenant, board, day) DO UPDATE SET
				messages = d.messages + excluded.messages,
				anonymous_messages = d.anonymous_messages + excluded.anonymous_messages,
				replies = d.replies + excluded.replies, reactions = d.reactions + excluded.reactions,
				polls = d.polls + excluded.polls, votes = d.votes + excluded.votes,
				files = d.files + excluded.files, file_bytes = d.file_bytes + excluded.file_bytes,
				users = d.users + excluded.users, anonymous = d.anonymous + excluded.anonymous,
				new_users = d.new_users + excluded.new_users, new_anonymous = d.new_anonymous + excluded.new_anonymous,
				removed = d.removed + excluded.removed, withdrawn = d.withdrawn + excluded.withdrawn,
				hours = ARRAY(SELECT a + b FROM unnest(d.hours, excluded.hours) WITH ORDINALITY AS u (a, b, n) ORDER BY n),
				updated_at = now(), trimmed = false`,
			k.tenant, k.board, k.day, d.Messages, d.AnonymousMessages, d.Replies, d.Reactions, d.Polls, d.Votes, d.Files, d.FileBytes,
			d.Users, d.Anonymous, d.NewUsers, d.NewAnonymous, d.Removed, d.Withdrawn, hours[:])
	}
	return tx.SendBatch(ctx, batch).Close()
}

// CountMatters counts what came to staff since the last time and what they decided. It
// reports whether there is more.
func (s *Store) CountMatters(ctx context.Context) (more bool, err error) {
	for _, m := range []struct{ table, at, where, columns, counts string }{
		{`held`, `created_at`, `cause <> '` + CauseShadow + `'`, `held`, `count(*)`},
		{`reports`, `created_at`, `true`, `reported`, `count(*)`},
		{`staff_log`, `at`, `board <> '' AND action IN ('approve', 'reject', 'dismiss')`, `approved, rejected, dismissed`,
			`count(*) FILTER (WHERE action = 'approve'), count(*) FILTER (WHERE action = 'reject'), count(*) FILTER (WHERE action = 'dismiss')`},
	} {
		err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `INSERT INTO stats_marks (name) VALUES ($1) ON CONFLICT DO NOTHING`, m.table); err != nil {
				return err
			}
			var after, upto, seen int64
			if err := tx.QueryRow(ctx, `SELECT id FROM stats_marks WHERE name = $1 FOR UPDATE`, m.table).Scan(&after); err != nil {
				return err
			}
			if err := tx.QueryRow(ctx, `
				SELECT coalesce(max(id) FILTER (WHERE settled), $1), count(*) FROM (
					SELECT id, bool_and(`+m.at+` < now() - interval '`+statsSettled+`') OVER (ORDER BY id) AS settled
					FROM `+m.table+` WHERE id > $1 ORDER BY id LIMIT $2) v`, after, statsMarks).Scan(&upto, &seen); err != nil {
				return err
			}
			if upto == after {
				return nil
			}
			more = more || seen == statsMarks
			var set []string
			for c := range strings.SplitSeq(m.columns, ", ") {
				set = append(set, c+` = d.`+c+` + excluded.`+c)
			}
			if _, err := tx.Exec(ctx, `
				INSERT INTO stats_days AS d (tenant, board, day, `+m.columns+`)
				SELECT tenant, coalesce(board, ''), day, `+m.counts+` FROM (
					SELECT *, (`+m.at+` AT TIME ZONE 'UTC')::date AS day FROM `+m.table+`
					WHERE id > $1 AND id <= $2 AND `+m.where+` AND `+m.at+` >= now() - make_interval(days => $3)
				) v GROUP BY GROUPING SETS ((tenant, board, day), (tenant, day))
				ON CONFLICT (tenant, board, day) DO UPDATE SET `+strings.Join(set, `, `), after, upto, StatsKept); err != nil {
				return err
			}
			_, err := tx.Exec(ctx, `UPDATE stats_marks SET id = $2, at = now() WHERE name = $1`, m.table, upto)
			return err
		})
		if err != nil {
			return false, err
		}
	}
	return more, nil
}

// SampleSockets adds the sockets of one server to those of the minute.
func (s *Store) SampleSockets(ctx context.Context, minute time.Time, sockets map[BoardKey]int) error {
	if len(sockets) == 0 {
		return nil
	}
	var (
		tenants, boards []string
		counts          []int64
	)
	for k, n := range sockets {
		tenants, boards, counts = append(tenants, k.Tenant), append(boards, k.Board), append(counts, int64(n))
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO stats_sockets AS s (minute, tenant, board, sockets)
		SELECT $1, tenant, board, n FROM unnest($2::text[], $3::text[], $4::bigint[]) AS v (tenant, board, n) ORDER BY tenant, board
		ON CONFLICT (minute, tenant, board) DO UPDATE SET sockets = s.sockets + excluded.sockets`, minute, tenants, boards, counts)
	return err
}

// CountSockets turns the samples of the minutes that are over into the peaks of their days.
func (s *Store) CountSockets(ctx context.Context) error {
	_, err := s.pool.Exec(ctx, `
		WITH gone AS (DELETE FROM stats_sockets WHERE minute < now() - interval '2 minutes' RETURNING *)
		INSERT INTO stats_days AS d (tenant, board, day, peak_sockets)
		SELECT tenant, coalesce(board, ''), (minute AT TIME ZONE 'UTC')::date, max(n) FROM (
			SELECT tenant, board, minute, sum(sockets)::bigint AS n FROM gone
			GROUP BY GROUPING SETS ((tenant, board, minute), (tenant, minute))
		) v GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
		ON CONFLICT (tenant, board, day) DO UPDATE SET peak_sockets = greatest(d.peak_sockets, excluded.peak_sockets)`)
	return err
}

// TrimStats leaves the first of the rooms and writers of days for which nothing came for
// a day, and removes what is too old. It reports whether there is more.
func (s *Store) TrimStats(ctx context.Context) (more bool, err error) {
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT tenant, board, day::text FROM stats_days
			WHERE NOT trimmed AND updated_at < now() - interval '1 day' AND day < (now() AT TIME ZONE 'UTC')::date
			ORDER BY updated_at LIMIT $1 FOR UPDATE`, statsTrims)
		if err != nil {
			return err
		}
		batch, n := &pgx.Batch{}, 0
		var k statsKey
		if _, err := pgx.ForEachRow(rows, []any{&k.tenant, &k.board, &k.day}, func() error {
			n++
			batch.Queue(`DELETE FROM stats_rooms WHERE tenant = $1 AND board = $2 AND day = $3::text::date AND room_id NOT IN (
				SELECT room_id FROM stats_rooms WHERE tenant = $1 AND board = $2 AND day = $3::text::date
				ORDER BY messages DESC, reactions DESC, room_id LIMIT $4)`, k.tenant, k.board, k.day, StatsTop)
			batch.Queue(`DELETE FROM stats_writers WHERE tenant = $1 AND board = $2 AND day = $3::text::date AND participant_id NOT IN (
				SELECT participant_id FROM stats_writers WHERE tenant = $1 AND board = $2 AND day = $3::text::date AND identified AND messages > 0
				ORDER BY messages DESC, participant_id LIMIT $4)`, k.tenant, k.board, k.day, StatsTop)
			batch.Queue(`UPDATE stats_days SET trimmed = true WHERE tenant = $1 AND board = $2 AND day = $3::text::date`, k.tenant, k.board, k.day)
			return nil
		}); err != nil {
			return err
		}
		more = n == statsTrims
		return tx.SendBatch(ctx, batch).Close()
	})
	if err != nil {
		return false, err
	}
	for _, t := range []string{`stats_days`, `stats_rooms`, `stats_writers`} {
		if _, err := s.pool.Exec(ctx, `DELETE FROM `+t+` WHERE day < (now() AT TIME ZONE 'UTC')::date - $1::integer`, StatsKept); err != nil {
			return false, err
		}
	}
	return more, nil
}

// statsAsOf is the mark of when the last round over all rooms began.
const statsAsOf = "as_of"

// StatsDone notes that everything written before then is counted.
func (s *Store) StatsDone(ctx context.Context, began time.Time) error {
	_, err := s.pool.Exec(ctx, `INSERT INTO stats_marks (name, at) VALUES ($1, $2)
		ON CONFLICT (name) DO UPDATE SET at = greatest(stats_marks.at, excluded.at)`, statsAsOf, began)
	return err
}

// StatsAsOf is up to when everything is counted, or nil when nothing ever was.
func (s *Store) StatsAsOf(ctx context.Context) (*time.Time, error) {
	var at *time.Time
	err := s.pool.QueryRow(ctx, `SELECT at FROM stats_marks WHERE name = $1`, statsAsOf).Scan(&at)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if at != nil {
		*at = at.UTC()
	}
	return at, err
}

// StatsCounts are what is counted of a day, or of several, whose people are counted once
// for each then.
type StatsCounts struct {
	// Messages has the replies, and those that waited from when they were approved.
	Messages          int64 `json:"messages"`
	AnonymousMessages int64 `json:"anonymous_messages"`
	Replies           int64 `json:"replies"`
	Reactions         int64 `json:"reactions"`
	// Polls are among the messages, and Votes among nothing else.
	Polls     int64 `json:"polls"`
	Votes     int64 `json:"votes"`
	Files     int64 `json:"files"`
	FileBytes int64 `json:"file_bytes"`
	// Users and Anonymous are how many wrote a message.
	Users        int64 `json:"users"`
	Anonymous    int64 `json:"anonymous"`
	NewUsers     int64 `json:"new_users"`
	NewAnonymous int64 `json:"new_anonymous"`
	Held         int64 `json:"held"`
	Approved     int64 `json:"approved"`
	Rejected     int64 `json:"rejected"`
	Reported     int64 `json:"reported"`
	Dismissed    int64 `json:"dismissed"`
	// Removed is by somebody else, and Withdrawn by who wrote it.
	Removed     int64 `json:"removed"`
	Withdrawn   int64 `json:"withdrawn"`
	PeakSockets int64 `json:"peak_sockets"`
}

const statsSums = `sum(messages)::bigint, sum(anonymous_messages)::bigint, sum(replies)::bigint, sum(reactions)::bigint,
	sum(polls)::bigint, sum(votes)::bigint, sum(files)::bigint, sum(file_bytes)::bigint, sum(users)::bigint, sum(anonymous)::bigint, sum(new_users)::bigint,
	sum(new_anonymous)::bigint, sum(held)::bigint, sum(approved)::bigint, sum(rejected)::bigint, sum(reported)::bigint,
	sum(dismissed)::bigint, sum(removed)::bigint, sum(withdrawn)::bigint`

func (c *StatsCounts) dest(first ...any) []any {
	return append(first, &c.Messages, &c.AnonymousMessages, &c.Replies, &c.Reactions, &c.Polls, &c.Votes, &c.Files, &c.FileBytes, &c.Users,
		&c.Anonymous, &c.NewUsers, &c.NewAnonymous, &c.Held, &c.Approved, &c.Rejected, &c.Reported, &c.Dismissed,
		&c.Removed, &c.Withdrawn, &c.PeakSockets)
}

type StatsDay struct {
	Day string `json:"day"`
	StatsCounts
}

// StatsHours are messages by the day of the week, Monday first, and the hour of UTC.
type StatsHours [7][24]int64

// StatsDays lists the days of a tenant, or of one board of it, on which anything was
// counted, and at which hours its messages came.
func (s *Store) StatsDays(ctx context.Context, tenant, board string, from, to time.Time) ([]StatsDay, *StatsHours, error) {
	return s.statsDays(ctx, `tenant = $3 AND board = $4`, from, to, tenant, board)
}

// DeploymentStatsDays sums the days of all tenants, for the operator.
func (s *Store) DeploymentStatsDays(ctx context.Context, from, to time.Time) ([]StatsDay, *StatsHours, error) {
	return s.statsDays(ctx, `board = ''`, from, to)
}

func (s *Store) statsDays(ctx context.Context, where string, from, to time.Time, args ...any) ([]StatsDay, *StatsHours, error) {
	where += ` AND day BETWEEN $1::text::date AND $2::text::date`
	args = append([]any{from.Format(time.DateOnly), to.Format(time.DateOnly)}, args...)
	rows, err := s.pool.Query(ctx, `SELECT day::text, `+statsSums+`, sum(peak_sockets)::bigint
		FROM stats_days WHERE `+where+` GROUP BY day ORDER BY day`, args...)
	if err != nil {
		return nil, nil, err
	}
	days, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (d StatsDay, err error) {
		return d, row.Scan(d.dest(&d.Day)...)
	})
	if err != nil {
		return nil, nil, err
	}
	if days == nil {
		days = []StatsDay{}
	}
	rows, err = s.pool.Query(ctx, `SELECT extract(isodow FROM day)::integer - 1, h - 1, sum(n)::bigint
		FROM stats_days, unnest(hours) WITH ORDINALITY AS u (n, h) WHERE `+where+` AND n > 0 GROUP BY 1, 2`, args...)
	if err != nil {
		return nil, nil, err
	}
	var (
		hours    StatsHours
		dow, h   int
		messages int64
	)
	_, err = pgx.ForEachRow(rows, []any{&dow, &h, &messages}, func() error {
		hours[dow][h] = messages
		return nil
	})
	return days, &hours, err
}

type StatsRoom struct {
	Board     string `json:"board"`
	Room      string `json:"room"`
	Messages  int64  `json:"messages"`
	Reactions int64  `json:"reactions"`
}

// StatsRooms lists the rooms of a tenant, or of one board of it, with the most messages.
func (s *Store) StatsRooms(ctx context.Context, tenant, board string, from, to time.Time, limit int) ([]StatsRoom, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT r.board, r.key, v.messages, v.reactions FROM (
			SELECT room_id, sum(messages)::bigint AS messages, sum(reactions)::bigint AS reactions FROM stats_rooms
			WHERE tenant = $1 AND ($2 = '' OR board = $2) AND day BETWEEN $3::text::date AND $4::text::date GROUP BY room_id
		) v JOIN rooms r ON r.id = v.room_id AND r.tenant = $1 AND r.direct = 0
		ORDER BY v.messages DESC, v.reactions DESC, r.id LIMIT $5`,
		tenant, board, from.Format(time.DateOnly), to.Format(time.DateOnly), limit)
	if err != nil {
		return nil, err
	}
	return collected(pgx.CollectRows(rows, pgx.RowToStructByPos[StatsRoom]))
}

type StatsWriter struct {
	Participant string  `json:"participant"`
	User        *string `json:"user"`
	Name        string  `json:"name"`
	Messages    int64   `json:"messages"`
}

// StatsWriters lists the users of a site who wrote the most. Who is anonymous is not in
// it, nor who was erased, and what they wrote in conversations is not counted.
func (s *Store) StatsWriters(ctx context.Context, tenant, board string, from, to time.Time, limit int) ([]StatsWriter, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT p.id, CASE WHEN p.kind = 'user' THEN p.subject END, p.name, v.messages FROM (
			SELECT participant_id, sum(messages)::bigint AS messages FROM stats_writers
			WHERE tenant = $1 AND board = $2 AND identified AND messages > 0 AND day BETWEEN $3::text::date AND $4::text::date GROUP BY participant_id
		) v JOIN participants p ON p.tenant = $1 AND p.id = v.participant_id
		ORDER BY v.messages DESC, p.id LIMIT $5`,
		tenant, board, from.Format(time.DateOnly), to.Format(time.DateOnly), limit)
	if err != nil {
		return nil, err
	}
	return collected(pgx.CollectRows(rows, pgx.RowToStructByPos[StatsWriter]))
}

type StatsTenant struct {
	Tenant string `json:"tenant"`
	StatsCounts
}

// StatsTenants lists the tenants with the most messages, for the operator.
func (s *Store) StatsTenants(ctx context.Context, from, to time.Time, limit int) ([]StatsTenant, error) {
	rows, err := s.pool.Query(ctx, `SELECT tenant, `+statsSums+`, max(peak_sockets) FROM stats_days
		WHERE board = '' AND day BETWEEN $1::text::date AND $2::text::date GROUP BY tenant
		ORDER BY sum(messages) DESC, sum(reactions) DESC, tenant LIMIT $3`,
		from.Format(time.DateOnly), to.Format(time.DateOnly), limit)
	if err != nil {
		return nil, err
	}
	return collected(pgx.CollectRows(rows, func(row pgx.CollectableRow) (t StatsTenant, err error) {
		return t, row.Scan(t.dest(&t.Tenant)...)
	}))
}

// collected makes an empty list of none, for JSON.
func collected[T any](rows []T, err error) ([]T, error) {
	if rows == nil {
		rows = []T{}
	}
	return rows, err
}
