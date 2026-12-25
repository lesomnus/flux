// Package stats fills the analytics in: it goes around the rooms, counts what came to
// their logs since the last time, and adds it to the row of the day. docs/analytics.md
// says what the numbers mean and how far off they can be.
package stats

import (
	"context"
	"log/slog"
	"math"
	"time"

	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/store"
)

const (
	DefaultInterval = time.Minute
	DefaultRooms    = 50_000
	DefaultBatch    = 20_000

	batchTimeout = time.Minute
	// sampleTimeout is short of a minute, so that a sample is never of another one.
	sampleTimeout = 10 * time.Second
)

type Config struct {
	Store *store.Store
	Log   *slog.Logger
	// Interval is the time between turns. One goes on for that long at most.
	Interval time.Duration
	// Rooms is how many rooms are looked at in one statement.
	Rooms int
	// Batch is about how many events are counted in one transaction.
	Batch int
	// Sockets says how many this server has on each board. Nil samples none.
	Sockets func() map[store.BoardKey]int
	Metrics *metrics.Registry
}

// Counter may run on every server. One of them counts at a time.
type Counter struct {
	Config
	// cursor is the room at which the last turn ended, and began when its round did.
	cursor int64
	began  time.Time

	turns, events, missed *metrics.Counter
}

func New(c Config) *Counter {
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
	m := c.Metrics
	m.Gauge("flux_rollup_age_seconds", "Since when everything is counted for the analytics, in the whole deployment. Every server says the same.", func() float64 {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		at, err := c.Store.StatsAsOf(ctx)
		if err != nil || at == nil {
			return math.NaN()
		}
		return time.Since(*at).Seconds()
	})
	return &Counter{
		Config: c,
		turns:  m.Counter("flux_rollups_total", "Turns of this server at counting for the analytics: done, busy when another one was at it, or failed.", "result"),
		events: m.Counter("flux_rollup_events_total", "Events counted for the analytics."),
		missed: m.Counter("flux_rollup_missed_total", "Events, or holes, that retention removed before they were counted."),
	}
}

// Result is what a turn did.
type Result struct {
	// Busy says that another process was counting, and nothing was done.
	Busy bool
	// Round says that the turn got around all rooms.
	Round          bool
	Rooms          int
	Events, Missed int64
}

// Run counts and samples until ctx ends.
func (c *Counter) Run(ctx context.Context) {
	if c.Sockets != nil {
		go c.sample(ctx)
	}
	t := time.NewTicker(c.Interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		r, err := c.Tick(ctx)
		if ctx.Err() != nil {
			return
		}
		result := "done"
		if err != nil {
			result = "failed"
			c.Log.Error("analytics", "error", err)
		} else if r.Busy {
			result = "busy"
		}
		c.turns.Inc(result)
	}
}

// sample writes the sockets down at the beginning of each minute, by the clock, so that
// those of all servers add up.
func (c *Counter) sample(ctx context.Context) {
	for {
		minute := time.Now().Truncate(time.Minute).Add(time.Minute)
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Until(minute)):
		}
		sctx, cancel := context.WithTimeout(ctx, sampleTimeout)
		if err := c.Store.SampleSockets(sctx, minute, c.Sockets()); err != nil && ctx.Err() == nil {
			c.Log.Warn("sockets not sampled", "error", err)
		}
		cancel()
	}
}

// Tick goes on around the rooms for an interval at most. It rests for as long as it
// worked, so that sends get their share of the database.
func (c *Counter) Tick(ctx context.Context) (Result, error) {
	unlock, err := c.Store.LockStats(ctx, false)
	if err != nil {
		return Result{}, err
	}
	if unlock == nil {
		return Result{Busy: true}, nil
	}
	defer unlock()
	return c.round(ctx, time.Now().Add(c.Interval), true)
}

// All goes around every room once, without a rest, waiting for its turn when another
// process counts.
func (c *Counter) All(ctx context.Context) (Result, error) {
	unlock, err := c.Store.LockStats(ctx, true)
	if err != nil {
		return Result{}, err
	}
	defer unlock()
	c.cursor = 0
	return c.round(ctx, time.Time{}, false)
}

func (c *Counter) round(ctx context.Context, until time.Time, rest bool) (r Result, err error) {
	late := func() bool { return !until.IsZero() && time.Now().After(until) }
	// step does a part of the work, and rests.
	step := func(do func(context.Context) error) error {
		start := time.Now()
		sctx, cancel := context.WithTimeout(ctx, batchTimeout)
		defer cancel()
		if err := do(sctx); err != nil || !rest {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Since(start)):
			return nil
		}
	}
	all := func(do func(context.Context) (bool, error)) error {
		for more := true; more && !late(); {
			if err := step(func(ctx context.Context) (err error) { more, err = do(ctx); return err }); err != nil {
				return err
			}
		}
		return nil
	}

	if err := step(c.Store.CountSockets); err != nil {
		return r, err
	}
	if err := all(c.Store.CountMatters); err != nil {
		return r, err
	}
	// Each turn gets somewhere, however short it is.
	for first := true; first || !late(); first = false {
		if c.cursor == 0 {
			c.began = time.Now()
		}
		var (
			behind       []store.StatsRange
			missed, last int64
		)
		if err := step(func(ctx context.Context) (err error) {
			behind, missed, last, err = c.Store.StatsBehind(ctx, c.cursor, c.Rooms)
			return err
		}); err != nil {
			return r, err
		}
		for i, b := range batches(behind, int64(c.Batch)) {
			if late() && i > 0 {
				return r, nil // these rooms are looked at again
			}
			if err := step(func(ctx context.Context) error { return c.Store.CountStats(ctx, b) }); err != nil {
				return r, err
			}
			for _, v := range b {
				r.Events += v.To - v.From
				c.events.Add(uint64(v.To - v.From))
			}
		}
		r.Rooms += len(behind)
		r.Missed += missed
		c.missed.Add(uint64(missed))
		if c.cursor = last; last == 0 {
			r.Round = true
			break
		}
	}
	if !r.Round {
		return r, nil
	}
	if err := c.Store.StatsDone(ctx, c.began); err != nil {
		return r, err
	}
	return r, all(c.Store.TrimStats)
}

// batches puts ranges together that have about size events, and cuts longer ones.
func batches(ranges []store.StatsRange, size int64) (out [][]store.StatsRange) {
	var (
		batch []store.StatsRange
		n     int64
	)
	flush := func() {
		if len(batch) > 0 {
			out, batch, n = append(out, batch), nil, 0
		}
	}
	for _, r := range ranges {
		for more := &r; more != nil; {
			var part store.StatsRange
			part, more = more.Split(size)
			if n += part.To - part.From; n > size && len(batch) > 0 {
				flush()
				n = part.To - part.From
			}
			batch = append(batch, part)
			if more != nil { // a transaction has a room once
				flush()
			}
		}
	}
	flush()
	return out
}
