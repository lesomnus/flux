package ratelimit

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestParse(t *testing.T) {
	for in, want := range map[string]Rate{
		"120/m":   {120, time.Minute, 20},
		"6/m":     {6, time.Minute, 5},
		"2/s:3":   {2, time.Second, 3},
		"100/h:1": {100, time.Hour, 1},
		"off":     Off,
	} {
		got, err := Parse(in)
		if err != nil || got != want {
			t.Errorf("%s: %+v %v", in, got, err)
		}
		if back, err := Parse(got.String()); err != nil || back != got {
			t.Errorf("%s: written as %q", in, got.String())
		}
	}
	for _, in := range []string{"", "0", "5", "0/s", "-1/s", "5/d", "5/s:", "5/s:0", "x/s", "OFF"} {
		if r, err := Parse(in); err == nil {
			t.Errorf("%q is taken for %v", in, r)
		}
	}
}

func TestLimiter(t *testing.T) {
	l, r, now := New[string](10), MustParse("2/s:3"), time.Now()
	for i := range 3 {
		if _, ok := l.allow("a", r, now); !ok {
			t.Fatal("refused in the burst at", i)
		}
	}
	for range 5 { // a refusal costs nothing
		if wait, ok := l.allow("a", r, now); ok || wait != 500*time.Millisecond {
			t.Fatal(wait, ok)
		}
	}
	if _, ok := l.allow("b", r, now); !ok {
		t.Error("b pays for a")
	}
	if _, ok := l.allow("a", Off, now); !ok {
		t.Error("off refuses")
	}
	now = now.Add(500 * time.Millisecond)
	if _, ok := l.allow("a", r, now); !ok {
		t.Error("no recovery")
	}
	if _, ok := l.allow("a", r, now); ok {
		t.Error("recovered more than one")
	}
}

func TestEviction(t *testing.T) {
	const size = 100
	l, r, now := New[int](size), MustParse("1/s:2"), time.Now()
	for k := range 60 {
		l.allow(k, r, now)
	}
	// They are full again after a second, and forgotten when a new key comes.
	now = now.Add(sweepEvery)
	l.allow(1000, r, now)
	if len(l.m) != 1 {
		t.Errorf("%d idle buckets are kept", len(l.m)-1)
	}
	// A flood of keys stays within the size.
	for k := range 10 * size {
		l.allow(k, r, now)
		if len(l.m) > size {
			t.Fatalf("%d buckets", len(l.m))
		}
	}
}

func TestConcurrent(t *testing.T) {
	l, r := New[int](10), MustParse("1/h:50")
	var (
		wg      sync.WaitGroup
		allowed atomic.Int64
	)
	for range 10 {
		wg.Go(func() {
			for range 100 {
				if _, ok := l.Allow(1, r); ok {
					allowed.Add(1)
				}
			}
		})
	}
	wg.Wait()
	if n := allowed.Load(); n != 50 {
		t.Errorf("%d were allowed", n)
	}
}

func BenchmarkAllow(b *testing.B) {
	l, r := New[int](100_000), MustParse("1000/s")
	i := 0
	for b.Loop() {
		i++
		l.Allow(i%50_000, r)
	}
}

func TestWait(t *testing.T) {
	l, r := New[string](10), Rate{N: 1, Per: time.Minute, Burst: 1}
	if l.Wait("a", r) != 0 || l.Wait("a", r) != 0 {
		t.Error("looking takes something")
	}
	l.Allow("a", r)
	if w := l.Wait("a", r); w < 59*time.Second || w > time.Minute {
		t.Error(w)
	}
	if l.Wait("a", Off) != 0 {
		t.Error("off")
	}
}
