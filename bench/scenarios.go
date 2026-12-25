package main

import (
	"context"
	"fmt"
	"math/rand/v2"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// scenario runs with the options and writes what it found into the result.
type scenario struct {
	about    string
	defaults func(*options)
	run      func(ctx context.Context, o *options, r *Result) error
}

var scenarios = map[string]scenario{
	"session":    {"open anonymous sessions, a new seed each", nil, runSession},
	"send-http":  {"POST messages to -rooms rooms", nil, runSendHTTP},
	"send-ws":    {"send messages over sockets, one at a time each, to -rooms rooms", nil, runSendWS},
	"fanout":     {"one room, -subscribers sockets on it, -senders writing at -rate", func(o *options) { o.rooms, o.rate = 1, 50 }, runDelivery},
	"many-rooms": {"-subscribers sockets on -subs rooms each out of -rooms, -senders writing at -rate in total", func(o *options) { o.rooms, o.rate, o.subscribers, o.subs, o.senders = 1000, 200, 1000, 3, 50 }, runDelivery},
	"read":       {"read pages of -view from -rooms rooms filled with -prefill messages", func(o *options) { o.prefill = 2000 }, runRead},
	"mixed":      {"what a site with comments does: 85 % page reads, 3 % room reads, 8 % sends, 4 % reactions; rooms by Zipf", func(o *options) { o.rooms, o.prefill = 50, 200 }, runMixed},
	"connect":    {"open -connections sockets with -subs rooms each and hold them for -duration", func(o *options) { o.rooms, o.subs, o.concurrency = 1000, 3, 64 }, runConnect},
}

func parallel(ctx context.Context, n, workers int, f func(ctx context.Context, i int) error) error {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	var next atomic.Int64
	var wg sync.WaitGroup
	for range min(n, workers) {
		wg.Go(func() {
			for ctx.Err() == nil {
				i := int(next.Add(1) - 1)
				if i >= n {
					return
				}
				if err := f(ctx, i); err != nil {
					cancel(err)
				}
			}
		})
	}
	wg.Wait()
	return context.Cause(ctx)
}

func sessions(ctx context.Context, c *Client, n int) ([]string, error) {
	out := make([]string, n)
	err := parallel(ctx, n, 32, func(ctx context.Context, i int) (err error) {
		out[i], err = c.Session(ctx, uuid7())
		return err
	})
	if err != nil {
		return nil, fmt.Errorf("sessions: %w", err)
	}
	return out, nil
}

func roomNames(o *options) []string {
	out := make([]string, o.rooms)
	for i := range out {
		out[i] = fmt.Sprintf("%s-%d", o.prefix, i)
	}
	return out
}

func body(n int) string { return strings.Repeat("lorem ipsum ", n/12+1)[:n] }

func runSession(ctx context.Context, o *options, r *Result) error {
	t, cpu, took := o.load().drive(ctx, o.machine, func(ctx context.Context, _ int, _ int64) (string, error) {
		_, err := o.client.Session(ctx, uuid7())
		return "", err
	})
	r.CPU = cpu
	t.fill(r, took)
	return nil
}

func runSendHTTP(ctx context.Context, o *options, r *Result) error {
	tokens, err := sessions(ctx, o.client, o.concurrency)
	if err != nil {
		return err
	}
	rooms, text := roomNames(o), body(o.payload)
	t, cpu, took := o.load().drive(ctx, o.machine, func(ctx context.Context, w int, i int64) (string, error) {
		_, err := o.client.Post(ctx, tokens[w], rooms[int(i)%len(rooms)], message(text))
		return "", err
	})
	r.CPU = cpu
	t.fill(r, took)
	return nil
}

func runSendWS(ctx context.Context, o *options, r *Result) error {
	tokens, err := sessions(ctx, o.client, o.concurrency)
	if err != nil {
		return err
	}
	socks := make([]*Socket, o.concurrency)
	for i := range socks {
		if socks[i], err = o.client.Dial(ctx, tokens[i]); err != nil {
			return err
		}
		defer socks[i].Close()
	}
	rooms, text := roomNames(o), body(o.payload)
	t, cpu, took := o.load().drive(ctx, o.machine, func(ctx context.Context, w int, i int64) (string, error) {
		s := socks[w]
		if err := s.Send(ctx, i, rooms[int(i)%len(rooms)], message(text)); err != nil {
			return "", err
		}
		for {
			raw, err := s.Read(ctx)
			if err != nil {
				return "", err
			}
			switch opOf(raw) {
			case "ack":
				if ref, _ := scanInt(raw, `"ref":`); ref != i {
					return "", &codeError{"bad_answer", "an ack for another send"}
				}
				return "", nil
			case "err", "bye":
				return "", frameError(raw)
			}
		}
	})
	r.CPU = cpu
	t.fill(r, took)
	return nil
}

func runDelivery(ctx context.Context, o *options, r *Result) error {
	if o.rate <= 0 {
		return fmt.Errorf("%s needs a -rate", r.Scenario)
	}
	o.subs = min(o.subs, o.rooms)
	d := &delivery{
		c: o.client, send: o.senderClient, rooms: roomNames(o), subs: o.subscribers, per: o.subs, sender: o.senders,
		load: o.load(), body: body(o.payload), gapWait: o.gapWait,
	}
	return d.run(ctx, o.machine, r)
}

// prefill writes messages with a reaction on every fifth, and returns their ids.
func prefill(ctx context.Context, o *options, rooms []string) ([][]string, error) {
	tokens, err := sessions(ctx, o.client, 32)
	if err != nil {
		return nil, err
	}
	ids := make([][]string, len(rooms))
	for i := range ids {
		ids[i] = make([]string, o.prefill)
	}
	text := body(o.payload)
	err = parallel(ctx, len(rooms)*o.prefill, len(tokens), func(ctx context.Context, i int) error {
		room, n := i%len(rooms), i/len(rooms)
		e := message(text)
		ids[room][n] = e.ID
		if _, err := o.client.Post(ctx, tokens[i%len(tokens)], rooms[room], e); err != nil {
			return err
		}
		if n%5 != 0 {
			return nil
		}
		_, err := o.client.Post(ctx, tokens[i%len(tokens)], rooms[room],
			&Draft{ID: uuid7(), Type: "m.reaction", Target: e.ID, Key: "👍"})
		return err
	})
	if err != nil {
		return nil, fmt.Errorf("prefill: %w", err)
	}
	return ids, nil
}

func runRead(ctx context.Context, o *options, r *Result) error {
	rooms := roomNames(o)
	ids, err := prefill(ctx, o, rooms)
	if err != nil {
		return err
	}
	tokens := make([]string, o.concurrency)
	if o.auth {
		if tokens, err = sessions(ctx, o.client, o.concurrency); err != nil {
			return err
		}
	}
	if o.auth && o.react {
		for _, token := range tokens {
			for i, room := range rooms {
				like := &Draft{ID: uuid7(), Type: "m.reaction", Target: ids[i][o.prefill-1], Key: "👍"}
				if _, err := o.client.Post(ctx, token, room, like); err != nil {
					return err
				}
			}
		}
	}
	hot, stop := context.WithCancel(ctx)
	defer stop()
	if o.writes > 0 {
		if err := writeTo(hot, o, rooms); err != nil {
			return err
		}
	}
	if err := sendHot(hot, o); err != nil {
		return err
	}
	var size atomic.Int64
	t, cpu, took := o.load().drive(ctx, o.machine, func(ctx context.Context, w int, i int64) (string, error) {
		q := fmt.Sprintf("view=messages&order=%s&limit=%d", o.order, o.limit)
		if o.view == "log" {
			q = fmt.Sprintf("view=log&after=%d&limit=%d", rand.IntN(max(o.prefill-o.limit, 1)), o.limit)
		}
		raw, err := o.client.Events(ctx, tokens[w], rooms[int(i)%len(rooms)], q)
		if err == nil && !strings.Contains(string(raw[:min(len(raw), 20)]), `{"events":[{`) {
			err = &codeError{"bad_answer", "an empty page"}
		}
		size.Store(int64(len(raw)))
		return "", err
	})
	r.CPU = cpu
	t.fill(r, took)
	r.Params["page_bytes"] = size.Load()
	return nil
}

// writeTo sends -writes messages a second to the rooms in turns, by one who reads none.
func writeTo(ctx context.Context, o *options, rooms []string) error {
	tokens, err := sessions(ctx, o.client, 1)
	if err != nil {
		return err
	}
	go func() {
		t := time.NewTicker(time.Duration(float64(time.Second) / o.writes))
		defer t.Stop()
		for i := 0; ; i++ {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
			if _, err := o.client.Post(ctx, tokens[0], rooms[i%len(rooms)], message(body(o.payload))); err != nil && ctx.Err() == nil {
				fmt.Fprintln(os.Stderr, "a write failed:", err)
			}
		}
	}()
	return nil
}

// sendHot keeps -hot-senders sockets writing to rooms of their own, to see what
// busy rooms do to those who have nothing to do with it.
func sendHot(ctx context.Context, o *options) error {
	tokens, err := sessions(ctx, o.client, o.hotSenders)
	if err != nil {
		return err
	}
	text := body(o.payload)
	for w, token := range tokens {
		s, err := o.client.Dial(ctx, token)
		if err != nil {
			return err
		}
		go func() {
			defer s.Close()
			for i := int64(0); s.Send(ctx, i, fmt.Sprintf("%s-hot-%d", o.prefix, (int64(w)+i)%int64(max(o.hotRooms, 1))), message(text)) == nil; i++ {
				if _, err := s.Read(ctx); err != nil {
					return
				}
			}
		}()
	}
	return nil
}

func runMixed(ctx context.Context, o *options, r *Result) error {
	rooms := roomNames(o)
	ids, err := prefill(ctx, o, rooms)
	if err != nil {
		return err
	}
	tokens, err := sessions(ctx, o.client, o.concurrency)
	if err != nil {
		return err
	}
	pick := make([]*rand.Zipf, o.concurrency)
	for i := range pick {
		pick[i] = rand.NewZipf(rand.New(rand.NewPCG(1, uint64(i))), 1.1, 4, uint64(len(rooms)-1))
	}
	text := body(o.payload)
	t, cpu, took := o.load().drive(ctx, o.machine, func(ctx context.Context, w int, _ int64) (string, error) {
		n := int(pick[w].Uint64())
		room := rooms[n]
		switch p := rand.IntN(100); {
		case p < 55: // a visitor who only reads
			_, err := o.client.Events(ctx, "", room, "limit=50")
			return "read", err
		case p < 80: // one with a session, whose own reactions are looked up
			_, err := o.client.Events(ctx, tokens[w], room, "limit=50")
			return "read-session", err
		case p < 85:
			_, err := o.client.Events(ctx, "", room, "limit=50&order=top")
			return "read-top", err
		case p < 88:
			_, err := o.client.call(ctx, "GET", o.client.room(room), tokens[w], nil)
			return "room", err
		case p < 96:
			_, err := o.client.Post(ctx, tokens[w], room, message(text))
			return "send", err
		default:
			_, err := o.client.Post(ctx, tokens[w], room, &Draft{ID: uuid7(), Type: "m.reaction",
				Target: ids[n][rand.IntN(len(ids[n]))], Key: fmt.Sprintf("k%d", rand.IntN(8))})
			return "react", err
		}
	})
	r.CPU = cpu
	t.fill(r, took)
	return nil
}

// Connect is what idle sockets cost.
type Connect struct {
	Opened    int64   `json:"opened"`
	PerSecond float64 `json:"opened_per_second"`
	Held      int64   `json:"held"`
	RSSBefore int64   `json:"server_rss_before"`
	RSSAfter  int64   `json:"server_rss_after"`
	// PerSocket is resident memory of the server's process, without what the kernel
	// keeps for the TCP connection.
	PerSocket int64 `json:"server_bytes_per_socket"`
	// CPU of holding them, after they were opened.
	Idle *CPU `json:"cpu_while_held"`
}

func runConnect(ctx context.Context, o *options, r *Result) error {
	tokens, err := sessions(ctx, o.client, min(o.connections, 1000))
	if err != nil {
		return err
	}
	rooms := roomNames(o)
	// The rooms exist, as those that people look at do.
	err = parallel(ctx, len(rooms), 32, func(ctx context.Context, i int) error {
		_, err := o.client.Post(ctx, tokens[i%len(tokens)], rooms[i], message(body(o.payload)))
		return err
	})
	if err != nil {
		return err
	}
	out := &Connect{RSSBefore: o.machine.serverRSS()}
	r.Connect = out

	var (
		mu     sync.Mutex
		t      = newTally()
		socks  []*Socket
		open   atomic.Int64
		ending atomic.Bool
		start  = time.Now()
		before = o.machine.read()
	)
	err = parallel(ctx, o.connections, o.concurrency, func(ctx context.Context, i int) error {
		began := time.Now()
		s, err := o.client.Dial(ctx, tokens[i%len(tokens)])
		for k := 0; err == nil && k < o.subs; k++ {
			if err = s.Sub(ctx, int64(k), rooms[(i*o.subs+k)%len(rooms)]); err != nil {
				break
			}
			for {
				var raw []byte
				if raw, err = s.Read(ctx); err != nil || opOf(raw) == "sub" {
					break
				}
				if opOf(raw) == "err" {
					err = frameError(raw)
					break
				}
			}
		}
		took := time.Since(began)
		mu.Lock()
		defer mu.Unlock()
		if s != nil {
			socks = append(socks, s)
		}
		if err != nil {
			t.errors[codeOf(err)]++
			return nil
		}
		t.ops++
		t.latency.Add(took)
		open.Add(1)
		go func() {
			for {
				if _, err := s.Read(context.Background()); err != nil {
					if !ending.Load() {
						open.Add(-1)
					}
					return
				}
			}
		}()
		return nil
	})
	defer func() {
		ending.Store(true)
		for _, s := range socks {
			s.Close()
		}
	}()
	if err != nil {
		return err
	}
	opened := o.machine.read()
	r.CPU = between(before, opened)
	t.fill(r, time.Since(start))
	out.Opened, out.PerSecond = t.ops, r.Throughput

	sleepUntil(ctx, time.Now().Add(o.duration))
	out.Idle = between(opened, o.machine.read())
	out.Held = open.Load()
	out.RSSAfter = o.machine.serverRSS()
	if out.RSSBefore > 0 && out.Held > 0 {
		out.PerSocket = (out.RSSAfter - out.RSSBefore) / out.Held
	}
	return nil
}
