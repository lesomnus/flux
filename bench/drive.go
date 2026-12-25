package main

import (
	"context"
	"maps"
	"sync"
	"sync/atomic"
	"time"
)

// load is how a scenario is driven.
//
// Without a rate it is a closed loop: each worker starts the next operation when
// the last one ended, and the latency is that of the operation. Such a loop slows
// down with the server, so its latencies say nothing about what a client that comes
// at its own time would wait.
//
// With a rate, operation i is due at start + i/rate whatever happened before, and
// its latency counts from when it was due. Time spent waiting for a free worker is
// in it, so there is no coordinated omission.
type load struct {
	workers  int
	rate     float64
	duration time.Duration
	warmup   time.Duration
}

// tally is what one worker counts.
type tally struct {
	latency Hist // from when it was due
	service Hist // from when it was started
	late    Hist // between the two
	ops     int64
	errors  map[string]int64
	kinds   map[string]*Hist
}

func newTally() *tally { return &tally{errors: map[string]int64{}, kinds: map[string]*Hist{}} }

func (t *tally) merge(o *tally) {
	t.latency.Merge(&o.latency)
	t.service.Merge(&o.service)
	t.late.Merge(&o.late)
	t.ops += o.ops
	for k, n := range o.errors {
		t.errors[k] += n
	}
	for k, h := range o.kinds {
		if t.kinds[k] == nil {
			t.kinds[k] = &Hist{}
		}
		t.kinds[k].Merge(h)
	}
}

// op does operation i as worker w and says what kind it was, which may be empty.
type op func(ctx context.Context, w int, i int64) (kind string, err error)

// drive runs op until the time is over. What starts during the warm-up is not
// counted. Operations under way at the end are waited for and counted.
func (l load) drive(ctx context.Context, m *machine, f op) (*tally, *CPU, time.Duration) {
	var (
		next   atomic.Int64
		wg     sync.WaitGroup
		start  = time.Now()
		from   = start.Add(l.warmup)
		end    = from.Add(l.duration)
		all    = make([]*tally, l.workers)
		before usage
	)
	marked := make(chan struct{})
	go func() { sleepUntil(ctx, from); before = m.read(); close(marked) }()

	for w := range l.workers {
		t := newTally()
		all[w] = t
		wg.Go(func() {
			for ctx.Err() == nil {
				i := next.Add(1) - 1
				due := time.Now()
				if l.rate > 0 {
					due = start.Add(time.Duration(float64(i) / l.rate * 1e9))
					if due.After(end) {
						return
					}
					sleepUntil(ctx, due)
				}
				began := time.Now()
				if l.rate <= 0 && began.After(end) {
					return
				}
				kind, err := f(ctx, w, i)
				done := time.Now()
				if due.Before(from) {
					continue
				}
				if err != nil {
					t.errors[codeOf(err)]++
					continue
				}
				t.ops++
				t.latency.Add(done.Sub(due))
				t.service.Add(done.Sub(began))
				t.late.Add(began.Sub(due))
				if kind != "" {
					if t.kinds[kind] == nil {
						t.kinds[kind] = &Hist{}
					}
					t.kinds[kind].Add(done.Sub(due))
				}
			}
		})
	}
	wg.Wait()
	<-marked
	after := m.read()
	sum := newTally()
	for _, t := range all {
		sum.merge(t)
	}
	return sum, between(before, after), after.at.Sub(from)
}

func sleepUntil(ctx context.Context, t time.Time) {
	d := time.Until(t)
	if d <= 0 {
		return
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-ctx.Done():
	}
}

func (t *tally) fill(r *Result, took time.Duration) {
	r.Seconds = round(took.Seconds())
	r.Ops = t.ops
	r.Throughput = round(float64(t.ops) / took.Seconds())
	r.Latency = t.latency.Summary()
	if r.Rate > 0 {
		r.Service, r.Late = t.service.Summary(), t.late.Summary()
	}
	maps.Copy(r.Errors, t.errors)
	for k, h := range t.kinds {
		r.Kinds[k] = h.Summary()
	}
}
