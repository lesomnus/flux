package store

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

const (
	// MaxWebhooks is of a tenant.
	MaxWebhooks = 20
	// maxBacklog is how many deliveries may wait for one webhook. What comes after is
	// dropped.
	maxBacklog = 2000
	// failingFor is after how long of nothing but failures a webhook is turned off.
	failingFor = "6 hours"
	// deliveryLease is when another process takes a delivery for abandoned.
	deliveryLease = "1 minute"
)

// Webhook is where a tenant wants to hear of things. An empty board is all of them.
type Webhook struct {
	ID        int64     `json:"id"`
	Board     *string   `json:"board"`
	URL       string    `json:"url"`
	Kinds     []string  `json:"kinds"`
	CreatedBy string    `json:"created_by"`
	CreatedAt time.Time `json:"created_at"`
	// FailingSince is when the failures began that no success came after.
	FailingSince *time.Time `json:"failing_since"`
	Disabled     bool       `json:"disabled"`
	// DisabledBy is "staff" or "failing".
	DisabledBy *string `json:"disabled_by"`
	// Dropped counts what found too many waiting.
	Dropped int64 `json:"dropped"`

	Secret string `json:"-"`
}

const webhookColumns = `id, nullif(board, ''), url, kinds, created_by, created_at, failing_since,
	disabled_at IS NOT NULL, disabled_by, dropped, secret`

func scanWebhook(row pgx.CollectableRow) (Webhook, error) {
	var v Webhook
	err := row.Scan(&v.ID, &v.Board, &v.URL, &v.Kinds, &v.CreatedBy, &v.CreatedAt, &v.FailingSince,
		&v.Disabled, &v.DisabledBy, &v.Dropped, &v.Secret)
	v.CreatedAt = v.CreatedAt.UTC()
	if v.FailingSince != nil {
		t := v.FailingSince.UTC()
		v.FailingSince = &t
	}
	return v, err
}

// ofBoard is a condition on a row found by its id, $2. What takes it is held to the board $3,
// or to none when that is empty.
const ofBoard = ` AND ($3::text = '' OR board = $3::text)`

// Webhooks lists those of a tenant, or with a board those that are for it alone: one for all
// boards is not among them.
func (s *Store) Webhooks(ctx context.Context, tenant, board string) ([]Webhook, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+webhookColumns+` FROM webhooks
		WHERE tenant = $1 AND ($2::text = '' OR board = $2::text) ORDER BY id`, tenant, board)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanWebhook)
}

// WebhooksFor finds who wants to hear of something, from memory when it was read
// within [settingsCacheTTL].
func (s *Store) WebhooksFor(ctx context.Context, tenant, board, kind string) ([]int64, error) {
	hooks, ok := s.webhooks.get(tenant)
	if !ok {
		var err error
		if hooks, err = s.Webhooks(ctx, tenant, ""); err != nil {
			return nil, err
		}
		s.webhooks.put(tenant, hooks)
	}
	var ids []int64
	for i := range hooks {
		h := &hooks[i]
		if !h.Disabled && (h.Board == nil || *h.Board == board) && slices.Contains(h.Kinds, kind) {
			ids = append(ids, h.ID)
		}
	}
	return ids, nil
}

// ForgetWebhooks drops what is remembered of the webhooks of a tenant.
func (s *Store) ForgetWebhooks(tenant string) { s.webhooks.drop(tenant) }

var errNoWebhook = refuse("not_found", "no such webhook")

// Webhook finds one by its id, on the board only when one is given, as do the others that take
// a board and an id.
func (s *Store) Webhook(ctx context.Context, tenant, board string, id int64) (Webhook, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+webhookColumns+` FROM webhooks WHERE tenant = $1 AND id = $2`+ofBoard, tenant, id, board)
	if err != nil {
		return Webhook{}, err
	}
	v, err := pgx.CollectExactlyOneRow(rows, scanWebhook)
	if errors.Is(err, pgx.ErrNoRows) {
		return v, errNoWebhook
	}
	return v, err
}

