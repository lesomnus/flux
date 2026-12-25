package store

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/lesomnus/flux/msg/search"
)

const (
	// SearchTimeout is how long a statement of a search may take.
	SearchTimeout = time.Second
	// defaultSearchRecent is how many of the latest messages are looked through before the
	// index is asked. A word that is common enough fills a page from them, and one
	// that is not has few enough places in the index to be sorted.
	defaultSearchRecent = 2000
	// searchRounds is how many times a page looks further when what the index found
	// was not it after all.
	searchRounds = 4
	maxSearchRow = 1000

	// searchedCacheTTL is how late a server is to learn that a board is searched, and
	// has to be well under [SearchGrace].
	searchedCacheTTL = 10 * time.Second
	// SearchGrace is after how long every server adds what it is sent to the index, so
	// that only what was there before has to be filled in.
	SearchGrace = time.Minute
)

// searchedBoard is remembered with an id of 0 for a board that is not searched.
type searchedBoard struct {
	id     int32
	filled bool
}

func (s *Store) searchedBoard(ctx context.Context, tenant, board string) (searchedBoard, error) {
	k := boardKey{tenant, board}
	if b, ok := s.searched.get(k); ok {
		return b, nil
	}
	var b searchedBoard
	err := s.pool.QueryRow(ctx, `SELECT id, filled_at IS NOT NULL FROM search_boards
		WHERE tenant = $1 AND board = $2 AND off_at IS NULL`, tenant, board).Scan(&b.id, &b.filled)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return b, err
	}
	s.searched.put(k, b)
	return b, nil
}

