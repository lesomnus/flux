package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"sync/atomic"
	"time"
)

// delivery measures what subscribers hear: senders write to rooms at a fixed rate
// over sockets, and every event carries when it was due to be sent, so that the
// receiver can tell how long it took. Both ends are in this process and share its
// clock.
type delivery struct {
	c      *Client // of the subscribers
	send   *Client
	rooms  []string
	subs   int // subscribing sockets
	per    int // rooms of each
	sender int
	load   load
	body   string
	// gapWait is how long a subscriber that sees a gap waits for the event to come
	// late before it reads it over HTTP. The protocol promises no order, so a client
	// that does not wait at all reads for nothing.
	gapWait time.Duration

	base     time.Time
	from, to time.Duration // what is measured, since base

	shards  [32]shard
	heard   atomic.Int64 // frames of events, all subscribers together
	inTime  atomic.Int64 // those within the measured time
	bytes   atomic.Int64
	late    atomic.Int64
	gaps    atomic.Int64
	fills   atomic.Int64
	filled  atomic.Int64
	failed  atomic.Int64
	slow    atomic.Int64
	dropped atomic.Int64
	ending  atomic.Bool
}

type shard struct {
	mu sync.Mutex
	h  Hist
}

// Delivery is what came of it.
type Delivery struct {
	Subscribers int `json:"subscribers"`
	// PerSecond is events handed to subscribers, over the measured time.
	PerSecond float64  `json:"per_second"`
	MBPerSec  float64  `json:"mb_per_second"`
	Latency   *Latency `json:"latency_ms"`
	// Expected is events sent times subscribers of their rooms; Undelivered is how
	// many of those never came over a socket.
	Expected    int64 `json:"expected"`
	Undelivered int64 `json:"undelivered"`
	// OutOfOrder is events that came after one with a larger seq. Gaps is how often
	// a subscriber saw a gap open, which is how many reads a client that never waits
	// would have made. Fills is the reads made after waiting, Filled what they found;
	// some of that may still come over the socket.
	OutOfOrder int64 `json:"out_of_order"`
	Gaps       int64 `json:"gaps"`
	Fills      int64 `json:"fills"`
	Filled     int64 `json:"filled"`
	FillErrors int64 `json:"fill_errors"`
	// Slow is subscribers that the server let go for not keeping up, Dropped those
	// whose socket ended in any other way. They are not connected again, so what
	// they missed is in Undelivered.
	Slow    int64 `json:"bye_slow"`
	Dropped int64 `json:"dropped"`
}

// follower is one room of one subscriber.
type follower struct {
	room    string
	base    int64 // the head when it subscribed
	next    int64
	got     int64 // over the socket
	early   map[int64]struct{}
	filled  map[int64]struct{} // read over HTTP and not heard since
	waiting bool
}

type subscriber struct {
	d     *delivery
	i     int
	token string
	sock  *Socket
	mu    sync.Mutex
	rooms map[string]*follower
	ready chan struct{}
}

func (d *delivery) open(ctx context.Context, tokens []string) ([]*subscriber, error) {
	all := make([]*subscriber, d.subs)
	err := parallel(ctx, d.subs, 64, func(ctx context.Context, i int) error {
		s := &subscriber{d: d, i: i, token: tokens[i%len(tokens)], rooms: map[string]*follower{}, ready: make(chan struct{})}
		var err error
		if s.sock, err = d.c.Dial(ctx, s.token); err != nil {
			return err
		}
		all[i] = s
		for k := range d.per {
			room := d.rooms[(i*d.per+k)%len(d.rooms)]
			s.rooms[room] = &follower{room: room, base: -1, early: map[int64]struct{}{}, filled: map[int64]struct{}{}}
			if err := s.sock.Sub(ctx, int64(k), room); err != nil {
				return err
			}
		}
		go s.read()
		select {
		case <-s.ready:
			return nil
		case <-time.After(20 * time.Second):
			return fmt.Errorf("subscriber %d: no answer to its subscriptions", i)
		}
	})
	return all, err
}

