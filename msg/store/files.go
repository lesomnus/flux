package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/lesomnus/flux/msg/session"
)

const (
	// FileGrace is how long an upload waits for a message to carry it.
	FileGrace = 24 * time.Hour
	// FileUpload is how long the bytes of a file may be sent.
	FileUpload = 15 * time.Minute
	// maxLooseFiles is how many uploads of one participant on a board no message
	// carries yet. They are counted without a lock.
	maxLooseFiles = 50

	// fileRetry is when a file is tried again that could not be removed.
	fileRetry = "5 minutes"
	// fileSettled is the age at which nobody can upload a file any more. One that is
	// removed before is removed once more then.
	fileSettled = "20 minutes"
)

// File is a file of a message as readers get it.
type File struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Size int64  `json:"size"`
	Type string `json:"type"`
	// Width and Height are of an image, and 0 when they are not known.
	Width  int `json:"width,omitempty"`
	Height int `json:"height,omitempty"`
	// URL is made for whoever reads it, and never stored.
	URL string `json:"url,omitempty"`
}

// StoredFile is a file with whose it is.
type StoredFile struct {
	File
	Sender string
	Room   string
	// Seq is of the event that carries it, or 0.
	Seq int64
	// Event carries it, and is nil when none does.
	Event *string
	// Hidden says that only the sender and staff may have it, as the message waits for
	// staff.
	Hidden bool
}

const fileColumns = `f.id::text, f.name, f.size, f.type, f.width, f.height, f.sender_id, f.event_id::text, coalesce(e.held, true),
	f.room, coalesce(e.seq, 0)`

func scanFile(row pgx.CollectableRow) (*StoredFile, error) {
	var f StoredFile
	err := row.Scan(&f.ID, &f.Name, &f.Size, &f.Type, &f.Width, &f.Height, &f.Sender, &f.Event, &f.Hidden, &f.Room, &f.Seq)
	return &f, err
}

var errNoFile = refuse("not_found", "no such file")

// NewFile notes that a participant is about to upload a file, and gives it an id.
func (s *Store) NewFile(ctx context.Context, k RoomKey, from *session.Participant, f File) (File, error) {
	f.ID = uuid.NewString() // at random, since a public board shows files by their id alone
	tag, err := s.pool.Exec(ctx, `
		INSERT INTO files (id, tenant, board, room, sender_id, name, type, size, width, height, remove_at)
		SELECT $1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::bigint, $9::integer, $10::integer,
			now() + $11::interval
		WHERE (SELECT count(*) FROM files WHERE tenant = $2 AND board = $3 AND sender_id = $5 AND event_id IS NULL) < $12`,
		f.ID, k.Tenant, k.Board, k.Room, from.ID, f.Name, f.Type, f.Size, f.Width, f.Height, FileGrace, maxLooseFiles)
	if err != nil {
		return f, explain(err)
	}
	if tag.RowsAffected() == 0 {
		return f, refuse("rate_limited", "too many of your uploads are not sent yet")
	}
	return f, nil
}

// File finds a file of a board that is to be kept, or that waits for a message.
func (s *Store) File(ctx context.Context, tenant, board, id string) (*StoredFile, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+fileColumns+` FROM files f
		LEFT JOIN events e ON e.room_id = f.room_id AND e.id = f.event_id
		WHERE f.tenant = $1 AND f.board = $2 AND f.id = $3
			AND (f.remove_at IS NULL OR f.event_id IS NULL AND f.created_at > now() - $4::interval)`,
		tenant, board, id, FileGrace)
	if err != nil {
		return nil, err
	}
	f, err := pgx.CollectExactlyOneRow(rows, scanFile)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errNoFile
	}
	return f, err
}

// RoomFile is [Store.File] for one that a message of the room carries.
func (s *Store) RoomFile(ctx context.Context, k RoomKey, id string) (*StoredFile, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+fileColumns+` FROM files f
		LEFT JOIN events e ON e.room_id = f.room_id AND e.id = f.event_id
		WHERE f.tenant = $1 AND f.board = $2 AND f.room = $3 AND f.id = $4
			AND f.event_id IS NOT NULL AND f.remove_at IS NULL`, k.Tenant, k.Board, k.Room, id)
	if err != nil {
		return nil, err
	}
	f, err := pgx.CollectExactlyOneRow(rows, scanFile)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errNoFile
	}
	return f, err
}

// FilesFor finds the files that a participant means the event to carry, in the order
// of the ids. It refuses those of others, of other rooms, and of other events.
func (s *Store) FilesFor(ctx context.Context, k RoomKey, from *session.Participant, event string, ids []string) ([]*StoredFile, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+fileColumns+` FROM files f
		LEFT JOIN events e ON e.room_id = f.room_id AND e.id = f.event_id
		WHERE f.tenant = $1 AND f.board = $2 AND f.room = $3 AND f.sender_id = $4 AND f.id = ANY($5::uuid[])
			AND (f.remove_at IS NULL OR f.event_id IS NULL AND f.created_at > now() - $6::interval)`,
		k.Tenant, k.Board, k.Room, from.ID, ids, FileGrace)
	if err != nil {
		return nil, err
	}
	found, err := pgx.CollectRows(rows, scanFile)
	if err != nil {
		return nil, explain(err)
	}
	byID := make(map[string]*StoredFile, len(found))
	for _, f := range found {
		byID[f.ID] = f
	}
	out := make([]*StoredFile, len(ids))
	for i, id := range ids {
		f := byID[id]
		if f == nil {
			return nil, refuse("not_found", "no file %s of yours in the room", id)
		}
		if f.Event != nil && *f.Event != event {
			return nil, errFileTaken
		}
		out[i] = f
	}
	return out, nil
}

