package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
)

// compare prints what bench/compare.sh left in a directory: for each run and number the
// median before and after, with the least and the most. CPU is of one operation, or of one
// delivery where there are any, which says more than a rate on a machine that others use.
func compare(w io.Writer, dir string) error {
	var order []string
	runs := map[string]map[string][]*Result{}
	for _, version := range []string{"before", "after"} {
		files, err := filepath.Glob(filepath.Join(dir, version+"-*", "*.json"))
		if err != nil {
			return err
		}
		if len(files) == 0 {
			return fmt.Errorf("no results in %s/%s-*", dir, version)
		}
		for _, f := range files {
			raw, err := os.ReadFile(f)
			if err != nil {
				return err
			}
			r := &Result{}
			if err := json.Unmarshal(raw, r); err != nil || r.Scenario == "" {
				return fmt.Errorf("%s is not a result", f)
			}
			if runs[r.Label] == nil {
				order = append(order, r.Label)
				runs[r.Label] = map[string][]*Result{}
			}
			runs[r.Label][version] = append(runs[r.Label][version], r)
		}
	}

	fmt.Fprintln(w, "| run | | before | after | medians |")
	fmt.Fprintln(w, "| --- | --- | ---: | ---: | ---: |")
	for _, label := range order {
		before, after := runs[label]["before"], runs[label]["after"]
		if len(before) == 0 || len(after) == 0 {
			continue
		}
		each := func(r *Result) float64 {
			if r.Delivery != nil {
				return r.Delivery.PerSecond
			}
			return r.Throughput
		}
		perOp := func(cores func(*CPU) float64) func(*Result) float64 {
			return func(r *Result) float64 {
				if r.CPU == nil || each(r) == 0 {
					return 0
				}
				return cores(r.CPU) / each(r) * 1e6
			}
		}
		rows := []struct {
			name, format string
			of           func(*Result) float64
		}{
			{"operations/s", "%.0f", func(r *Result) float64 { return r.Throughput }},
			{"p50 ms", "%.1f", func(r *Result) float64 { return latencyOf(r).P50 }},
			{"p99 ms", "%.1f", func(r *Result) float64 { return latencyOf(r).P99 }},
			{"CPU of flux for one, µs", "%.1f", perOp(func(c *CPU) float64 { return c.Server })},
			{"CPU of PostgreSQL for one, µs", "%.1f", perOp(func(c *CPU) float64 { return c.Postgres })},
			{"cores that others took", "%.1f", func(r *Result) float64 {
				if r.CPU == nil {
					return 0
				}
				return r.CPU.Other
			}},
		}
		if before[0].Connect != nil {
			rows = append(rows[:1], struct {
				name, format string
				of           func(*Result) float64
			}{"KiB of a socket", "%.1f", func(r *Result) float64 { return float64(r.Connect.PerSocket) / 1024 }})
		}
		for i, row := range rows {
			cell := func(rs []*Result) string {
				all := make([]float64, len(rs))
				for i, r := range rs {
					all[i] = row.of(r)
				}
				return fmt.Sprintf(row.format+" ("+row.format+".."+row.format+")", median(rs, row.of), slices.Min(all), slices.Max(all))
			}
			name := ""
			if i == 0 {
				name = fmt.Sprintf("%s, %d and %d", label, len(before), len(after))
			}
			change := ""
			if m := median(before, row.of); m > 0 {
				change = fmt.Sprintf("%+.0f %%", (median(after, row.of)/m-1)*100)
			}
			fmt.Fprintf(w, "| %s | %s | %s | %s | %s |\n", name, row.name, cell(before), cell(after), change)
		}
	}
	return nil
}

// latencyOf is that of the deliveries where there are any.
func latencyOf(r *Result) *Latency {
	switch {
	case r.Delivery != nil && r.Delivery.Latency != nil:
		return r.Delivery.Latency
	case r.Latency != nil:
		return r.Latency
	}
	return &Latency{}
}