func (s *Store) AddWebhook(ctx context.Context, tenant string, v Webhook) (Webhook, error) {
	var out Webhook
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			INSERT INTO webhooks (tenant, board, url, secret, kinds, created_by)
			SELECT $1::text, coalesce($2::text, ''), $3::text, $4::text, $5::text[], $6::text
			WHERE (SELECT count(*) FROM webhooks WHERE tenant = $1) < $7
			RETURNING `+webhookColumns, tenant, v.Board, v.URL, v.Secret, v.Kinds, v.CreatedBy, MaxWebhooks)
		if err != nil {
			return err
		}
		out, err = pgx.CollectExactlyOneRow(rows, scanWebhook)
		if errors.Is(err, pgx.ErrNoRows) {
			return refuse("too_large", "a tenant has %d webhooks at most", MaxWebhooks)
		}
		if err != nil {
			return err
		}
		return logStaff(ctx, tx, tenant, StaffAction{
			Actor: v.CreatedBy, Action: "add_webhook", Board: deref(v.Board),
			Detail: map[string]any{"id": out.ID, "url": v.URL, "kinds": v.Kinds},
		})
	})
	s.ForgetWebhooks(tenant)
	return out, explain(err)
}

// WebhookPatch is what to change of a webhook. Nil leaves it.
type WebhookPatch struct {
	URL      *string
	Secret   *string
	Kinds    []string
	Disabled *bool
}

// SetWebhook changes a webhook. Turning it off drops what waits for it.
func (s *Store) SetWebhook(ctx context.Context, tenant, board string, id int64, p WebhookPatch, actor string) (Webhook, error) {
	var out Webhook
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			UPDATE webhooks SET url = coalesce($4::text, url), secret = coalesce($5::text, secret), kinds = coalesce($6::text[], kinds),
				disabled_at = CASE $7::boolean WHEN true THEN coalesce(disabled_at, now()) WHEN false THEN NULL ELSE disabled_at END,
				disabled_by = CASE $7::boolean WHEN true THEN coalesce(disabled_by, 'staff') WHEN false THEN NULL ELSE disabled_by END,
				failing_since = CASE WHEN $7::boolean = false THEN NULL ELSE failing_since END
			WHERE tenant = $1 AND id = $2`+ofBoard+` RETURNING `+webhookColumns, tenant, id, board, p.URL, p.Secret, p.Kinds, p.Disabled)
		if err != nil {
			return err
		}
		out, err = pgx.CollectExactlyOneRow(rows, scanWebhook)
		if errors.Is(err, pgx.ErrNoRows) {
			return errNoWebhook
		}
		if err != nil {
			return err
		}
		if out.Disabled {
			if _, err := tx.Exec(ctx, dropPending, id); err != nil {
				return err
			}
		}
		detail := map[string]any{"id": id}
		if p.URL != nil {
			detail["url"] = *p.URL
		}
		if p.Secret != nil {
			detail["secret"] = "changed"
		}
		if p.Kinds != nil {
			detail["kinds"] = p.Kinds
		}
		if p.Disabled != nil {
			detail["disabled"] = *p.Disabled
		}
		return logStaff(ctx, tx, tenant, StaffAction{Actor: actor, Action: "set_webhook", Board: deref(out.Board), Detail: detail})
	})
	s.ForgetWebhooks(tenant)
	return out, explain(err)
}

// DeleteWebhook removes a webhook with its deliveries.
func (s *Store) DeleteWebhook(ctx context.Context, tenant, board string, id int64, actor string) error {
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var was, url string
		err := tx.QueryRow(ctx, `DELETE FROM webhooks WHERE tenant = $1 AND id = $2`+ofBoard+` RETURNING board, url`, tenant, id, board).Scan(&was, &url)
		if errors.Is(err, pgx.ErrNoRows) {
			return errNoWebhook
		}
		if err != nil {
			return err
		}
		return logStaff(ctx, tx, tenant, StaffAction{
			Actor: actor, Action: "delete_webhook", Board: was, Detail: map[string]any{"id": id, "url": url},
		})
	})
	s.ForgetWebhooks(tenant)
	return err
}

// Notice is something to tell webhooks.
type Notice struct {
	Kind  string
	Board string
	Room  string
	Data  json.RawMessage
}

// execer is the pool or a transaction.
type execer interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// Enqueue has a notice delivered to webhooks of the tenant.
func (s *Store) Enqueue(ctx context.Context, tenant string, hooks []int64, n Notice) error {
	return enqueue(ctx, s.pool, tenant, hooks, n)
}