func (s *subscriber) read() {
	d := s.d
	left := len(s.rooms)
	for {
		raw, err := s.sock.Read(context.Background())
		if err != nil {
			if !d.ending.Load() {
				d.dropped.Add(1)
			}
			return
		}
		now := time.Since(d.base)
		if !bytes.HasPrefix(raw, []byte(`{"op":"event"`)) {
			switch opOf(raw) {
			case "sub":
				room, _ := scanString(raw, `"room":"`)
				head, _ := scanInt(raw, `"head_seq":`)
				s.mu.Lock()
				f := s.rooms[room]
				first := f.base < 0 // a later one says that something may have been missed
				if first {
					f.base, f.next = head, head+1
				}
				s.mu.Unlock()
				if first {
					if left--; left == 0 {
						close(s.ready)
					}
				}
			case "bye":
				if code, _ := scanString(raw, `"code":"`); code == "slow" {
					d.slow.Add(1)
					return
				}
			}
			continue
		}
		seq, _ := scanInt(raw, `"seq":`)
		due, stamped := scanInt(raw, `"t":`)
		room, _ := scanString(raw, `"room":"`)
		d.heard.Add(1)
		if at := time.Duration(due); stamped && at >= d.from {
			sh := &d.shards[s.i%len(d.shards)]
			sh.mu.Lock()
			sh.h.Add(now - at)
			sh.mu.Unlock()
		}
		if now >= d.from && now < d.to {
			d.inTime.Add(1)
			d.bytes.Add(int64(len(raw)))
		}
		s.mu.Lock()
		s.take(s.rooms[room], seq)
		s.mu.Unlock()
	}
}

// take is called with the lock.
func (s *subscriber) take(f *follower, seq int64) {
	if f == nil || f.base < 0 {
		return // before the answer to the subscription; nothing is sent then
	}
	_, seen := f.early[seq]
	if seen {
		return
	}
	switch {
	case seq < f.next:
		if _, ok := f.filled[seq]; ok { // a fill was faster
			delete(f.filled, seq)
			f.got++
			s.d.late.Add(1)
		}
	case seq == f.next:
		if len(f.early) > 0 {
			s.d.late.Add(1)
		}
		f.got++
		f.next++
		for {
			if _, ok := f.early[f.next]; !ok {
				break
			}
			delete(f.early, f.next)
			f.next++
		}
	default:
		for later := range f.early {
			if later > seq {
				s.d.late.Add(1)
				break
			}
		}
		if len(f.early) == 0 {
			s.d.gaps.Add(1)
		}
		f.early[seq] = struct{}{}
		f.got++
		if !f.waiting {
			f.waiting = true
			at := f.next
			time.AfterFunc(s.d.gapWait, func() { s.fill(f, at) })
		}
	}
}

