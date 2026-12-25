// Package ratelimit is token buckets in the memory of one process. Nothing is
// shared, so N processes allow up to N times a rate.
package ratelimit

import (
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Rate is N per Per, of which Burst may come at once. The zero Rate says that
// nobody set one; it limits nothing, and neither does [Off].
type Rate struct {
	N     int
	Per   time.Duration
	Burst int
}

// Off is no limit, on purpose.
var Off = Rate{N: -1}

func (r Rate) IsZero() bool    { return r == Rate{} }
func (r Rate) Unlimited() bool { return r.N <= 0 }

// Parse reads "120/m", "120/m:20" or "off". The unit is s, m or h. A burst left
// out is ten seconds' worth, and at least 5.
func Parse(s string) (Rate, error) {
	if s == "off" {
		return Off, nil
	}
	bad := fmt.Errorf("rate %q: want N/s, N/m or N/h, with :BURST or without, or off", s)
	rate, burst, hasBurst := strings.Cut(s, ":")
	n, unit, _ := strings.Cut(rate, "/")
	per, ok := map[string]time.Duration{"s": time.Second, "m": time.Minute, "h": time.Hour}[unit]
	if !ok {
		return Rate{}, bad
	}
	r := Rate{Per: per}
	var err error
	if r.N, err = strconv.Atoi(n); err != nil || r.N <= 0 || r.N > 1_000_000 {
		return Rate{}, bad
	}
	r.Burst = max(5, int(int64(r.N)*int64(10*time.Second)/int64(per)))
	if hasBurst {
		if r.Burst, err = strconv.Atoi(burst); err != nil || r.Burst <= 0 || r.Burst > 1_000_000 {
			return Rate{}, bad
		}
	}
	return r, nil
}

// MustParse is [Parse] for constants.
func MustParse(s string) Rate {
	r, err := Parse(s)
	if err != nil {
		panic(err)
	}
	return r
}

func (r Rate) String() string {
	switch {
	case r.IsZero():
		return ""
	case r.Unlimited():
		return "off"
	}
	unit := map[time.Duration]string{time.Second: "s", time.Minute: "m", time.Hour: "h"}[r.Per]
	return fmt.Sprintf("%d/%s:%d", r.N, unit, r.Burst)
}

func (r Rate) MarshalText() ([]byte, error) { return []byte(r.String()), nil }

func (r *Rate) UnmarshalText(b []byte) (err error) {
	*r, err = Parse(string(b))
	return err
}

// Bucket is one token bucket, kept as the time at which it is full again. It is
// not safe for concurrent use. The zero Bucket is full.
type Bucket struct{ full time.Time }

// Take takes a token, or says how long it is until there is one.
func (b *Bucket) Take(r Rate, now time.Time) (wait time.Duration, ok bool) {
	if r.Unlimited() {
		return 0, true
	}
	each := r.Per / time.Duration(r.N)
	full := b.full
	if full.Before(now) {
		full = now
	}
	full = full.Add(each)
	if wait := full.Sub(now) - each*time.Duration(r.Burst); wait > 0 {
		return wait, false
	}
	b.full = full
	return 0, true
}

// sweepEvery is how often buckets that are full again are forgotten.
const sweepEvery = time.Minute

// Limiter has a bucket for each key that took a token lately.
type Limiter[K comparable] struct {
	max int

	mu    sync.Mutex
	m     map[K]Bucket
	swept time.Time
}

// New returns a [Limiter] that remembers max keys at most.
func New[K comparable](max int) *Limiter[K] {
	return &Limiter[K]{max: max, m: map[K]Bucket{}}
}

// Allow takes a token from the bucket of k. The rate may change between calls.
func (l *Limiter[K]) Allow(k K, r Rate) (wait time.Duration, ok bool) {
	return l.allow(k, r, time.Now())
}

func (l *Limiter[K]) allow(k K, r Rate, now time.Time) (time.Duration, bool) {
	if r.Unlimited() {
		return 0, true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	b, known := l.m[k]
	if !known && (len(l.m) >= l.max || now.Sub(l.swept) >= sweepEvery) {
		l.sweep(now)
	}
	wait, ok := b.Take(r, now)
	if ok {
		l.m[k] = b
	}
	return wait, ok
}

// Wait is how long it is until [Limiter.Allow] would say yes, without taking anything.
func (l *Limiter[K]) Wait(k K, r Rate) time.Duration {
	if r.Unlimited() {
		return 0
	}
	l.mu.Lock()
	b := l.m[k]
	l.mu.Unlock()
	wait, _ := b.Take(r, time.Now()) // of a copy
	return wait
}

// sweep forgets the buckets that are full, since a new one is no different. When
// that leaves more than half of what fits it forgets the rest too, or a flood of
// keys would have every one of them pay for a sweep.
func (l *Limiter[K]) sweep(now time.Time) {
	l.swept = now
	crowded := len(l.m) >= l.max
	for k, b := range l.m {
		if !b.full.After(now) {
			delete(l.m, k)
		}
	}
	if crowded && len(l.m) > l.max/2 {
		l.m = map[K]Bucket{}
	}
}