func enqueue(ctx context.Context, db execer, tenant string, hooks []int64, n Notice) error {
	ids := make([]string, len(hooks))
	for i := range hooks {
		ids[i] = uuid.NewString()
	}
	_, err := db.Exec(ctx, `
		WITH w AS (
			SELECT w.id, t.delivery, (SELECT count(*) FROM (
				SELECT 1 FROM deliveries d WHERE d.webhook_id = w.id AND d.state = 'pending' LIMIT $8) x) >= $8 AS crowded
			FROM unnest($2::bigint[], $3::uuid[]) AS t (id, delivery) JOIN webhooks w ON w.id = t.id
			WHERE w.tenant = $1 AND w.disabled_at IS NULL
		), dropped AS (
			UPDATE webhooks SET dropped = dropped + 1 FROM w WHERE webhooks.id = w.id AND w.crowded
		)
		INSERT INTO deliveries (id, webhook_id, kind, board, room, data)
		SELECT delivery, id, $4::text, $5::text, $6::text, $7::json FROM w WHERE NOT crowded`,
		tenant, hooks, ids, n.Kind, n.Board, n.Room, []byte(n.Data), maxBacklog)
	return err
}

// Delivery is one notice to one webhook.
type Delivery struct {
	ID        string    `json:"id"`
	Kind      string    `json:"kind"`
	Board     *string   `json:"board"`
	Room      *string   `json:"room"`
	CreatedAt time.Time `json:"created_at"`
	// State is pending, delivered, failed or dropped.
	State    string `json:"state"`
	Attempts int    `json:"attempts"`
	// NextAt is when it is tried again.
	NextAt     *time.Time `json:"next_at"`
	FinishedAt *time.Time `json:"finished_at"`
	// Status is what the last attempt was answered, if it was.
	Status *int    `json:"status"`
	Error  *string `json:"error"`

	Data json.RawMessage `json:"-"`
}

const deliveryColumns = `id::text, kind, nullif(board, ''), nullif(room, ''), created_at, state, attempts,
	CASE WHEN state = 'pending' THEN next_at END, finished_at, status, error, data`

func scanDelivery(row pgx.CollectableRow) (Delivery, error) {
	var (
		d    Delivery
		data []byte
	)
	err := row.Scan(&d.ID, &d.Kind, &d.Board, &d.Room, &d.CreatedAt, &d.State, &d.Attempts,
		&d.NextAt, &d.FinishedAt, &d.Status, &d.Error, &data)
	d.CreatedAt, d.Data = d.CreatedAt.UTC(), data
	for _, t := range []*time.Time{d.NextAt, d.FinishedAt} {
		if t != nil {
			*t = t.UTC()
		}
	}
	return d, err
}

// Deliveries lists those of a webhook, the latest first.
func (s *Store) Deliveries(ctx context.Context, tenant, board string, webhook int64, cursor string, limit int) ([]Delivery, string, error) {
	if _, err := s.Webhook(ctx, tenant, board, webhook); err != nil {
		return nil, "", err
	}
	q := &query{args: []any{webhook}}
	sql := `SELECT ` + deliveryColumns + ` FROM deliveries WHERE webhook_id = $1`
	if cursor != "" {
		var (
			at time.Time
			id string
		)
		if err := decodeCursor(cursor, "deliveries", &at, &id); err != nil {
			return nil, "", err
		}
		sql += ` AND (created_at, id) < (` + q.arg(at) + `, ` + q.arg(id) + `::uuid)`
	}
	rows, err := s.pool.Query(ctx, sql+` ORDER BY created_at DESC, id DESC LIMIT `+q.arg(limit+1), q.args...)
	if err != nil {
		return nil, "", explain(err)
	}
	out, err := pgx.CollectRows(rows, scanDelivery)
	if err != nil {
		return nil, "", explain(err)
	}
	out, next := cut(out, limit, func(d Delivery) string { return encodeCursor("deliveries", d.CreatedAt, d.ID) })
	return out, next, nil
}

// DueWebhook is a webhook of any tenant with something to deliver.
type DueWebhook struct {
	Tenant string
	Webhook
}