var errFileTaken = refuse("already", "another message has the file")

// SetFileShape notes what the bytes of an image say of its size.
func (s *Store) SetFileShape(ctx context.Context, tenant, board, id string, width, height int) error {
	_, err := s.pool.Exec(ctx, `UPDATE files SET width = $4, height = $5
		WHERE tenant = $1 AND board = $2 AND id = $3 AND event_id IS NULL`, tenant, board, id, width, height)
	return err
}

// queueFiles is the part of [Store.Append] that gives the event its files. Dividing by
// zero fails the whole batch when another event had one of them first.
func queueFiles(b *pgx.Batch, k RoomKey, room int64, sender string, d Draft) {
	b.Queue(`
		WITH kept AS (
			UPDATE files SET room_id = $1, event_id = $2, remove_at = NULL
			WHERE id = ANY($3::uuid[]) AND tenant = $4 AND board = $5 AND room = $6 AND sender_id = $7
				AND event_id IS NULL AND created_at > now() - $8::interval
			RETURNING 1
		) SELECT 1 / (CASE WHEN count(*) = cardinality($3::uuid[]) THEN 1 ELSE 0 END) FROM kept`,
		room, d.ID, fileIDs(d.Files), k.Tenant, k.Board, k.Room, sender, FileGrace)
}

func fileIDs(files []File) []string {
	ids := make([]string, len(files))
	for i, f := range files {
		ids[i] = f.ID
	}
	return ids
}

// encodeFiles is the column of an event, NULL for none.
func encodeFiles(files []File) ([]byte, error) {
	if len(files) == 0 {
		return nil, nil
	}
	plain := make([]File, len(files))
	for i, f := range files {
		f.URL = ""
		plain[i] = f
	}
	return json.Marshal(plain)
}

// GoneFile is a file to remove from where its bytes are.
type GoneFile struct{ Board, ID string }

// FilesDue is how many files are to be removed from their store by now.
func (s *Store) FilesDue(ctx context.Context) (n int64, err error) {
	err = s.pool.QueryRow(ctx, `SELECT count(*) FROM files WHERE remove_at <= now()`).Scan(&n)
	return n, err
}

// GoneFiles takes files of all tenants that are to be removed: those of messages that
// are gone, and uploads that no message carries. Others get them again after a while
// unless [Store.ForgetFiles] is told of them.
func (s *Store) GoneFiles(ctx context.Context, limit int) ([]GoneFile, error) {
	rows, err := s.pool.Query(ctx, `
		UPDATE files SET remove_at = now() + interval '`+fileRetry+`' WHERE id IN (
			SELECT id FROM files WHERE remove_at <= now() ORDER BY remove_at LIMIT $1 FOR UPDATE SKIP LOCKED
		) RETURNING board, id::text`, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[GoneFile])
}

// ForgetFiles is for those whose bytes were removed.
func (s *Store) ForgetFiles(ctx context.Context, ids []string) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE files SET remove_at = created_at + interval '`+fileSettled+`'
			WHERE id = ANY($1::uuid[]) AND remove_at IS NOT NULL AND created_at > now() - interval '`+fileSettled+`'`, ids)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `DELETE FROM files
			WHERE id = ANY($1::uuid[]) AND remove_at IS NOT NULL AND created_at <= now() - interval '`+fileSettled+`'`, ids)
		return err
	})
}

// fileTotals sums the files that messages carry, by board or by tenant.
func (s *Store) fileTotals(ctx context.Context, sql string, args ...any) (map[string]Totals, error) {
	rows, err := s.pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	out := map[string]Totals{}
	var (
		of string
		t  Totals
	)
	_, err = pgx.ForEachRow(rows, []any{&of, &t.Files, &t.FileBytes}, func() error {
		out[of] = t
		return nil
	})
	return out, err
}

const fileTotalsColumns = `count(*), coalesce(sum(size), 0)::bigint FROM files WHERE event_id IS NOT NULL AND remove_at IS NULL`

func (s *Store) boardFileTotals(ctx context.Context, tenant, board string) (map[string]Totals, error) {
	return s.fileTotals(ctx, `SELECT board, `+fileTotalsColumns+`
		AND tenant = $1 AND ($2 = '' OR board = $2) GROUP BY board`, tenant, board)
}

func (s *Store) tenantFileTotals(ctx context.Context, tenants []string) (map[string]Totals, error) {
	return s.fileTotals(ctx, `SELECT tenant, `+fileTotalsColumns+` AND tenant = ANY($1) GROUP BY tenant`, tenants)
}