// WantSearch has the messages of a board indexed from now on. What it has already is
// filled in by [Store.FillSearch], which somebody has to call.
func (s *Store) WantSearch(ctx context.Context, tenant, board string) error {
	if b, err := s.searchedBoard(ctx, tenant, board); err != nil || b.id != 0 {
		return err
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO search_boards AS b (tenant, board) VALUES ($1, $2)
		ON CONFLICT (tenant, board) DO UPDATE SET off_at = NULL, since = now(), room_cursor = 0, filled_at = NULL
			WHERE b.off_at IS NOT NULL`, tenant, board)
	s.searched.drop(boardKey{tenant, board})
	return explain(err)
}

// putSearched indexes a message by what it says now. It is not in when the board
// ceased to be searched since its id was looked up.
const putSearched = `
	INSERT INTO search_messages (room_id, seq, board_id, ts, grams)
	SELECT e.room_id, e.seq, b.id, e.ts, array_to_tsvector($4::text[] || ARRAY[' b' || b.id, ' r' || e.room_id])
	FROM events e JOIN search_boards b ON b.id = $3 AND b.off_at IS NULL
	WHERE e.room_id = $1 AND e.id = $2 AND NOT e.redacted
	ON CONFLICT (room_id, seq) DO UPDATE SET grams = excluded.grams`

// queueSearched does it within the transaction of a send, under the lock of the room.
func queueSearched(b *pgx.Batch, board int32, room int64, d *Draft, files []File) {
	switch d.Type {
	case TypeMessage:
		if grams := gramsOf(d.Body, files); len(grams) > 0 {
			b.Queue(putSearched, room, d.ID, board, grams)
		}
	case TypeEdit:
		b.Queue(putSearched, room, *d.Target, board, gramsOf(d.Body, files))
	}
}

func gramsOf(body *string, files []File) []string {
	texts := namesOf(files)
	if body != nil {
		texts = append(texts, *body)
	}
	return search.Grams(texts...)
}

func namesOf(files []File) []string {
	var names []string
	for _, f := range files {
		names = append(names, f.Name)
	}
	return names
}

// attached are the files of an event, which never change.
func (s *Store) attached(ctx context.Context, room int64, event string) (files []File, err error) {
	var raw []byte
	err = s.pool.QueryRow(ctx, `SELECT files FROM events WHERE room_id = $1 AND id = $2`, room, event).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil // the edit will find out
	}
	if err == nil && raw != nil {
		err = json.Unmarshal(raw, &files)
	}
	return files, err
}

type SearchQuery struct {
	Tenant string
	// Board and Room narrow it down when they are not empty. A room needs its board.
	Board string
	Room  string
	// Participant is who wrote it, when not empty.
	Participant string
	// Reader is who asks. Rooms that are not for them have nothing to be found.
	Reader Reader
	Query  *search.Query
	Cursor string
	Limit  int
}

// Found is a message that a search found.
type Found struct {
	PlacedEvent
	// Matches are where in the body, in UTF-16 units: from and to. There are none when
	// it is the name of a file that was found.
	Matches [][2]int `json:"matches"`
}

type SearchPage struct {
	Results []Found
	// Next is the cursor of the next page. A page may have fewer results than asked
	// for, or none, and still have one.
	Next string
	// Complete is false while old messages of a board are not in the index yet.
	Complete bool
}

// searchKey is the place of a message in the order of a search, the newest first.
type searchKey struct {
	ts        time.Time
	room, seq int64
}

// errSlow is of a search that was stopped.
var errSlow = refuse("unavailable", "the search took too long: look for something longer, or in one room")

// Search finds messages, the newest first. Those that are redacted or held are not
// found, whoever asks.
//
// It looks through the latest messages one by one, and then asks the index for older
// ones. That is decided here and not by the planner of the database, which cannot
// tell a common pair of characters from a rare one.
func (s *Store) Search(ctx context.Context, sq SearchQuery) (*SearchPage, error) {
	page := &SearchPage{Results: []Found{}, Complete: true}
	var from *searchKey
	if sq.Cursor != "" {
		from = &searchKey{}
		if err := decodeCursor(sq.Cursor, "search", &from.ts, &from.room, &from.seq); err != nil {
			return nil, err
		}
	}
	boards, err := s.searchedBoards(ctx, sq.Tenant, sq.Board, page)
	if err != nil || len(boards) == 0 {
		return page, err
	}
	var room int64
	if sq.Room != "" {
		r, err := s.Room(ctx, RoomKey{Tenant: sq.Tenant, Board: sq.Board, Room: sq.Room})
		if err != nil || !r.Exists() {
			return page, explain(err)
		}
		room = r.ID
	}

	// Those hidden are not to be told by where a page ends, either.
	private, err := s.hasPrivate(ctx, sq.Tenant, sq.Board, sq.Reader)
	if err != nil {
		return nil, err
	}
	select {
	case s.searches <- struct{}{}:
		defer func() { <-s.searches }()
	case <-time.After(s.searchTimeout):
		return nil, errSlow
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	// Over all boards there is no order to look through the latest by, and what one
	// participant wrote is looked through as a whole.
	recent := len(boards) == 1 && sq.Participant == ""
	started, want := time.Now(), 2*(sq.Limit+1)
	for round := 0; ; {
		var (
			keys       []searchKey
			end, older bool
		)
		err := s.bounded(ctx, func(tx pgx.Tx) (err error) {
			if recent {
				keys, end, older, err = searchLatest(ctx, tx, &sq, private, s.searchRecent, boards[0], room, from, want)
			} else {
				keys, err = searchIndex(ctx, tx, &sq, private, boards, room, from, want)
				end = len(keys) < want
			}
			if err != nil {
				return err
			}
			found, err := readFound(ctx, tx, &sq, keys)
			page.Results = append(page.Results, found...)
			return err
		})
		if errors.Is(err, errSlow) && len(page.Results) > 0 {
			// The next page may say so.
			err, keys, end, round = nil, nil, false, searchRounds
		}
		if err != nil {
			return nil, err
		}
		if len(keys) > 0 {
			from = &keys[len(keys)-1]
		}
		switch {
		case len(page.Results) > sq.Limit:
			page.Results = page.Results[:sq.Limit]
			last := page.Results[sq.Limit-1]
			page.Next = encodeCursor("search", last.Event.TS, last.room, last.Event.Seq)
			return page, nil
		case end && !older:
			return page, nil
		case end:
			recent = false
			continue
		}
		want = min(2*want, maxSearchRow)
		if round++; round >= searchRounds || time.Since(started) > s.searchTimeout {
			page.Next = encodeCursor("search", from.ts, from.room, from.seq)
			return page, nil
		}
	}
}

// searchedBoards are the ids of the board named, or of all of the tenant.
func (s *Store) searchedBoards(ctx context.Context, tenant, board string, page *SearchPage) ([]int32, error) {
	if board != "" {
		b, err := s.searchedBoard(ctx, tenant, board)
		if err != nil || b.id == 0 {
			return nil, err
		}
		page.Complete = b.filled
		return []int32{b.id}, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT id, filled_at IS NOT NULL FROM search_boards
		WHERE tenant = $1 AND off_at IS NULL ORDER BY id`, tenant)
	if err != nil {
		return nil, err
	}
	var (
		b   searchedBoard
		ids []int32
	)
	_, err = pgx.ForEachRow(rows, []any{&b.id, &b.filled}, func() error {
		ids = append(ids, b.id)
		page.Complete = page.Complete && b.filled
		return nil
	})
	return ids, err
}

