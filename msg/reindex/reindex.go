// Package reindex fills the search index in for boards that turned search on when
// they had messages already, and erases it for those that turned it off. What is sent
// meanwhile is indexed by the send itself.
package reindex

import (
	"context"
	"errors"
	"log/slog"
	"math"
	"time"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/store"
)

const (
	DefaultInterval = 30 * time.Second

	// fillBatch is how many messages go in one transaction, while which their room
	// takes no sends.
	fillBatch    = 200
	eraseBatch   = 5000
	batchTimeout = time.Minute
	// saveEvery is how many rooms are done again when a server is stopped.
	saveEvery = 100
)

type Config struct {
	Store     *store.Store
	Directory directory.Directory
	Log       *slog.Logger
	Interval  time.Duration
	// Grace is how long a board has to be searched before it is filled in. Zero is
	// [store.SearchGrace].
	Grace time.Duration
	// Again is the id of a board to fill in from the start, whatever is there.
	Again string
	// Eager leaves no pause between batches.
	Eager   bool
	Metrics *metrics.Registry
}

// Filler may run on every server. One of them works at a time.
type Filler struct {
	Config
	filled *metrics.Counter
}

func New(c Config) *Filler {
	if c.Log == nil {
		c.Log = slog.Default()
	}
	if c.Interval <= 0 {
		c.Interval = DefaultInterval
	}
	if c.Grace <= 0 {
		c.Grace = store.SearchGrace
	}
	c.Metrics.Gauge("flux_search_backlog_boards", "Boards of the whole deployment whose search index is still to be filled in or erased.", func() float64 {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		boards, err := c.Store.SearchBoards(ctx)
		if err != nil {
			return math.NaN()
		}
		n := 0
		for _, b := range boards {
			if b.Off || !b.Filled {
				n++
			}
		}
		return float64(n)
	})
	return &Filler{Config: c, filled: c.Metrics.Counter("flux_search_filled_total", "Messages of before that this server added to the search index.")}
}

// Run looks for boards to work on until ctx ends.
func (f *Filler) Run(ctx context.Context) {
	t := time.NewTicker(f.Interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		if err := f.Tick(ctx, false); err != nil && ctx.Err() == nil {
			f.Log.Error("search index", "error", err)
		}
	}
}

// Tick does all there is to do, unless another process is at it and it is not to wait.
func (f *Filler) Tick(ctx context.Context, wait bool) error {
	unlock, err := f.Store.LockFill(ctx, wait)
	if err != nil || unlock == nil {
		return err
	}
	defer unlock()
	boards, err := f.Store.SearchBoards(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for _, b := range boards {
		if f.Again != "" && b.Board == f.Again && !b.Off {
			if err := f.Store.FilledSearch(ctx, b, 0, false); err != nil {
				return err
			}
			b.Cursor, b.Filled = 0, false
		}
		if err := f.board(ctx, b); err != nil {
			errs = append(errs, err)
		}
		if ctx.Err() != nil {
			break
		}
	}
	return errors.Join(errs...)
}

func (f *Filler) board(ctx context.Context, b store.SearchBoard) error {
	if !b.Off {
		// One that is not in the directory is left as it is, like its rooms are.
		d, err := f.Directory.Board(ctx, b.Board)
		if err == nil && d.Tenant == b.Tenant && !d.Features.Search {
			f.Log.Info("search is off, erasing the index", "tenant", b.Tenant, "board", b.Board)
			if err := f.Store.StopSearch(ctx, b); err != nil {
				return err
			}
			b.Off = true
		}
	}
	switch {
	case b.Off:
		for {
			var more bool
			err := f.batch(ctx, func(ctx context.Context) (err error) {
				more, err = f.Store.EraseSearch(ctx, b, eraseBatch)
				return err
			})
			if err != nil || !more {
				return err
			}
		}
	case b.Filled || b.Age < f.Grace:
		return nil
	}
	return f.fill(ctx, b)
}

func (f *Filler) fill(ctx context.Context, b store.SearchBoard) error {
	start, messages := time.Now(), 0
	rooms, err := f.Store.RoomsAfter(ctx, b.Tenant, b.Board, b.Cursor)
	if err != nil {
		return err
	}
	for i, room := range rooms {
		for before := int64(math.MaxInt64); before > 0; {
			err := f.batch(ctx, func(ctx context.Context) error {
				n, next, err := f.Store.FillSearch(ctx, b, room, before, fillBatch)
				if err == nil {
					before = next
					messages += n
					f.filled.Add(uint64(n))
				}
				return err
			})
			if err != nil {
				return err
			}
		}
		if (i+1)%saveEvery == 0 {
			if err := f.Store.FilledSearch(ctx, b, room, false); err != nil {
				return err
			}
			// It may have been turned off since.
			if d, err := f.Directory.Board(ctx, b.Board); err == nil && !d.Features.Search {
				return nil
			}
		}
	}
	last := b.Cursor
	if len(rooms) > 0 {
		last = rooms[len(rooms)-1]
	}
	if err := f.Store.FilledSearch(ctx, b, last, true); err != nil {
		return err
	}
	f.Log.Info("search index filled", "tenant", b.Tenant, "board", b.Board, "rooms", len(rooms), "messages", messages, "took", time.Since(start))
	return nil
}

// batch rests for as long as it worked, so that sends get their share of the database.
func (f *Filler) batch(ctx context.Context, do func(context.Context) error) error {
	start := time.Now()
	bctx, cancel := context.WithTimeout(ctx, batchTimeout)
	defer cancel()
	if err := do(bctx); err != nil || f.Eager {
		return err
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(time.Since(start)):
		return nil
	}
}
