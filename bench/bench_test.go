package main

import (
	"context"
	"encoding/json"
	"errors"
	"math/rand/v2"
	"regexp"
	"slices"
	"testing"
	"time"
)

func TestHistQuantiles(t *testing.T) {
	var h Hist
	var all []int64
	for range 200_000 {
		v := int64(rand.ExpFloat64() * 5e6)
		all = append(all, v)
		h.Add(time.Duration(v))
	}
	slices.Sort(all)
	for _, q := range []float64{.01, .5, .9, .99, .999} {
		want := float64(all[int(q*float64(len(all)))])
		if got := float64(h.Quantile(q)); got < want*.99 || got > want*1.02 {
			t.Errorf("q%v = %v, want about %v", q, got, want)
		}
	}
	if got := h.Quantile(1); int64(got) != all[len(all)-1] {
		t.Errorf("the largest is %v, want %v", got, all[len(all)-1])
	}
}

func TestHistBuckets(t *testing.T) {
	for _, v := range []int64{0, 1, 127, 128, 129, 255, 256, 257, 1 << 20, 1<<40 + 12345, 1<<62 + 1} {
		b := bucket(v)
		if hi := upper(b); hi < v || float64(hi) > float64(v)*1.008+1 {
			t.Errorf("%d is in bucket %d that ends at %d", v, b, hi)
		}
		if b > 0 && upper(b-1) >= v {
			t.Errorf("%d belongs in an earlier bucket than %d", v, b)
		}
	}
}

// A server that stops for a while must show in the latency of what was due then,
// not only in that of the one call that was under way.
func TestDriveCountsFromWhenItWasDue(t *testing.T) {
	m, _ := newMachine("", "")
	l := load{workers: 1, rate: 200, duration: 500 * time.Millisecond}
	sum, _, _ := l.drive(context.Background(), m, func(_ context.Context, _ int, i int64) (string, error) {
		if i == 0 {
			time.Sleep(250 * time.Millisecond)
		}
		if i == 1 {
			return "", &codeError{"unavailable", ""}
		}
		return "", nil
	})
	if sum.ops < 99 || sum.ops > 100 || sum.errors["unavailable"] != 1 {
		t.Errorf("ops %d, errors %v", sum.ops, sum.errors)
	}
	if p := sum.latency.Quantile(.9); p < 150*time.Millisecond {
		t.Errorf("p90 from when it was due is %v", p)
	}
	if p := sum.service.Quantile(.9); p > 50*time.Millisecond {
		t.Errorf("p90 of the service is %v", p)
	}
}

func TestScan(t *testing.T) {
	raw := []byte(`{"op":"event","board":"demo","room":"r-1","event":{"id":"x","seq":42,"type":"m.message","ts":"...","content":{"t":123456},"edited_seq":7}}`)
	seq, _ := scanInt(raw, `"seq":`)
	at, _ := scanInt(raw, `"t":`)
	room, _ := scanString(raw, `"room":"`)
	if opOf(raw) != "event" || seq != 42 || at != 123456 || room != "r-1" {
		t.Error(opOf(raw), seq, at, room)
	}
	if _, ok := scanInt([]byte(`{"seq":null}`), `"seq":`); ok {
		t.Error("null is a number")
	}
}

func TestUUID(t *testing.T) {
	id := uuid7()
	if !regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(id) {
		t.Error(id)
	}
}

func TestFollowerCountsGapsAndDisorder(t *testing.T) {
	d := &delivery{gapWait: time.Hour}
	s := &subscriber{d: d}
	f := &follower{next: 1, early: map[int64]struct{}{}, filled: map[int64]struct{}{}}
	for _, seq := range []int64{1, 3, 2, 4, 7, 6, 7, 5, 8} {
		s.take(f, seq)
	}
	if f.next != 9 || f.got != 8 || d.gaps.Load() != 2 || d.late.Load() != 3 {
		t.Errorf("next %d got %d gaps %d late %d", f.next, f.got, d.gaps.Load(), d.late.Load())
	}
	f.next, f.filled[9] = 10, struct{}{} // 9 was read over HTTP, and comes after all
	for _, seq := range []int64{10, 9, 9} {
		s.take(f, seq)
	}
	if f.next != 11 || f.got != 10 || d.late.Load() != 4 {
		t.Errorf("after a fill: next %d got %d late %d", f.next, f.got, d.late.Load())
	}
}

func TestCodeOf(t *testing.T) {
	if c := codeOf(frameError([]byte(`{"op":"err","ref":1,"code":"rate_limited","message":"slow down"}`))); c != "rate_limited" {
		t.Error(c)
	}
	if c := codeOf(errors.New("x")); c != "net:other" {
		t.Error(c)
	}
	if _, err := json.Marshal(message("x")); err != nil {
		t.Error(err)
	}
}