// bounded runs f in a transaction whose statements are stopped when they take too long.
func (s *Store) bounded(ctx context.Context, f func(tx pgx.Tx) error) error {
	err := pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		// The index is there to be used, however few rows the planner takes there to be.
		_, err := tx.Exec(ctx, `SELECT set_config('statement_timeout', $1, true), set_config('enable_seqscan', 'off', true),
			set_config('jit', 'off', true)`, strconv.FormatInt(s.searchTimeout.Milliseconds(), 10))
		if err != nil {
			return err
		}
		return f(tx)
	})
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "57014" {
		return errSlow
	}
	return explain(err)
}

// needles are the terms of a tsquery.
func (sq *SearchQuery) needles() []string {
	var out []string
	for _, n := range sq.Query.Needles() {
		l := lexeme(n)
		if len([]rune(n)) == 1 {
			l += ":*"
		}
		out = append(out, l)
	}
	return out
}

var lexemeEscaper = strings.NewReplacer(`'`, `''`, `\`, `\\`)

func lexeme(s string) string { return `'` + lexemeEscaper.Replace(s) + `'` }

func collectKeys(ctx context.Context, tx pgx.Tx, sql string, q *query, each func(n int64)) ([]searchKey, error) {
	rows, err := tx.Query(ctx, sql, q.args...)
	if err != nil {
		return nil, err
	}
	var (
		keys []searchKey
		k    searchKey
		n    int64
	)
	_, err = pgx.ForEachRow(rows, []any{&k.ts, &k.room, &k.seq, &n}, func() error {
		keys = append(keys, k)
		each(n)
		return nil
	})
	return keys, err
}

// searchLatest looks at the next messages, as many as the window. With end it got through
// them, and the last key is where when there may be older ones.
func searchLatest(ctx context.Context, tx pgx.Tx, sq *SearchQuery, private bool, window int, board int32, room int64, from *searchKey, limit int) (keys []searchKey, end, older bool, err error) {
	q := &query{}
	var where, order string
	if room != 0 {
		where, order = `room_id = `+q.arg(room), `seq DESC`
	} else {
		where, order = `board_id = `+q.arg(board), `ts DESC, room_id DESC, seq DESC`
	}
	if from != nil {
		where += olderThan(q, room, from)
	}
	seen := ``
	if private {
		seen = q.seen(sq.Reader)
	}
	var last int64
	// The one that ends the window is told as well, whatever it says.
	keys, err = collectKeys(ctx, tx, `
		SELECT ts, room_id, seq, n FROM (
			SELECT *, row_number() OVER (ORDER BY `+order+`) AS n FROM (
				SELECT * FROM search_messages WHERE `+where+` ORDER BY `+order+` LIMIT `+q.arg(window)+`
			) m
		) m WHERE grams @@ `+q.arg(strings.Join(sq.needles(), " & "))+`::tsquery`+seen+` OR n = `+q.arg(window)+`
		ORDER BY n LIMIT `+q.arg(limit), q, func(n int64) { last = n })
	older = last == int64(window)
	return keys, older || len(keys) < limit, older, err
}

// seen is [query.visible] of the messages m of the index.
func (q *query) seen(who Reader) string {
	return ` AND EXISTS (SELECT 1 FROM rooms r WHERE r.id = m.room_id AND ` + q.visible(who, "r", "m.seq") + `)`
}

func olderThan(q *query, room int64, k *searchKey) string {
	if room != 0 { // seqs are the order of a room, and a clock may be set back
		return ` AND seq < ` + q.arg(k.seq)
	}
	return ` AND (ts, room_id, seq) < (` + q.arg(k.ts) + `, ` + q.arg(k.room) + `, ` + q.arg(k.seq) + `)`
}

// searchIndex finds the next places that have all the needles.
func searchIndex(ctx context.Context, tx pgx.Tx, sq *SearchQuery, private bool, boards []int32, room int64, from *searchKey, limit int) ([]searchKey, error) {
	q := &query{}
	var in []string
	for _, b := range boards {
		in = append(in, lexeme(" b"+strconv.Itoa(int(b))))
	}
	order := `ts DESC, room_id DESC, seq DESC`
	if room != 0 {
		in, order = []string{lexeme(" r" + strconv.FormatInt(room, 10))}, `seq DESC`
	}
	where := `grams @@ ` + q.arg(strings.Join(append(sq.needles(), "("+strings.Join(in, " | ")+")"), " & ")) + `::tsquery`
	if from != nil {
		where += olderThan(q, room, from)
	}
	if private {
		where += q.seen(sq.Reader)
	}
	source := `search_messages m`
	if sq.Participant != "" {
		// By the index on senders, which bitmaps do not get in the way of then: that of
		// the words has all that anybody wrote.
		if _, err := tx.Exec(ctx, `SET LOCAL enable_bitmapscan = off`); err != nil {
			return nil, err
		}
		source = `(SELECT m.* FROM events e JOIN search_messages m ON m.room_id = e.room_id AND m.seq = e.seq
			WHERE e.type = 'm.message' AND e.sender_id = ` + q.arg(sq.Participant) + `) m`
	}
	return collectKeys(ctx, tx, `SELECT ts, room_id, seq, 0::bigint FROM `+source+` WHERE `+where+`
		ORDER BY `+order+` LIMIT `+q.arg(limit), q, func(int64) {})
}

// readFound reads the events at the keys, and keeps those that the query is in.
func readFound(ctx context.Context, tx pgx.Tx, sq *SearchQuery, keys []searchKey) ([]Found, error) {
	if len(keys) == 0 {
		return nil, nil
	}
	rooms, seqs := make([]int64, len(keys)), make([]int64, len(keys))
	for i, k := range keys {
		rooms[i], seqs[i] = k.room, k.seq
	}
	q := &query{args: []any{sq.Tenant, rooms, seqs}}
	rows, err := tx.Query(ctx, `
		SELECT placed_board, placed_room, placed_id, `+eventColumns+` FROM (
			SELECT e.*, k.n AS placed_n, r.board AS placed_board, r.key AS placed_room, r.id AS placed_id
			FROM unnest($2::bigint[], $3::bigint[]) WITH ORDINALITY AS k (room_id, seq, n)
			JOIN events e ON e.room_id = k.room_id AND e.seq = k.seq
			JOIN rooms r ON r.id = k.room_id AND r.tenant = $1
			WHERE NOT e.redacted AND NOT e.held AND `+q.visible(sq.Reader, "r", "e.seq")+`
		) AS events ORDER BY placed_n`, q.args...)
	if err != nil {
		return nil, err
	}
	all, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (f Found, err error) {
		f.Event, err = scanEventAfter(row, &f.Board, &f.Room, &f.room)
		return f, err
	})
	found := all[:0]
	for _, f := range all {
		body, ok := "", false
		if f.Event.Body != nil {
			body = *f.Event.Body
		}
		if f.Matches, ok = sq.Query.Find(body, namesOf(f.Event.Files)...); ok {
			found = append(found, f)
		}
	}
	return found, err
}

// SearchBoard is how far the index of a board is.
type SearchBoard struct {
	ID     int32
	Tenant string
	Board  string
	// Age is since when the board is searched.
	Age time.Duration
	// Cursor is the last room that is filled in.
	Cursor int64
	Filled bool
	// Off is set when the index is to be erased, and OffAge since when.
	Off    bool
	OffAge time.Duration
}

const searchLock = 0x73656172 // "sear"

// LockFill is [Store.LockSweep] for those who fill the index in.
func (s *Store) LockFill(ctx context.Context, wait bool) (unlock func(), err error) {
	return s.lockAlone(ctx, searchLock, wait)
}

// SearchBoards lists the boards of every tenant that have an index.
func (s *Store) SearchBoards(ctx context.Context) ([]SearchBoard, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, tenant, board, now() - since, room_cursor, filled_at IS NOT NULL, off_at IS NOT NULL,
			coalesce(now() - off_at, '0') FROM search_boards ORDER BY id`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[SearchBoard])
}

