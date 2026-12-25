package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"slices"
	"strconv"
	"text/tabwriter"
	"time"

	"github.com/lesomnus/flux/msg/api"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/ratelimit"
	"github.com/lesomnus/flux/msg/retention"
	"github.com/lesomnus/flux/msg/store"
)

// softConfig is the settings of the soft limits: rates and retention.
type softConfig struct {
	limits        api.Limits
	sweep         bool
	sweepInterval time.Duration
	sweepRooms    int
	sweepBatch    int
}

// flags registers the settings of `flux serve`. A bad variable is an error of what
// it returns.
func (c *softConfig) flags(fs *flag.FlagSet, getenv func(string) string) error {
	var errs []error
	env := func(name string, read func(string) error) {
		if v := getenv(name); v != "" {
			if err := read(v); err != nil {
				errs = append(errs, fmt.Errorf("%s: %w", name, err))
			}
		}
	}
	rate := func(p *ratelimit.Rate, flag, name, fallback, usage string) {
		r := ratelimit.MustParse(fallback)
		env(name, func(v string) error { return r.UnmarshalText([]byte(v)) })
		fs.TextVar(p, flag, r, usage+", as N/s, N/m or N/h with :BURST or without, or off ($"+name+")")
	}
	rate(&c.limits.Sessions, "rate-sessions", "FLUX_RATE_SESSIONS", "300/m:100", "sessions opened per client address")
	rate(&c.limits.Sockets, "rate-sockets", "FLUX_RATE_SOCKETS", "300/m:100", "sockets opened per client address")
	rate(&c.limits.Typing, "rate-typing", "FLUX_RATE_TYPING", "2/s:10", "typing signals per socket")
	rate(&c.limits.Searches, "rate-searches", "FLUX_RATE_SEARCHES", "60/m:20", "searches per participant, or per client address without one")
	fs.StringVar(&c.limits.ClientIPHeader, "client-ip-header", getenv("FLUX_CLIENT_IP_HEADER"),
		"header in which the proxy in front tells the client's address ($FLUX_CLIENT_IP_HEADER)")

	sweep, interval, rooms := true, retention.DefaultInterval, retention.DefaultRooms
	env("FLUX_SWEEP", func(v string) (err error) { sweep, err = strconv.ParseBool(v); return })
	env("FLUX_SWEEP_INTERVAL", func(v string) (err error) { interval, err = time.ParseDuration(v); return })
	env("FLUX_SWEEP_ROOMS", func(v string) (err error) { rooms, err = strconv.Atoi(v); return })
	fs.BoolVar(&c.sweep, "sweep", sweep, "apply the retention of boards ($FLUX_SWEEP)")
	fs.DurationVar(&c.sweepInterval, "sweep-interval", interval, "time between sweeps ($FLUX_SWEEP_INTERVAL)")
	fs.IntVar(&c.sweepRooms, "sweep-rooms", rooms, "rooms a sweep looks at ($FLUX_SWEEP_ROOMS)")
	return errors.Join(append(errs, c.batchFlag(fs, getenv))...)
}

func (c *softConfig) batchFlag(fs *flag.FlagSet, getenv func(string) string) (err error) {
	batch := retention.DefaultBatch
	if v := getenv("FLUX_SWEEP_BATCH"); v != "" {
		if batch, err = strconv.Atoi(v); err != nil {
			err = fmt.Errorf("FLUX_SWEEP_BATCH: %w", err)
		}
	}
	fs.IntVar(&c.sweepBatch, "sweep-batch", batch, "about how many events are removed in one transaction ($FLUX_SWEEP_BATCH)")
	return err
}

func (c *softConfig) check() error {
	if c.sweepInterval <= 0 || c.sweepRooms <= 0 || c.sweepBatch <= 0 {
		return errors.New("the interval, rooms and batch of the sweep must be positive")
	}
	return nil
}

func (c *softConfig) sweeper(st *store.Store, dir directory.Directory, log *slog.Logger, reg *metrics.Registry) *retention.Sweeper {
	return retention.New(retention.Config{
		Store: st, Directory: dir, Log: log,
		Interval: c.sweepInterval, Rooms: c.sweepRooms, Batch: c.sweepBatch, Metrics: reg,
	})
}

// sweep is `flux sweep`: one pass over every room.
func sweep(ctx context.Context, args []string, getenv func(string) string, out io.Writer) error {
	var c softConfig
	fs := flag.NewFlagSet("flux sweep", flag.ContinueOnError)
	databaseURL := fs.String("database-url", "", "PostgreSQL URL ($FLUX_DATABASE_URL)")
	var where directoryConfig
	envErr := errors.Join(where.flags(fs, getenv), c.batchFlag(fs, getenv))
	if err := fs.Parse(args); errors.Is(err, flag.ErrHelp) {
		return nil
	} else if err != nil {
		return err
	}
	if envErr != nil {
		return envErr
	}
	if *databaseURL == "" {
		*databaseURL = getenv("FLUX_DATABASE_URL")
	}
	if *databaseURL == "" {
		return errors.New("no database: set FLUX_DATABASE_URL")
	}
	if err := where.check(getenv); err != nil {
		return err
	}
	if c.sweepBatch <= 0 {
		return errors.New("the batch must be positive")
	}

	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	dir, _, err := where.open(ctx, log, nil, nil, nil)
	if err != nil {
		return fmt.Errorf("directory: %w", err)
	}
	st, err := store.Open(ctx, *databaseURL)
	if err != nil {
		return fmt.Errorf("store: %w", err)
	}
	defer st.Close()

	type board struct{ tenant, id string }
	type sum struct{ rooms, events, bytes int64 }
	sums := map[board]*sum{}
	r, err := c.sweeper(st, dir, log, nil).All(ctx,
		func(k store.RoomKey, got store.Swept) {
			b := board{k.Tenant, k.Board}
			if sums[b] == nil {
				sums[b] = &sum{}
			}
			sums[b].rooms++
			sums[b].events += got.Events
			sums[b].bytes += got.Bytes
		})

	// What was removed is told even when the pass did not get to the end.
	if len(sums) > 0 {
		boards := make([]board, 0, len(sums))
		for b := range sums {
			boards = append(boards, b)
		}
		slices.SortFunc(boards, func(a, b board) int {
			return slices.Compare([]string{a.tenant, a.id}, []string{b.tenant, b.id})
		})
		w := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
		fmt.Fprintln(w, "TENANT\tBOARD\tROOMS\tEVENTS\tBYTES")
		for _, b := range boards {
			s := sums[b]
			fmt.Fprintf(w, "%s\t%s\t%d\t%d\t%d\n", b.tenant, b.id, s.rooms, s.events, s.bytes)
		}
		w.Flush()
	}
	fmt.Fprintf(out, "looked at %d rooms, removed %d events (%d bytes) from %d\n", r.Rooms, r.Events, r.Bytes, r.Swept)
	if err == nil && r.Failed > 0 {
		err = fmt.Errorf("%d rooms were not swept", r.Failed)
	}
	return err
}
