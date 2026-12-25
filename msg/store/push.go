package store

import (
	"context"
	"net/url"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/lesomnus/flux/msg/session"
)

const (
	// maxBrowsers is of one participant on a board.
	maxBrowsers = 10
	// pushLease is when another process takes a push message for abandoned.
	pushLease = "1 minute"
	// keptPushes is for how long a push message is tried at most.
	keptPushes = "1 day"

	// deadSubscriptions removes what did nothing but fail for two weeks, and browsers that
	// did not register again for half a year.
	deadSubscriptions = `DELETE FROM push_subscriptions
		WHERE failing_since < now() - interval '14 days' OR seen_at < now() - interval '180 days'`
)

// VAPIDKey is the private key of a tenant. The fresh one becomes it when there is none.
func (s *Store) VAPIDKey(ctx context.Context, tenant string, fresh func() ([]byte, error)) ([]byte, error) {
	read := func() (keys [][]byte, err error) {
		rows, err := s.pool.Query(ctx, `SELECT private FROM vapid_keys WHERE tenant = $1`, tenant)
		if err != nil {
			return nil, err
		}
		return pgx.CollectRows(rows, pgx.RowTo[[]byte])
	}
	if keys, err := read(); err != nil || len(keys) > 0 {
		if err != nil {
			return nil, err
		}
		return keys[0], nil
	}
	key, err := fresh()
	if err != nil {
		return nil, err
	}
	// The other one's if two come at once: an update that changes nothing answers it.
	err = s.pool.QueryRow(ctx, `INSERT INTO vapid_keys AS v (tenant, private) VALUES ($1, $2)
		ON CONFLICT (tenant) DO UPDATE SET private = v.private RETURNING private`, tenant, key).Scan(&key)
	return key, err
}

// Browser is where push messages for somebody go.
type Browser struct {
	Endpoint string
	P256dh   []byte
	Auth     []byte
}