// RoomsAfter lists the ids of the rooms of a board after the given one.
func (s *Store) RoomsAfter(ctx context.Context, tenant, board string, after int64) ([]int64, error) {
	rows, err := s.pool.Query(ctx, `SELECT id FROM rooms WHERE tenant = $1 AND board = $2 AND id > $3 ORDER BY id`,
		tenant, board, after)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[int64])
}

// FillSearch indexes the messages of a room before a seq, the latest first and limit
// at most. It returns how many there were and where to go on, 0 at the end. Sends to
// the room wait meanwhile, so that no edit or redaction comes in between.
func (s *Store) FillSearch(ctx context.Context, b SearchBoard, room, before int64, limit int) (n int, next int64, err error) {
	type row struct {
		seq   int64
		id    string
		body  *string
		files []byte
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		n, next = 0, 0
		// That it is filled is noted by a commit that waits for the disk, and for these.
		if _, err := tx.Exec(ctx, `SET LOCAL synchronous_commit = off`); err != nil {
			return err
		}
		if tag, err := tx.Exec(ctx, `SELECT 1 FROM rooms WHERE id = $1 AND tenant = $2 AND board = $3 FOR NO KEY UPDATE`,
			room, b.Tenant, b.Board); err != nil || tag.RowsAffected() == 0 {
			return err
		}
		rows, err := tx.Query(ctx, `
			SELECT seq, id::text, CASE WHEN edited_seq IS NULL THEN body ELSE edited_body END, files FROM events
			WHERE room_id = $1 AND seq < $2 AND type = 'm.message' AND NOT redacted ORDER BY seq DESC LIMIT $3`,
			room, before, limit)
		if err != nil {
			return err
		}
		all, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (v row, err error) {
			return v, r.Scan(&v.seq, &v.id, &v.body, &v.files)
		})
		if err != nil || len(all) == 0 {
			return err
		}
		batch := &pgx.Batch{}
		for _, v := range all {
			var files []File
			if v.files != nil {
				if err := json.Unmarshal(v.files, &files); err != nil {
					return err
				}
			}
			if grams := gramsOf(v.body, files); len(grams) > 0 {
				batch.Queue(putSearched, room, v.id, b.ID, grams)
			}
		}
		n = len(all)
		if n == limit {
			next = all[n-1].seq
		}
		return tx.SendBatch(ctx, batch).Close()
	})
	return n, next, err
}

