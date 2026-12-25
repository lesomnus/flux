// Package retention removes what a board does not want kept any more.
//
// It goes around the rooms at a steady pace instead of watching them, so a room is
// over its limits for as long as a round takes. docs/limits.md says how long.
package retention

import (
	"context"
	"errors"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/store"
)

const (
	DefaultInterval = 30 * time.Second
	DefaultRooms    = 5000
	DefaultBatch    = 1000

	// maxBatches is how much of one room a tick removes before it goes on to the
	// others, so that one that got its first limit does not keep them waiting.
	maxBatches = 100

	batchTimeout = time.Minute

	// expireBatch and maxExpireBatches are of the messages that a tick finds expired.
	expireBatch      = 500
	maxExpireBatches = 10

	// DefaultGone is for how long a board has to be gone before what waits for its
	// staff is dropped, so that a mistake in the directory can be taken back.
	DefaultGone = time.Hour
)

type Config struct {
	Store     *store.Store
	Directory directory.Directory
	Log       *slog.Logger
	// Interval is the time between ticks.
	Interval time.Duration
	// Rooms is how many rooms a tick looks at.
	Rooms int
	// Batch is about how many events are removed in one transaction.
	Batch int
	// Gone is [DefaultGone] when it is 0.
	Gone time.Duration
	// Metrics is where what was removed is counted. Nil counts nothing.
	Metrics *metrics.Registry
}

// Sweeper is not safe for concurrent use. Any number of them may work on one
// database.
type Sweeper struct {
	Config
	cursor int64 // the room that the last tick ended at
	// gone is since when the directory has said at every look that there is no such board.
	gone map[store.BoardKey]time.Time

	ticks, rooms, events, bytes, failed, expired *metrics.Counter

	// began is when the circle under way was begun, and seen when the last one that got
	// around was, in Unix nanoseconds: since then every room was looked at.
	began time.Time
	seen  atomic.Int64
}

func New(c Config) *Sweeper {
	if c.Log == nil {
		c.Log = slog.Default()
	}
	if c.Interval <= 0 {
		c.Interval = DefaultInterval
	}
	if c.Rooms <= 0 {
		c.Rooms = DefaultRooms
	}
	if c.Batch <= 0 {
		c.Batch = DefaultBatch
	}
	if c.Gone <= 0 {
		c.Gone = DefaultGone
	}
	m := c.Metrics
	s := &Sweeper{
		Config: c,
		gone:   map[store.BoardKey]time.Time{},
		ticks:  m.Counter("flux_sweeps_total", "Turns of this server at sweeping: done, busy when another one was at it, or failed.", "result"),
		rooms:  m.Counter("flux_sweep_rooms_total", "Rooms looked at."),
		events: m.Counter("flux_sweep_events_total", "Events removed."),
		bytes:  m.Counter("flux_sweep_bytes_total", "Bytes of body and content removed."),
		failed: m.Counter("flux_sweep_failed_rooms_total", "Rooms that could not be swept."),
		began:  time.Now(),

		expired: m.Counter("flux_sweep_expired_total", "Messages taken away since their own time was over."),
	}
	s.seen.Store(s.began.UnixNano())
	m.Gauge("flux_sweep_age_seconds", "How long ago this server began the last circle around the rooms that it finished, or itself was started: retention is behind by as much.", func() float64 {
		return time.Since(time.Unix(0, s.seen.Load())).Seconds()
	})
	return s
}

// Result is what a tick or a pass did.
type Result struct {
	// Busy says that another process was sweeping, and nothing was done.
	Busy bool
	// Rooms were looked at, of which Swept lost something.
	Rooms  int
	Swept  int
	Events int64
	Bytes  int64
	// Failed is how many rooms could not be dealt with. They were logged.
	Failed int
}

// Run ticks until ctx ends.
func (s *Sweeper) Run(ctx context.Context) {
	t := time.NewTicker(s.Interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		start := time.Now()
		r, err := s.Tick(ctx)
		if ctx.Err() != nil {
			return
		}
		result := "done"
		if err != nil {
			result = "failed"
			s.Log.Error("sweep", "error", err)
		} else if r.Busy {
			result = "busy"
		}
		s.ticks.Inc(result)
		s.rooms.Add(uint64(r.Rooms))
		s.events.Add(uint64(r.Events))
		s.bytes.Add(uint64(r.Bytes))
		s.failed.Add(uint64(r.Failed))
		if r.Events > 0 {
			s.Log.Info("swept", "rooms", r.Swept, "events", r.Events, "bytes", r.Bytes, "took", time.Since(start))
		}
	}
}

