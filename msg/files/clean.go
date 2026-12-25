package files

import (
	"context"
	"log/slog"
	"math"
	"sync"
	"time"

	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/store"
)

const (
	// DefaultCleanInterval is the time between two rounds of a [Cleaner].
	DefaultCleanInterval = 30 * time.Second

	cleanBatch = 100
	// cleanRounds is how many batches a round has at most.
	cleanRounds  = 100
	cleanAtOnce  = 8
	cleanTimeout = 10 * time.Second
)

// Cleaner removes the bytes of files that nobody can get any more. Every server of a
// deployment has one, and they take different files.
type Cleaner struct {
	store    *store.Store
	from     Backend
	log      *slog.Logger
	interval time.Duration
	removed  *metrics.Counter
}

func NewCleaner(st *store.Store, from Backend, interval time.Duration, log *slog.Logger, m *metrics.Registry) *Cleaner {
	if interval <= 0 {
		interval = DefaultCleanInterval
	}
	if log == nil {
		log = slog.Default()
	}
	m.Gauge("flux_files_backlog", "Files of the whole deployment whose bytes are due to be removed.", func() float64 {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		n, err := st.FilesDue(ctx)
		if err != nil {
			return math.NaN()
		}
		return float64(n)
	})
	return &Cleaner{
		store: st, from: from, log: log, interval: interval,
		removed: m.Counter("flux_files_removed_total", "Files removed from their store, or not, by result.", "result"),
	}
}

// Run cleans until ctx ends.
func (c *Cleaner) Run(ctx context.Context) {
	t := time.NewTicker(c.interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		if n, err := c.Clean(ctx); err != nil && ctx.Err() == nil {
			c.log.Warn("files not removed; they are tried again in some minutes", "removed", n, "error", err)
		}
	}
}

// Clean removes what is to be removed now, and returns how many files that were. It
// stops at the first batch with a failure in it: the store is likely away.
func (c *Cleaner) Clean(ctx context.Context) (int, error) {
	total := 0
	for range cleanRounds {
		gone, err := c.store.GoneFiles(ctx, cleanBatch)
		if err != nil || len(gone) == 0 {
			return total, err
		}
		var (
			mu     sync.Mutex
			done   []string
			failed error
			wg     sync.WaitGroup
			slots  = make(chan struct{}, cleanAtOnce)
		)
		for _, f := range gone {
			slots <- struct{}{}
			wg.Go(func() {
				defer func() { <-slots }()
				ctx, cancel := context.WithTimeout(ctx, cleanTimeout)
				defer cancel()
				err := c.from.Delete(ctx, Key(f.Board, f.ID))
				mu.Lock()
				defer mu.Unlock()
				if err != nil {
					failed = err
					c.removed.Inc("failed")
					return
				}
				done = append(done, f.ID)
				c.removed.Inc("removed")
			})
		}
		wg.Wait()
		if len(done) > 0 {
			if err := c.store.ForgetFiles(ctx, done); err != nil {
				return total, err
			}
		}
		total += len(done)
		if failed != nil {
			return total, failed
		}
	}
	return total, nil
}
