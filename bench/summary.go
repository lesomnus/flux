package main

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// summarize prints a table with the median of each number over the runs that have
// the same label. Each number is taken on its own, so a row is no single run.
func summarize(w io.Writer, dirs []string) error {
	var order []string
	runs := map[string][]*Result{}
	for _, dir := range dirs {
		files, err := filepath.Glob(filepath.Join(dir, "*.json"))
		if err != nil {
			return err
		}
		slices.Sort(files)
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
			}
			runs[r.Label] = append(runs[r.Label], r)
		}
	}
	if len(order) == 0 {
		return fmt.Errorf("no results")
	}

	fmt.Fprintln(w, "| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |")
	fmt.Fprintln(w, "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |")
	row := func(label string, rs []*Result, ops func(*Result) float64, lat func(*Result) *Latency) {
		l := func(f func(*Latency) float64) float64 {
			return median(rs, func(r *Result) float64 {
				if lat(r) == nil {
					return 0
				}
				return f(lat(r))
			})
		}
		var all []float64
		errors := map[string]int64{}
		for _, r := range rs {
			all = append(all, ops(r))
			for k, n := range r.Errors {
				errors[k] += n
			}
		}
		var errs []string
		for _, k := range slices.Sorted(maps.Keys(errors)) {
			errs = append(errs, fmt.Sprintf("%s %d", k, errors[k]))
		}
		cpu := func(f func(*CPU) float64) float64 {
			return median(rs, func(r *Result) float64 {
				if r.CPU == nil {
					return 0
				}
				return f(r.CPU)
			})
		}
		fmt.Fprintf(w, "| %s | %d | %.0f (%.0f..%.0f) | %.1f | %.1f | %.1f | %.0f | %.1f / %.1f / %.1f / %.1f | %s |\n",
			label, len(rs), median(rs, ops), slices.Min(all), slices.Max(all),
			l(func(l *Latency) float64 { return l.P50 }), l(func(l *Latency) float64 { return l.P90 }),
			l(func(l *Latency) float64 { return l.P99 }), l(func(l *Latency) float64 { return l.Max }),
			cpu(func(c *CPU) float64 { return c.Server }), cpu(func(c *CPU) float64 { return c.Postgres }),
			cpu(func(c *CPU) float64 { return c.Client }), cpu(func(c *CPU) float64 { return c.Other }),
			strings.Join(errs, ", "))
	}
	throughput := func(r *Result) float64 { return r.Throughput }
	latency := func(r *Result) *Latency { return r.Latency }
	for _, label := range order {
		rs := runs[label]
		row(label, rs, throughput, latency)
		if rs[0].Delivery != nil {
			row(label+": deliveries", rs, func(r *Result) float64 { return r.Delivery.PerSecond },
				func(r *Result) *Latency { return r.Delivery.Latency })
		}
	}

	header := false
	for _, label := range order {
		rs := runs[label]
		if rs[0].Delivery == nil {
			continue
		}
		if !header {
			header = true
			fmt.Fprintln(w, "\n| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |")
			fmt.Fprintln(w, "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
		}
		n := func(f func(*Delivery) int64) float64 {
			return median(rs, func(r *Result) float64 { return float64(f(r.Delivery)) })
		}
		fmt.Fprintf(w, "| %s | %.0f | %.0f | %.0f | %.0f | %.0f | %.0f | %.0f | %.0f |\n", label,
			n(func(d *Delivery) int64 { return d.Expected }), n(func(d *Delivery) int64 { return d.Undelivered }),
			n(func(d *Delivery) int64 { return d.OutOfOrder }), n(func(d *Delivery) int64 { return d.Gaps }),
			n(func(d *Delivery) int64 { return d.Fills }), n(func(d *Delivery) int64 { return d.Filled }),
			n(func(d *Delivery) int64 { return d.Slow }), n(func(d *Delivery) int64 { return d.Dropped }))
	}

	header = false
	for _, label := range order {
		rs := runs[label]
		if rs[0].Connect == nil {
			continue
		}
		if !header {
			header = true
			fmt.Fprintln(w, "\n| run | opened | held | server RSS after | per socket | server CPU while held |")
			fmt.Fprintln(w, "| --- | ---: | ---: | ---: | ---: | ---: |")
		}
		n := func(f func(*Connect) float64) float64 {
			return median(rs, func(r *Result) float64 { return f(r.Connect) })
		}
		fmt.Fprintf(w, "| %s | %.0f | %.0f | %.0f MiB | %.1f KiB | %.2f |\n", label,
			n(func(c *Connect) float64 { return float64(c.Opened) }), n(func(c *Connect) float64 { return float64(c.Held) }),
			n(func(c *Connect) float64 { return float64(c.RSSAfter) / (1 << 20) }),
			n(func(c *Connect) float64 { return float64(c.PerSocket) / 1024 }),
			n(func(c *Connect) float64 {
				if c.Idle == nil {
					return 0
				}
				return c.Idle.Server
			}))
	}
	return nil
}

func median(rs []*Result, f func(*Result) float64) float64 {
	v := make([]float64, len(rs))
	for i, r := range rs {
		v[i] = f(r)
	}
	slices.Sort(v)
	if n := len(v); n%2 == 0 {
		return (v[n/2-1] + v[n/2]) / 2
	}
	return v[len(v)/2]
}