// Tick deals with the next few rooms, and starts over after the last one.
func (s *Sweeper) Tick(ctx context.Context) (Result, error) {
	var r Result
	unlock, err := s.Store.LockSweep(ctx, false)
	if err != nil {
		return r, err
	}
	if unlock == nil {
		return Result{Busy: true}, nil
	}
	defer unlock()
	s.cursor, err = s.page(ctx, s.cursor, maxBatches, &r, nil)
	if err == nil && s.cursor == 0 {
		s.seen.Store(s.began.UnixNano())
		s.began = time.Now()
	}
	return r, errors.Join(err, s.dropHeld(ctx), s.expire(ctx))
}

// expire takes away the messages whose time is over, which their senders chose.
func (s *Sweeper) expire(ctx context.Context) error {
	for range maxExpireBatches {
		n, err := s.Store.Expire(ctx, expireBatch)
		s.expired.Add(uint64(n))
		if err != nil || n < expireBatch {
			return err
		}
	}
	return nil
}

// dropHeld empties the review queues of boards that are gone. Only the directory's
// own word counts, given at every look for a while: a directory that does not answer
// starts the wait anew.
func (s *Sweeper) dropHeld(ctx context.Context) error {
	boards, err := s.Store.HeldBoards(ctx)
	if err != nil {
		return err
	}
	now, gone := time.Now(), map[store.BoardKey]time.Time{}
	for _, k := range boards {
		b, err := s.Directory.Board(ctx, k.Board)
		if err == nil && b.Tenant == k.Tenant || err != nil && !errors.Is(err, directory.ErrNotFound) {
			continue
		}
		since, ok := s.gone[k]
		if !ok {
			since = now
		}
		gone[k] = since
		if now.Sub(since) < s.Gone {
			continue
		}
		n, err := s.Store.DropHeld(ctx, k)
		if err != nil {
			return err
		}
		s.Log.Info("dropped what waited for staff on a board that is gone", "tenant", k.Tenant, "board", k.Board, "messages", n)
	}
	s.gone = gone
	return nil
}

// All goes over every room once, waiting for its turn when another process sweeps,
// and does not leave a room before it is within its limits. It calls report, when
// there is one, for each room that lost something.
func (s *Sweeper) All(ctx context.Context, report func(store.RoomKey, store.Swept)) (Result, error) {
	var r Result
	unlock, err := s.Store.LockSweep(ctx, true)
	if err != nil {
		return r, err
	}
	defer unlock()
	if err := s.expire(ctx); err != nil {
		return r, err
	}
	for cursor := int64(0); ; {
		if cursor, err = s.page(ctx, cursor, 0, &r, report); err != nil || cursor == 0 {
			return r, err
		}
	}
}

// page deals with the rooms after the cursor and returns where it got to. With
// batches it is the most of them one room gets.
func (s *Sweeper) page(ctx context.Context, cursor int64, batches int, r *Result, report func(store.RoomKey, store.Swept)) (int64, error) {
	rooms, next, err := s.Store.RoomSizes(ctx, cursor, s.Rooms)
	if err != nil {
		return cursor, err
	}
	boards := map[string]*directory.Board{}
	now := time.Now()
	for i := range rooms {
		room := &rooms[i]
		if err := ctx.Err(); err != nil {
			return cursor, err
		}
		r.Rooms++
		b := s.board(ctx, boards, room.Key.Board)
		// What a board that is gone, or that is somebody else's now, had in it is kept.
		if b == nil || b.Tenant != room.Key.Tenant || !room.Over(b.Retention, now) {
			continue
		}
		got, err := s.room(ctx, room.Key, b.Retention, batches)
		if got.Events > 0 {
			r.Swept++
			r.Events += got.Events
			r.Bytes += got.Bytes
			if report != nil {
				report(room.Key, got)
			}
		}
		if err != nil {
			if ctx.Err() != nil {
				return cursor, ctx.Err()
			}
			r.Failed++
			s.Log.Warn("room not swept", "tenant", room.Key.Tenant, "board", room.Key.Board, "room", room.Key.Room, "error", err)
		}
	}
	return next, nil
}

// room sweeps in batches, between which the room takes sends.
func (s *Sweeper) room(ctx context.Context, k store.RoomKey, limits directory.Retention, batches int) (store.Swept, error) {
	var sum store.Swept
	for n := 1; ; n++ {
		bctx, cancel := context.WithTimeout(ctx, batchTimeout)
		got, err := s.Store.SweepRoom(bctx, k, limits, s.Batch)
		cancel()
		sum.Events += got.Events
		sum.Bytes += got.Bytes
		sum.More = got.More
		if err != nil || !got.More || n == batches {
			return sum, err
		}
	}
}

// board looks each board up once a page. One that the directory cannot tell about
// now is left for the next round.
func (s *Sweeper) board(ctx context.Context, known map[string]*directory.Board, id string) *directory.Board {
	b, ok := known[id]
	if !ok {
		var err error
		if b, err = s.Directory.Board(ctx, id); err != nil {
			b = nil
			if !errors.Is(err, directory.ErrNotFound) {
				s.Log.Warn("board not swept", "board", id, "error", err)
			}
		}
		known[id] = b
	}
	return b
}