// AddBrowser has push messages of a board for a participant go to a browser, and to it
// for nobody else.
func (s *Store) AddBrowser(ctx context.Context, tenant, board string, p *session.Participant, b Browser) error {
	if err := s.ensureParticipant(ctx, tenant, p); err != nil {
		return err
	}
	return explain(pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// What is on its way for who had the browser before goes with the row.
		if _, err := tx.Exec(ctx, `DELETE FROM push_subscriptions
			WHERE tenant = $1 AND board = $2 AND endpoint = $3 AND participant_id <> $4`, tenant, board, b.Endpoint, p.ID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO push_subscriptions (tenant, board, participant_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4, $5, $6)
			ON CONFLICT (tenant, board, endpoint) DO UPDATE SET participant_id = excluded.participant_id,
				p256dh = excluded.p256dh, auth = excluded.auth, seen_at = now()`,
			tenant, board, p.ID, b.Endpoint, b.P256dh, b.Auth); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `DELETE FROM push_subscriptions WHERE id IN (
			SELECT id FROM push_subscriptions WHERE tenant = $1 AND participant_id = $2 AND board = $3
			ORDER BY seen_at DESC, id DESC OFFSET $4)`, tenant, p.ID, board, maxBrowsers)
		return err
	}))
}

// RemoveBrowser ends that. Who knows the endpoint is who has the browser.
func (s *Store) RemoveBrowser(ctx context.Context, tenant, board, endpoint string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM push_subscriptions WHERE tenant = $1 AND board = $2 AND endpoint = $3`,
		tenant, board, endpoint)
	return explain(err)
}

// Push is a push message on its way to a browser of a participant of any tenant.
type Push struct {
	ID           int64
	Tenant       string
	Board        string
	Room         int64
	Payload      []byte
	Attempts     int
	Created      time.Time
	Subscription int64
	Browser
	// Key is the private key of the tenant.
	Key []byte
	// Gone says that the message it is about is not to be read any more.
	Gone bool
}

// ClaimPushes takes push messages that are due, for no other process to take
// meanwhile, and counts an attempt of each.
func (s *Store) ClaimPushes(ctx context.Context, limit int) ([]Push, error) {
	rows, err := s.pool.Query(ctx, `
		WITH taken AS (
			UPDATE pushes SET attempts = attempts + 1, next_at = now() + interval '`+pushLease+`'
			WHERE id IN (SELECT id FROM pushes WHERE next_at <= now() ORDER BY next_at LIMIT $1 FOR UPDATE SKIP LOCKED)
			RETURNING *
		)
		SELECT t.id, t.tenant, s.board, t.room_id, t.payload, t.attempts, t.created_at, s.id, s.endpoint, s.p256dh, s.auth, v.private,
			NOT EXISTS (SELECT 1 FROM events e WHERE e.room_id = t.room_id AND e.seq = t.seq AND `+notifiable+`)
		FROM taken t JOIN push_subscriptions s ON s.id = t.subscription_id AND s.tenant = t.tenant
		JOIN vapid_keys v ON v.tenant = t.tenant`, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (p Push, err error) {
		err = row.Scan(&p.ID, &p.Tenant, &p.Board, &p.Room, &p.Payload, &p.Attempts, &p.Created, &p.Subscription,
			&p.Endpoint, &p.P256dh, &p.Auth, &p.Key, &p.Gone)
		return p, err
	})
}

// PushOutcome is what became of an attempt.
type PushOutcome int

const (
	// PushDone is that it was taken, or that nobody needs it any more.
	PushDone PushOutcome = iota
	// PushRefused is that it will never be taken.
	PushRefused
	// PushGone is that the browser does not want any more.
	PushGone
	// PushRetry is to try again.
	PushRetry
)

// FinishPush writes down how an attempt went.
func (s *Store) FinishPush(ctx context.Context, p *Push, o PushOutcome, retry time.Duration) error {
	b := &pgx.Batch{}
	if o == PushGone {
		// The push message goes with it.
		b.Queue(`DELETE FROM push_subscriptions WHERE id = $1 AND tenant = $2`, p.Subscription, p.Tenant)
		return s.pool.SendBatch(ctx, b).Close()
	}
	if o == PushRetry {
		b.Queue(`UPDATE pushes SET next_at = now() + make_interval(secs => $3) WHERE id = $1 AND tenant = $2`,
			p.ID, p.Tenant, retry.Seconds())
	} else {
		b.Queue(`DELETE FROM pushes WHERE id = $1 AND tenant = $2`, p.ID, p.Tenant)
	}
	if o == PushDone && !p.Gone {
		b.Queue(`UPDATE push_subscriptions SET failing_since = NULL WHERE id = $1 AND tenant = $2 AND failing_since IS NOT NULL`,
			p.Subscription, p.Tenant)
	} else if o != PushDone {
		b.Queue(`UPDATE push_subscriptions SET failing_since = now() WHERE id = $1 AND tenant = $2 AND failing_since IS NULL`,
			p.Subscription, p.Tenant)
	}
	return s.pool.SendBatch(ctx, b).Close()
}

// PushBacklog counts what waits to be pushed, for all tenants.
func (s *Store) PushBacklog(ctx context.Context) (n int64, err error) {
	err = s.pool.QueryRow(ctx, `SELECT count(*) FROM pushes`).Scan(&n)
	return n, err
}

// notifications writes what a participant asked to be told of, and where.
func (x *exporter) notifications(ctx context.Context, participant string) error {
	type levelLine struct {
		Kind  string    `json:"kind"`
		Board string    `json:"board"`
		Level string    `json:"level"`
		At    time.Time `json:"at"`
	}
	err := export(x, func(last *levelLine) ([]levelLine, error) {
		board := ""
		if last != nil {
			board = last.Board
		}
		rows, err := x.s.pool.Query(ctx, `SELECT 'notifications', board, level, updated_at FROM notify_prefs
			WHERE tenant = $1 AND participant_id = $2 AND board > $3 ORDER BY board LIMIT $4`, x.tenant, participant, board, exportPage)
		if err != nil {
			return nil, err
		}
		return pgx.CollectRows(rows, func(row pgx.CollectableRow) (v levelLine, err error) {
			err = row.Scan(&v.Kind, &v.Board, &v.Level, &v.At)
			v.At = v.At.UTC()
			return v, err
		})
	}, func(v *levelLine) any { return v })
	if err != nil {
		return err
	}
	type followLine struct {
		Kind      string    `json:"kind"`
		Board     string    `json:"board"`
		Room      string    `json:"room"`
		Following bool      `json:"following"`
		At        time.Time `json:"at"`
	}
	err = export(x, func(last *followLine) ([]followLine, error) {
		board, room := "", ""
		if last != nil {
			board, room = last.Board, last.Room
		}
		rows, err := x.s.pool.Query(ctx, `SELECT 'follow', board, room, following, updated_at FROM follows
			WHERE tenant = $1 AND participant_id = $2 AND (board, room) > ($3, $4) ORDER BY board, room LIMIT $5`,
			x.tenant, participant, board, room, exportPage)
		if err != nil {
			return nil, err
		}
		return pgx.CollectRows(rows, func(row pgx.CollectableRow) (v followLine, err error) {
			err = row.Scan(&v.Kind, &v.Board, &v.Room, &v.Following, &v.At)
			v.At = v.At.UTC()
			return v, err
		})
	}, func(v *followLine) any { return v })
	if err != nil {
		return err
	}
	type pushLine struct {
		Kind    string    `json:"kind"`
		Board   string    `json:"board"`
		Service string    `json:"service"`
		At      time.Time `json:"at"`
		Seen    time.Time `json:"seen_at"`

		id int64
	}
	return export(x, func(last *pushLine) ([]pushLine, error) {
		id := int64(0)
		if last != nil {
			id = last.id
		}
		rows, err := x.s.pool.Query(ctx, `SELECT 'push', board, endpoint, created_at, seen_at, id FROM push_subscriptions
			WHERE tenant = $1 AND participant_id = $2 AND id > $3 ORDER BY id LIMIT $4`, x.tenant, participant, id, exportPage)
		if err != nil {
			return nil, err
		}
		return pgx.CollectRows(rows, func(row pgx.CollectableRow) (v pushLine, err error) {
			err = row.Scan(&v.Kind, &v.Board, &v.Service, &v.At, &v.Seen, &v.id)
			// Not the rest: whoever has it can send there.
			if u, err := url.Parse(v.Service); err == nil {
				v.Service = u.Host
			}
			v.At, v.Seen = v.At.UTC(), v.Seen.UTC()
			return v, err
		})
	}, func(v *pushLine) any { return v })
}
