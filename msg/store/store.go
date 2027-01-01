// Package store keeps rooms and their event logs in PostgreSQL.
//
// Every query names a tenant, or a room id that was resolved under one.
package store

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/lesomnus/flux/msg/moderation"
)

const (
	// RoomCacheTTL is for how long a send may use a room's id and policy without
	// asking the database.
	RoomCacheTTL = 10 * time.Second

	participantCacheTTL = time.Hour
	// settingsCacheTTL is of blocklists and webhooks. A change is told to other
	// processes, so this is how late one is that did not hear.
	settingsCacheTTL = 30 * time.Second
	cacheSize        = 100_000
)

type Store struct {
	pool         *pgxpool.Pool
	rooms        *cache[RoomKey, Room]
	participants *cache[participantKey, string] // to the name last written
	users        *cache[participantKey, string] // to the site's own id
	standings    *cache[participantKey, *Standing]
	// joined is who has a marker in the room by now.
	joined     *cache[joinedKey, struct{}]
	members    *cache[joinedKey, Membership]
	usage      *usageCounter
	blocklists *cache[boardKey, *moderation.Blocklist]
	webhooks   *cache[string, []Webhook] // by tenant
	guards     *cache[boardKey, json.RawMessage]
	firstSeen  *cache[participantKey, time.Time]
	searched   *cache[boardKey, searchedBoard]
	searches   chan struct{} // of those under way
	emoji      *cache[boardKey, map[string]bool]
	// searchTimeout is of each statement of a search.
	searchTimeout time.Duration
	searchRecent  int

	writers writers
	stored  func(RoomKey, []*Event) // see OnStored
}

// Open connects to the database and brings its schema up to date.
func Open(ctx context.Context, url string) (*Store, error) {
	c, err := poolConfig(url)
	if err != nil {
		return nil, err
	}
	pool, err := pgxpool.NewWithConfig(ctx, c)
	if err != nil {
		return nil, err
	}
	if err := migrate(ctx, pool); err != nil {
		pool.Close()
		return nil, fmt.Errorf("migrate: %w", err)
	}
	s := &Store{
		pool:         pool,
		rooms:        newCache[RoomKey, Room](cacheSize, RoomCacheTTL),
		participants: newCache[participantKey, string](cacheSize, participantCacheTTL),
		users:        newCache[participantKey, string](cacheSize, participantCacheTTL),
		standings:    newCache[participantKey, *Standing](cacheSize, StandingCacheTTL),
		joined:       newCache[joinedKey, struct{}](cacheSize, participantCacheTTL),
		members:      newCache[joinedKey, Membership](cacheSize, MemberCacheTTL),
		usage:        newUsageCounter(),
		blocklists:   newCache[boardKey, *moderation.Blocklist](cacheSize, settingsCacheTTL),
		webhooks:     newCache[string, []Webhook](cacheSize, settingsCacheTTL),
		guards:       newCache[boardKey, json.RawMessage](cacheSize, settingsCacheTTL),
		firstSeen:    newCache[participantKey, time.Time](cacheSize, participantCacheTTL),
		searched:     newCache[boardKey, searchedBoard](cacheSize, searchedCacheTTL),
		emoji:        newCache[boardKey, map[string]bool](cacheSize, settingsCacheTTL),
		searches:     make(chan struct{}, max(1, pool.Config().MaxConns/4)),

		searchTimeout: SearchTimeout,
		searchRecent:  defaultSearchRecent,

		writers: writers{waiting: map[int64][]*write{}, slots: make(chan struct{}, max(1, pool.Config().MaxConns*3/4))},
	}
	go s.countUsage()
	go s.keepTidy()
	return s, nil
}

// poolSize is of a pool whose URL does not say. That of pgx goes by the CPUs of this
// machine, which say nothing of the database's.
const poolSize = 20

func poolConfig(url string) (*pgxpool.Config, error) {
	c, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, err
	}
	// ParseConfig takes the setting out of what it leaves, so only the text tells.
	if !strings.Contains(url, "pool_max_conns") {
		c.MaxConns = poolSize
	}
	c.BeforeConnect = func(_ context.Context, cc *pgx.ConnConfig) error {
		readTLSAgain(url, cc)
		return nil
	}
	return c, nil
}

// readTLSAgain gives a connection about to be made the TLS settings of the URL as
// the files it names are by now: sslrootcert, sslcert and sslkey. So a CA that was
// replaced, in a mounted ConfigMap for one, is followed without a restart.
// Connections that are open keep what they were made with.
//
// Files that cannot be read leave the settings of the start, as it was before
// anything was read twice.
func readTLSAgain(url string, cc *pgx.ConnConfig) {
	fresh, err := pgxpool.ParseConfig(url)
	if err != nil {
		slog.Warn("TLS files of the database not read again", "error", err)
		return
	}
	cc.TLSConfig = fresh.ConnConfig.TLSConfig
	cc.Fallbacks = fresh.ConnConfig.Fallbacks
}

// connConfig is of a connection beside the pool, made as the pool makes its own.
func (s *Store) connConfig(ctx context.Context) (*pgx.ConnConfig, error) {
	c := s.pool.Config()
	if c.BeforeConnect != nil {
		if err := c.BeforeConnect(ctx, c.ConnConfig); err != nil {
			return nil, err
		}
	}
	return c.ConnConfig, nil
}

// Close writes down the usage counted since the last time and disconnects.
func (s *Store) Close() {
	s.usage.close()
	s.pool.Close()
}

func (s *Store) Ping(ctx context.Context) error { return s.pool.Ping(ctx) }

//go:embed migrations/*.sql
var migrations embed.FS

// migrationLock serializes the migrations of servers that start together.
const migrationLock = 0x666c7578 // "flux"

func migrate(ctx context.Context, pool *pgxpool.Pool) error {
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, int64(migrationLock)); err != nil {
			return err
		}
		// While an ALTER TABLE waits for a long query, such as a backup, every other one
		// waits behind it. Better to fail, and start again.
		if _, err := tx.Exec(ctx, `SET LOCAL lock_timeout = '10s'`); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS flux_migrations (
			name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`); err != nil {
			return err
		}
		names, err := fs.Glob(migrations, "migrations/*.sql") // sorted
		if err != nil {
			return err
		}
		for _, name := range names {
			sql, err := migrations.ReadFile(name)
			if err != nil {
				return err
			}
			tag, err := tx.Exec(ctx, `INSERT INTO flux_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING`,
				strings.TrimPrefix(name, "migrations/"))
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				continue
			}
			if _, err := tx.Exec(ctx, string(sql)); err != nil {
				return fmt.Errorf("%s: %w", name, err)
			}
		}
		return nil
	})
}

// Refusal is an answer of "no" that the caller can do something about. Any other
// error of the store is an outage.
type Refusal struct {
	// Code is an error code of the protocol.
	Code    string
	Message string
	// EventID is the standing reaction when Code is "already" because of one.
	EventID string
}

func (r *Refusal) Error() string { return r.Code + ": " + r.Message }

func refuse(code, format string, args ...any) error {
	return &Refusal{Code: code, Message: fmt.Sprintf(format, args...)}
}

// explain turns what PostgreSQL says about bad values into a [Refusal].
func explain(err error) error {
	var pg *pgconn.PgError
	if errors.As(err, &pg) && (strings.HasPrefix(pg.Code, "22") || strings.HasPrefix(pg.Code, "54")) {
		return refuse("invalid", "the database refused a value: %s", pg.Message)
	}
	return err
}
