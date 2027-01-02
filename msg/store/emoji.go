package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// MaxEmoji is how many a board has of its own, and a tenant for all of its boards.
const MaxEmoji = 200

// emojiGrace is how long the image of an emoji has to get into its store.
const emojiGrace = time.Hour

// Emoji is an image with a name, for reactions and texts.
type Emoji struct {
	Name   string `json:"name"`
	Type   string `json:"type"`
	Size   int64  `json:"size"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
	// URL is made for whoever reads it, and never stored.
	URL string `json:"url,omitempty"`
	// Shared is of one that all boards of the tenant have.
	Shared    bool      `json:"shared"`
	CreatedBy string    `json:"created_by,omitempty"`
	CreatedAt time.Time `json:"created_at"`

	ID string `json:"-"`
}

// EmojiStore is what the key of the image begins with, which is where the cleaner of
// msg/files looks for it.
func EmojiStore(board string) string {
	if board == "" {
		return "emoji"
	}
	return board
}

const emojiColumns = `id::text, name, type, size, width, height, board = '', created_by, created_at`

func scanEmoji(row pgx.CollectableRow) (e Emoji, err error) {
	err = row.Scan(&e.ID, &e.Name, &e.Type, &e.Size, &e.Width, &e.Height, &e.Shared, &e.CreatedBy, &e.CreatedAt)
	e.CreatedAt = e.CreatedAt.UTC()
	return e, err
}

// Emoji lists what a board has, by name: its own, and those of the tenant whose names it
// does not have. An empty board is the tenant's alone.
func (s *Store) Emoji(ctx context.Context, tenant, board string) ([]Emoji, error) {
	rows, err := s.pool.Query(ctx, `SELECT DISTINCT ON (name) `+emojiColumns+` FROM emoji
		WHERE tenant = $1 AND board IN ('', $2) ORDER BY name, board DESC`, tenant, board)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, scanEmoji)
	if out == nil {
		out = []Emoji{}
	}
	return out, err
}

// HasEmoji reports whether the board has one of the name, as of [settingsCacheTTL] ago
// at most.
func (s *Store) HasEmoji(ctx context.Context, tenant, board, name string) (bool, error) {
	k := boardKey{tenant, board}
	known, ok := s.emoji.get(k)
	if !ok {
		all, err := s.Emoji(ctx, tenant, board)
		if err != nil {
			return false, err
		}
		known = make(map[string]bool, len(all))
		for _, e := range all {
			known[e.Name] = true
		}
		s.emoji.put(k, known)
	}
	return known[name], nil
}

// EmojiByID finds one that a board may show, and which board it is of.
func (s *Store) EmojiByID(ctx context.Context, tenant, board, id string) (e Emoji, of string, err error) {
	rows, err := s.pool.Query(ctx, `SELECT `+emojiColumns+` FROM emoji
		WHERE id = $3 AND tenant = $1 AND board IN ('', $2)`, tenant, board, id)
	if err != nil {
		return e, "", err
	}
	e, err = pgx.CollectExactlyOneRow(rows, scanEmoji)
	if errors.Is(err, pgx.ErrNoRows) {
		return e, "", refuse("not_found", "no such emoji")
	}
	if !e.Shared {
		of = board
	}
	return e, of, err
}

// PutEmoji adds an emoji, or gives the one of the name another image. The bytes go to
// their store by put, between two transactions: when it fails they are removed later.
func (s *Store) PutEmoji(ctx context.Context, tenant, board string, e Emoji, actor string, put func(id string) error) (Emoji, error) {
	id := uuid.NewString()
	e.ID = id
	// To the store of files it is a file of a message that is none.
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO files (id, tenant, board, room, sender_id, name, type, size, width, height, event_id, remove_at)
		VALUES ($1, $2, $3, '', 'staff', $4, $5, $6, $7, $8, $9, now() + $10::interval)`,
		e.ID, tenant, EmojiStore(board), e.Name, e.Type, e.Size, e.Width, e.Height, uuid.Nil.String(), emojiGrace); err != nil {
		return e, err
	}
	if err := put(e.ID); err != nil {
		return e, err
	}
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE files SET remove_at = NULL WHERE id = $1 AND tenant = $2 AND remove_at > now()`, e.ID, tenant)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return errAgain // it took over an hour, or the tenant is being purged
		}
		if err := dropEmoji(ctx, tx, tenant, board, e.Name); err != nil && !errors.Is(err, errNoEmoji) {
			return err
		}
		rows, err := tx.Query(ctx, `INSERT INTO emoji (tenant, board, name, id, type, size, width, height, created_by)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
			RETURNING `+emojiColumns, tenant, board, e.Name, e.ID, e.Type, e.Size, e.Width, e.Height, actor)
		if err != nil {
			return err
		}
		if e, err = pgx.CollectExactlyOneRow(rows, scanEmoji); err != nil {
			return err
		}
		var n int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM emoji WHERE tenant = $1 AND board = $2`, tenant, board).Scan(&n); err != nil {
			return err
		}
		if n > MaxEmoji {
			return refuse("too_large", "%d emoji at most", MaxEmoji)
		}
		return logStaff(ctx, tx, tenant, StaffAction{Actor: actor, Action: "set_emoji", Board: board, Detail: map[string]any{"name": e.Name}})
	})
	if err != nil {
		// As much time again at most, since it may be the time that ran out.
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		_, _ = s.pool.Exec(ctx, `UPDATE files SET remove_at = now() WHERE id = $1 AND tenant = $2`, id, tenant)
		cancel()
	}
	s.emoji.dropAll(func(k boardKey) bool { return k.tenant == tenant })
	return e, explain(err)
}

var errNoEmoji = refuse("not_found", "no emoji of the name")

func dropEmoji(ctx context.Context, tx pgx.Tx, tenant, board, name string) error {
	tag, err := tx.Exec(ctx, `
		WITH gone AS (DELETE FROM emoji WHERE tenant = $1 AND board = $2 AND name = $3 RETURNING id)
		UPDATE files f SET remove_at = now() FROM gone WHERE f.id = gone.id AND f.tenant = $1`, tenant, board, name)
	if err == nil && tag.RowsAffected() == 0 {
		err = errNoEmoji
	}
	return err
}

// DeleteEmoji removes one. Reactions with it stay, and have only its name.
func (s *Store) DeleteEmoji(ctx context.Context, tenant, board, name, actor string) error {
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := dropEmoji(ctx, tx, tenant, board, name); err != nil {
			return err
		}
		return logStaff(ctx, tx, tenant, StaffAction{Actor: actor, Action: "delete_emoji", Board: board, Detail: map[string]any{"name": name}})
	})
	s.emoji.dropAll(func(k boardKey) bool { return k.tenant == tenant })
	return err
}