// fill reads the log when what was missing did not come meanwhile.
func (s *subscriber) fill(f *follower, missing int64) {
	s.mu.Lock()
	if len(f.early) == 0 || s.d.ending.Load() {
		f.waiting = false
		s.mu.Unlock()
		return
	}
	if at := f.next; at != missing { // that gap closed, and this is another one
		time.AfterFunc(s.d.gapWait, func() { s.fill(f, at) })
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()

	s.d.fills.Add(1)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	seqs, err := s.d.c.LogSeqs(ctx, s.token, f.room, missing-1)
	if err != nil {
		s.d.failed.Add(1)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, seq := range seqs {
		if seq != f.next {
			continue
		}
		if _, ok := f.early[seq]; ok {
			delete(f.early, seq)
		} else {
			s.d.filled.Add(1)
			f.filled[seq] = struct{}{}
		}
		f.next++
	}
	f.waiting = false
	if len(f.early) > 0 {
		f.waiting = true
		at := f.next
		time.AfterFunc(s.d.gapWait, func() { s.fill(f, at) })
	}
}

// roomOf spreads the sends of a sender over the rooms, the same way each time.
func roomOf(sender int, i int64, rooms int) int {
	x := uint64(sender)<<40 ^ uint64(i)
	x = (x ^ x>>30) * 0xbf58476d1ce4e5b9
	x = (x ^ x>>27) * 0x94d049bb133111eb
	return int((x ^ x>>31) % uint64(rooms))
}

func (d *delivery) run(ctx context.Context, m *machine, r *Result) error {
	tokens, err := sessions(ctx, d.c, min(d.subs, 1000)+d.sender)
	if err != nil {
		return err
	}
	d.base = time.Now()
	d.from = 1 << 62 // nothing is measured until the senders start
	subs, err := d.open(ctx, tokens[d.sender:])
	defer func() {
		d.ending.Store(true)
		for _, s := range subs {
			if s != nil && s.sock != nil {
				s.sock.Close()
			}
		}
	}()
	if err != nil {
		return err
	}

	var (
		mu      sync.Mutex
		acks    = &Hist{}
		late    = &Hist{}
		top     = make([]int64, len(d.rooms))
		pending atomic.Int64
		acked   atomic.Int64
		wg      sync.WaitGroup
		socks   = make([]*Socket, d.sender)
	)
	for i := range socks {
		if socks[i], err = d.send.Dial(ctx, tokens[i]); err != nil {
			return err
		}
		defer socks[i].Close()
	}
	start := time.Since(d.base) + 100*time.Millisecond
	// The subscribers read these two, and no event is on its way yet.
	d.from, d.to = start+d.load.warmup, start+d.load.warmup+d.load.duration
	each := float64(d.sender) / d.load.rate * 1e9 // between two sends of a sender
	due := func(w int, i int64) time.Duration {
		return start + time.Duration((float64(i)+float64(w)/float64(d.sender))*each)
	}

	var before, after usage
	wg.Go(func() {
		sleepUntil(ctx, d.base.Add(d.from))
		before = m.read()
		sleepUntil(ctx, d.base.Add(d.to))
		after = m.read()
	})
	for w, sock := range socks {
		go func() { // answers
			for {
				raw, err := sock.Read(context.Background())
				if err != nil {
					return
				}
				now := time.Since(d.base)
				op := opOf(raw)
				if op != "ack" && op != "err" {
					continue
				}
				i, _ := scanInt(raw, `"ref":`)
				at := due(w, i)
				mu.Lock()
				if op == "err" {
					r.Errors[codeOf(frameError(raw))]++
				} else {
					seq, _ := scanInt(raw, `"seq":`)
					room := roomOf(w, i, len(d.rooms))
					top[room] = max(top[room], seq)
					if at >= d.from {
						acks.Add(now - at)
						acked.Add(1)
					}
				}
				mu.Unlock()
				pending.Add(-1)
			}
		}()
		wg.Go(func() {
			for i := int64(0); ctx.Err() == nil; i++ {
				at := due(w, i)
				if at >= d.to {
					return
				}
				sleepUntil(ctx, d.base.Add(at))
				if at >= d.from {
					mu.Lock()
					late.Add(time.Since(d.base) - at)
					mu.Unlock()
				}
				e := message(d.body)
				e.Content = json.RawMessage(fmt.Sprintf(`{"t":%d}`, int64(at)))
				pending.Add(1)
				if err := sock.Send(ctx, i, d.rooms[roomOf(w, i, len(d.rooms))], e); err != nil {
					pending.Add(-1)
					mu.Lock()
					r.Errors[codeOf(err)]++
					mu.Unlock()
					return
				}
			}
		})
	}
	wg.Wait()
	for t := time.Now(); pending.Load() > 0 && time.Since(t) < 15*time.Second; {
		time.Sleep(20 * time.Millisecond)
	}
	// Let what is on its way arrive: until nothing has for a second.
	for last, quiet := int64(-1), 0; quiet < 10; time.Sleep(100 * time.Millisecond) {
		if n := d.heard.Load() + d.fills.Load(); n != last {
			last, quiet = n, 0
		} else {
			quiet++
		}
	}

	out := &Delivery{Subscribers: d.subs}
	mu.Lock()
	defer mu.Unlock()
	if n := pending.Load(); n > 0 {
		r.Errors["unanswered"] = n
	}
	index := map[string]int{}
	for i, room := range d.rooms {
		index[room] = i
	}
	for _, s := range subs {
		s.mu.Lock()
		for _, f := range s.rooms {
			if want := top[index[f.room]] - f.base; want > 0 {
				out.Expected += want
				out.Undelivered += want - f.got
			}
		}
		s.mu.Unlock()
	}
	h := &Hist{}
	for i := range d.shards {
		d.shards[i].mu.Lock()
		h.Merge(&d.shards[i].h)
		d.shards[i].mu.Unlock()
	}
	secs := d.load.duration.Seconds()
	out.PerSecond = round(float64(d.inTime.Load()) / secs)
	out.MBPerSec = round(float64(d.bytes.Load()) / secs / 1e6)
	out.Latency = h.Summary()
	out.OutOfOrder, out.Gaps = d.late.Load(), d.gaps.Load()
	out.Fills, out.Filled, out.FillErrors = d.fills.Load(), d.filled.Load(), d.failed.Load()
	out.Slow, out.Dropped = d.slow.Load(), d.dropped.Load()

	r.Delivery = out
	r.Seconds = secs
	r.Ops, r.Throughput = acked.Load(), round(float64(acked.Load())/secs)
	r.Latency, r.Late = acks.Summary(), late.Summary()
	r.CPU = between(before, after)
	return nil
}
