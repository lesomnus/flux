package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const (
	// maxPreviewJobs is how many messages of a board wait to have their links looked at.
	// They are counted without a lock.
	maxPreviewJobs = 500
	// previewLease is after how long another process takes a job that nobody finished.
	previewLease = "2 minutes"
	// maxPreviewAttempts is how often one is begun with.
	maxPreviewAttempts = 3
)

// PreviewJob is a message whose links are to be looked at.
type PreviewJob struct {
	Key   RoomKey
	Event string

	room  int64
	lease time.Time
}

// QueuePreview has the links of a message looked at. It is false when too many of the
// board wait already.
func (s *Store) QueuePreview(ctx context.Context, k RoomKey, event string) (bool, error) {
	tag, err := s.pool.Exec(ctx, `
		INSERT INTO preview_jobs (room_id, event_id, tenant, board)
		SELECT id, $4::uuid, tenant, board FROM rooms WHERE tenant = $1 AND board = $2 AND key = $3
			AND (SELECT count(*) FROM preview_jobs WHERE tenant = $1 AND board = $2) < $5
		ON CONFLICT (room_id, event_id) DO UPDATE SET next_at = now(), attempts = 0`,
		k.Tenant, k.Board, k.Room, event, maxPreviewJobs)
	return tag.RowsAffected() > 0, err
}

// PreviewJobs takes jobs of all tenants that are due. Others do not get them until some
// minutes later.
func (s *Store) PreviewJobs(ctx context.Context, limit int) ([]PreviewJob, error) {
	if _, err := s.pool.Exec(ctx, `DELETE FROM preview_jobs WHERE next_at <= now() AND attempts >= $1`, maxPreviewAttempts); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `
		UPDATE preview_jobs j SET next_at = now() + interval '`+previewLease+`', attempts = attempts + 1
		FROM (
			SELECT room_id, event_id FROM preview_jobs WHERE next_at <= now() ORDER BY next_at LIMIT $1 FOR UPDATE SKIP LOCKED
		) due JOIN rooms r ON r.id = due.room_id
		WHERE j.room_id = due.room_id AND j.event_id = due.event_id
		RETURNING j.tenant, j.board, r.key, j.event_id::text, j.room_id, j.next_at`, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (j PreviewJob, err error) {
		return j, row.Scan(&j.Key.Tenant, &j.Key.Board, &j.Key.Room, &j.Event, &j.room, &j.lease)
	})
}

// FinishPreview removes a job, unless the message was edited since it was taken.
func (s *Store) FinishPreview(ctx context.Context, j PreviewJob) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM preview_jobs WHERE tenant = $1 AND room_id = $2 AND event_id = $3 AND next_at = $4`,
		j.Key.Tenant, j.room, j.Event, j.lease)
	return err
}

// DelayPreview puts a job off, which does not count as an attempt.
func (s *Store) DelayPreview(ctx context.Context, j PreviewJob, wait time.Duration) error {
	_, err := s.pool.Exec(ctx, `UPDATE preview_jobs SET next_at = now() + $5::interval, attempts = greatest(attempts - 1, 0)
		WHERE tenant = $1 AND room_id = $2 AND event_id = $3 AND next_at = $4`, j.Key.Tenant, j.room, j.Event, j.lease, wait)
	return err
}

// PreviewBacklog is how many jobs of the deployment there are.
func (s *Store) PreviewBacklog(ctx context.Context) (n int64, err error) {
	err = s.pool.QueryRow(ctx, `SELECT count(*) FROM preview_jobs`).Scan(&n)
	return n, err
}

// PreviewSubject reads the message of a job as it is now, or nil when nothing is to be
// said about it any more.
func (s *Store) PreviewSubject(ctx context.Context, j PreviewJob) (*Event, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+eventColumns+` FROM events
		WHERE room_id = `+roomID+` AND id = $4 AND type = 'm.message' AND NOT redacted AND NOT held`,
		j.Key.Tenant, j.Key.Board, j.Key.Room, j.Event)
	if err != nil {
		return nil, err
	}
	e, err := pgx.CollectExactlyOneRow(rows, scanEvent)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && !e.WantsPreviews() {
		return nil, nil
	}
	return e, err
}

// PutPreviews says what is behind the links of a message, which everybody hears of. It does
// nothing when the message is not any more as [Store.PreviewSubject] read it: an edit has a
// job of its own.
func (s *Store) PutPreviews(ctx context.Context, j PreviewJob, subject *Event, previews json.RawMessage) error {
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	content, err := json.Marshal(map[string]json.RawMessage{"previews": previews})
	if err != nil {
		return err
	}
	_, _, err = s.Append(ctx, j.Key, &staff, Draft{ID: id.String(), Type: TypePreview, Target: &j.Event, Content: content, EditedSeq: subject.EditedSeq})
	if refusal := (*Refusal)(nil); errors.As(err, &refusal) && refusal.Code != "unavailable" {
		return nil // it was edited, redacted or hidden meanwhile, or staff took its previews off
	}
	return err
}

// PreviewPage is what is remembered of a page for a tenant: nil with known for one that
// has nothing to show.
func (s *Store) PreviewPage(ctx context.Context, tenant string, hash []byte) (preview json.RawMessage, known bool, err error) {
	var raw []byte
	err = s.pool.QueryRow(ctx, `SELECT preview FROM preview_pages WHERE tenant = $1 AND url_hash = $2 AND expires_at > now()`,
		tenant, hash).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	return raw, err == nil, err
}

func (s *Store) PutPreviewPage(ctx context.Context, tenant string, hash []byte, preview json.RawMessage, life time.Duration) error {
	var raw []byte = preview
	_, err := s.pool.Exec(ctx, `INSERT INTO preview_pages (tenant, url_hash, preview, expires_at) VALUES ($1, $2, $3, now() + $4::interval)
		ON CONFLICT (tenant, url_hash) DO UPDATE SET preview = excluded.preview, expires_at = excluded.expires_at`, tenant, hash, raw, life)
	return explain(err)
}