// Due finds webhooks of all tenants with something to deliver, other than those the
// caller is busy with, in no order.
func (s *Store) Due(ctx context.Context, busy []int64, limit int) ([]DueWebhook, error) {
	rows, err := s.pool.Query(ctx, `SELECT tenant, `+webhookColumns+` FROM webhooks w
		WHERE disabled_at IS NULL AND id <> ALL($1) AND EXISTS (
			SELECT 1 FROM deliveries d WHERE d.webhook_id = w.id AND d.state = 'pending' AND d.next_at <= now())
		ORDER BY random() LIMIT $2`, busy, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (v DueWebhook, err error) {
		err = row.Scan(&v.Tenant, &v.ID, &v.Board, &v.URL, &v.Kinds, &v.CreatedBy, &v.CreatedAt, &v.FailingSince,
			&v.Disabled, &v.DisabledBy, &v.Dropped, &v.Secret)
		return v, err
	})
}

// Claim takes deliveries of a webhook that are due, for no other process to take
// meanwhile, and counts an attempt of each.
func (s *Store) Claim(ctx context.Context, webhook int64, limit int) ([]Delivery, error) {
	rows, err := s.pool.Query(ctx, `
		UPDATE deliveries SET attempts = attempts + 1, next_at = now() + interval '`+deliveryLease+`'
		WHERE id IN (
			SELECT id FROM deliveries WHERE webhook_id = $1 AND state = 'pending' AND next_at <= now()
			ORDER BY next_at LIMIT $2 FOR UPDATE SKIP LOCKED
		) RETURNING `+deliveryColumns, webhook, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanDelivery)
}

// Outcome is how an attempt went.
type Outcome struct {
	OK bool
	// Status is 0 when there was no answer.
	Status int
	Error  string
	// Retry is when to try again. Zero is never.
	Retry time.Duration
}

const dropPending = `UPDATE deliveries SET state = 'dropped', finished_at = now(), data = NULL
	WHERE webhook_id = $1 AND state = 'pending'`

// Finish writes down how an attempt went. It reports whether the webhook was turned
// off for it.
func (s *Store) Finish(ctx context.Context, tenant string, webhook int64, delivery string, o Outcome) (disabled bool, err error) {
	state := "delivered"
	switch {
	case o.OK:
	case o.Retry > 0:
		state = "pending"
	default:
		state = "failed"
	}
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		disabled = false
		if _, err := tx.Exec(ctx, `
			UPDATE deliveries SET state = $3, status = nullif($4::integer, 0), error = nullif($5, ''),
				next_at = now() + make_interval(secs => $6),
				finished_at = CASE WHEN $3 = 'pending' THEN NULL ELSE now() END,
				data = CASE WHEN $3 = 'pending' THEN data END
			WHERE webhook_id = $1 AND id = $2 AND state = 'pending'`,
			webhook, delivery, state, o.Status, o.Error, o.Retry.Seconds()); err != nil {
			return err
		}
		// Written only when it changes, or all deliveries of a webhook would wait for its row.
		if o.OK {
			_, err := tx.Exec(ctx, `UPDATE webhooks SET failing_since = NULL WHERE id = $1 AND failing_since IS NOT NULL`, webhook)
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE webhooks SET failing_since = now() WHERE id = $1 AND failing_since IS NULL`, webhook); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `UPDATE webhooks SET disabled_at = now(), disabled_by = 'failing'
			WHERE id = $1 AND disabled_at IS NULL AND failing_since < now() - interval '`+failingFor+`'`, webhook)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		disabled = true
		_, err = tx.Exec(ctx, dropPending, webhook)
		return err
	})
	if disabled {
		s.ForgetWebhooks(tenant)
	}
	return disabled, err
}

// LogDelivery writes down a delivery that was made without waiting in line.
func (s *Store) LogDelivery(ctx context.Context, webhook int64, d Delivery) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO deliveries (id, webhook_id, kind, board, room, created_at, state, attempts, finished_at, status, error)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
		d.ID, webhook, d.Kind, deref(d.Board), deref(d.Room), d.CreatedAt, d.State, d.Attempts, d.FinishedAt, d.Status, d.Error)
	return err
}

func (s *Store) keepTidy() {
	t := time.NewTicker(tidyInterval)
	defer t.Stop()
	for {
		select {
		case <-s.usage.stop:
			return
		case <-t.C:
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		if err := s.Tidy(ctx); err != nil {
			slog.Warn("old reports and deliveries not removed", "error", err)
		}
		cancel()
	}
}

// Backlog counts what waits to be delivered, for all tenants.
func (s *Store) Backlog(ctx context.Context) (n int64, err error) {
	err = s.pool.QueryRow(ctx, `SELECT count(*) FROM deliveries WHERE state = 'pending'`).Scan(&n)
	return n, err
}