// FilledSearch notes how far the filling of a board is.
func (s *Store) FilledSearch(ctx context.Context, b SearchBoard, room int64, all bool) error {
	_, err := s.pool.Exec(ctx, `UPDATE search_boards SET room_cursor = $2, filled_at = CASE WHEN $3 THEN now() END
		WHERE id = $1 AND off_at IS NULL`, b.ID, room, all)
	if all {
		s.searched.drop(boardKey{b.Tenant, b.Board})
	}
	return err
}

// StopSearch has nothing more added to the index of a board, which [Store.EraseSearch]
// can take away then.
func (s *Store) StopSearch(ctx context.Context, b SearchBoard) error {
	_, err := s.pool.Exec(ctx, `UPDATE search_boards SET off_at = now() WHERE id = $1 AND off_at IS NULL`, b.ID)
	s.searched.drop(boardKey{b.Tenant, b.Board})
	return err
}

// EraseSearch removes some of the index of a board that is off, and reports whether
// there may be more. The board is forgotten with the last of it.
func (s *Store) EraseSearch(ctx context.Context, b SearchBoard, limit int) (more bool, err error) {
	tag, err := s.pool.Exec(ctx, `
		DELETE FROM search_messages WHERE (room_id, seq) IN (
			SELECT room_id, seq FROM search_messages WHERE board_id = $1
				AND EXISTS (SELECT 1 FROM search_boards WHERE id = $1 AND off_at IS NOT NULL) LIMIT $2)`, b.ID, limit)
	if err != nil || tag.RowsAffected() == int64(limit) {
		return err == nil, err
	}
	// A send that began before it was off may still add a row.
	if b.OffAge > SearchGrace {
		_, err = s.pool.Exec(ctx, `DELETE FROM search_boards WHERE id = $1 AND off_at IS NOT NULL`, b.ID)
	}
	return false, err
}
