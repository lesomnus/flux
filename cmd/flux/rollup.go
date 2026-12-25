package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"

	"github.com/lesomnus/flux/msg/stats"
)

// rollup is `flux rollup`: it fills the analytics in now, from everything that is stored
// and not counted yet.
func rollup(ctx context.Context, args []string, getenv func(string) string, out io.Writer) error {
	fs := flag.NewFlagSet("flux rollup", flag.ContinueOnError)
	st, err := openStore(ctx, fs, args, getenv, func() error { return nil })
	if errors.Is(err, flag.ErrHelp) {
		return nil
	}
	if err != nil {
		return err
	}
	defer st.Close()
	r, err := stats.New(stats.Config{Store: st}).All(ctx)
	fmt.Fprintf(out, "counted %d events of %d rooms\n", r.Events, r.Rooms)
	if r.Missed > 0 {
		fmt.Fprintf(out, "%d more were removed by retention before, and are not in the analytics\n", r.Missed)
	}
	if err != nil {
		return fmt.Errorf("not everything is counted, run it again: %w", err)
	}
	return nil
}
