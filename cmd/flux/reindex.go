package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"

	"github.com/lesomnus/flux/msg/reindex"
	"github.com/lesomnus/flux/msg/store"
)

// refill is `flux reindex`: it fills the search index in now.
func refill(ctx context.Context, args []string, getenv func(string) string, out io.Writer) error {
	fs := flag.NewFlagSet("flux reindex", flag.ContinueOnError)
	databaseURL := fs.String("database-url", "", "PostgreSQL URL ($FLUX_DATABASE_URL)")
	board := fs.String("board", "", "a board to do from the start again; without it, what is not filled in yet")
	var where directoryConfig
	envErr := where.flags(fs, getenv)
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

	if *board != "" {
		b, err := dir.Board(ctx, *board)
		if err != nil {
			return fmt.Errorf("board %q: %w", *board, err)
		}
		if !b.Features.Search {
			return fmt.Errorf("board %q has features.search off", *board)
		}
		if err := st.WantSearch(ctx, b.Tenant, b.ID); err != nil {
			return err
		}
	}
	if err := reindex.New(reindex.Config{Store: st, Directory: dir, Log: log, Again: *board, Eager: true}).Tick(ctx, true); err != nil {
		return err
	}
	left := 0
	all, err := st.SearchBoards(ctx)
	for _, b := range all {
		if !b.Filled && !b.Off {
			left++
			fmt.Fprintf(out, "%s has search for less than %v: the servers fill it in later, or run this again\n", b.Board, store.SearchGrace)
		}
	}
	if err == nil && left == 0 {
		fmt.Fprintln(out, "the search index is filled in")
	}
	return err
}
