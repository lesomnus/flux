// Command fluxbench puts load on a flux message server and says how it did.
//
//	fluxbench <scenario> [flags]     one result as JSON, and a line for people
//	fluxbench summary <dir>...       medians of the results in directories
//	fluxbench compare <dir>          two versions, as bench/compare.sh left them there
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"runtime"
	"slices"
	"sync/atomic"
	"time"
)

type options struct {
	scenario string

	url, board, prefix, out, label string
	duration, warmup, gapWait      time.Duration
	concurrency, rooms, payload    int
	rate                           float64
	subscribers, senders, subs     int
	view, order                    string
	limit, prefill                 int
	auth                           bool
	connections                    int
	serverPID, sendURL             string
	pg, mark                       string
	hotSenders, hotRooms           int
	writes                         float64
	react                          bool

	client       *Client
	senderClient *Client // of fanout and many-rooms
	machine      *machine
}

func (o *options) load() load {
	return load{workers: o.concurrency, rate: o.rate, duration: o.duration, warmup: o.warmup}
}

// Result is what a run prints. Latencies are in milliseconds.
type Result struct {
	Scenario string         `json:"scenario"`
	Label    string         `json:"label"`
	Params   map[string]any `json:"params"`
	Started  time.Time      `json:"started"`
	Seconds  float64        `json:"seconds"`
	// Rate is what was asked for in all, 0 for a closed loop.
	Rate       float64          `json:"rate"`
	Ops        int64            `json:"ops"`
	Throughput float64          `json:"ops_per_second"`
	Errors     map[string]int64 `json:"errors"`
	// Latency counts from when an operation was due. In a closed loop that is when
	// it started.
	Latency *Latency `json:"latency_ms"`
	// Service counts from when it started, and Late is how long it was overdue by
	// then. Both are only there with a rate.
	Service  *Latency            `json:"service_ms,omitempty"`
	Late     *Latency            `json:"late_ms,omitempty"`
	Kinds    map[string]*Latency `json:"kinds_ms,omitempty"`
	Delivery *Delivery           `json:"delivery,omitempty"`
	Connect  *Connect            `json:"connect,omitempty"`
	CPU      *CPU                `json:"cpu_cores,omitempty"`
	RSS      int64               `json:"server_rss,omitempty"`
	// Notes say what makes the numbers something else than the server's best.
	Notes []string `json:"notes,omitempty"`
}

func main() {
	if len(os.Args) < 2 {
		usageAndExit()
	}
	name := os.Args[1]
	if name == "summary" {
		if err := summarize(os.Stdout, os.Args[2:]); err != nil {
			fatal(err)
		}
		return
	}
	if name == "compare" && len(os.Args) == 3 {
		if err := compare(os.Stdout, os.Args[2]); err != nil {
			fatal(err)
		}
		return
	}
	s, ok := scenarios[name]
	if !ok {
		usageAndExit()
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if err := runScenario(ctx, name, s, os.Args[2:]); err != nil {
		fatal(err)
	}
}

func fatal(err error) {
	fmt.Fprintln(os.Stderr, "fluxbench:", err)
	os.Exit(1)
}

func usageAndExit() {
	fmt.Fprintln(os.Stderr, "usage: fluxbench <scenario> [flags]\n       fluxbench summary <dir>...\n       fluxbench compare <dir>\n\nscenarios:")
	for _, n := range slices.Sorted(maps.Keys(scenarios)) {
		fmt.Fprintf(os.Stderr, "  %-11s %s\n", n, scenarios[n].about)
	}
	fmt.Fprintln(os.Stderr, "\nfluxbench <scenario> -h lists the flags")
	os.Exit(2)
}

func runScenario(ctx context.Context, name string, s scenario, args []string) error {
	o := &options{
		scenario: name, duration: 10 * time.Second, warmup: 2 * time.Second, concurrency: 32, rooms: 1, payload: 120,
		subscribers: 100, senders: 5, subs: 1, limit: 50, prefill: 200, connections: 1000, gapWait: 200 * time.Millisecond,
	}
	if s.defaults != nil {
		s.defaults(o)
	}
	fs := flag.NewFlagSet("fluxbench "+name, flag.ExitOnError)
	fs.StringVar(&o.url, "url", "http://127.0.0.1:8080", "the server; several of one deployment, with commas between, are used in turns")
	fs.StringVar(&o.sendURL, "send-url", "", "fanout, many-rooms: the server of the senders, when it is not that of the subscribers")
	fs.StringVar(&o.board, "board", "demo", "a board that anyone may write to; public reads need its public_read")
	fs.StringVar(&o.prefix, "prefix", "bench-"+uuid7(), "names the rooms; a new one each run when left out")
	fs.StringVar(&o.out, "out", "", "file for the JSON result; standard output when empty")
	fs.StringVar(&o.label, "label", "", "names the result in a summary; the scenario when empty")
	fs.DurationVar(&o.duration, "duration", o.duration, "how long to measure")
	fs.DurationVar(&o.warmup, "warmup", o.warmup, "load before that, not measured")
	fs.IntVar(&o.concurrency, "concurrency", o.concurrency, "workers; for send-ws the sockets")
	fs.Float64Var(&o.rate, "rate", o.rate, "operations per second in total; 0 is as fast as the workers go (closed loop)")
	fs.IntVar(&o.rooms, "rooms", o.rooms, "how many rooms")
	fs.IntVar(&o.payload, "payload", o.payload, "bytes of a message's body")
	fs.IntVar(&o.subscribers, "subscribers", o.subscribers, "fanout, many-rooms: sockets that listen")
	fs.IntVar(&o.senders, "senders", o.senders, "fanout, many-rooms: sockets that send")
	fs.IntVar(&o.subs, "subs", o.subs, "many-rooms, connect: rooms of each socket, 50 at most")
	fs.DurationVar(&o.gapWait, "gap-wait", o.gapWait, "fanout, many-rooms: how long a gap may close by itself before it is read over HTTP")
	fs.StringVar(&o.view, "view", "messages", "read: messages or log")
	fs.StringVar(&o.order, "order", "new", "read: new, old or top")
	fs.IntVar(&o.limit, "limit", o.limit, "read: events of a page")
	fs.IntVar(&o.prefill, "prefill", o.prefill, "read, mixed: messages in each room beforehand")
	fs.BoolVar(&o.auth, "auth", false, "read: with a session")
	fs.IntVar(&o.connections, "connections", o.connections, "connect: how many")
	fs.StringVar(&o.serverPID, "server-pid", "", "the processes of the servers on this machine, with commas between, to read their CPU and memory")
	fs.StringVar(&o.pg, "pg-container", "", "id of PostgreSQL's container on this machine, to read its CPU")
	fs.StringVar(&o.mark, "mark", "", "a file to make when the warm-up is over, for a profiler to start at")
	fs.IntVar(&o.hotSenders, "hot-senders", 0, "read: sockets that meanwhile send to other rooms as fast as they can")
	fs.Float64Var(&o.writes, "writes", 0, "read: messages per second that meanwhile come to the rooms that are read")
	fs.BoolVar(&o.react, "react", false, "read: with -auth, each reader has a reaction on the page")
	fs.IntVar(&o.hotRooms, "hot-rooms", 1, "read: how many rooms those are")
	_ = fs.Parse(args)
	if o.label == "" {
		o.label = name
	}
	if o.concurrency < 1 || o.rooms < 1 || o.senders < 1 || o.subs < 1 || o.prefill < 1 || o.payload < 1 {
		return fmt.Errorf("counts and sizes start at 1")
	}

	o.client = NewClient(o.url, o.board)
	o.senderClient = o.client
	if o.sendURL != "" {
		o.senderClient = NewClient(o.sendURL, o.board)
	}
	if name == "connect" {
		o.client.spread()
	}
	var err error
	if o.machine, err = newMachine(o.serverPID, o.pg); err != nil {
		return err
	}
	o.machine.mark = o.mark
	r := &Result{
		Scenario: name, Label: o.label, Params: map[string]any{}, Started: time.Now().UTC(), Rate: o.rate,
		Errors: map[string]int64{}, Kinds: map[string]*Latency{},
	}
	fs.VisitAll(func(f *flag.Flag) {
		switch f.Name {
		case "out", "label", "server-pid", "pg-container", "prefix", "mark":
		default:
			r.Params[f.Name] = f.Value.String()
		}
	})
	if err := s.run(ctx, o, r); err != nil {
		return err
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	r.RSS = o.machine.serverRSS()
	r.Notes = notes(r)

	raw, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	if o.out == "" {
		_, err = os.Stdout.Write(raw)
	} else {
		err = os.WriteFile(o.out, raw, 0o644)
	}
	fmt.Fprintln(os.Stderr, line(r))
	return err
}

// notes says when a number is not the server's to answer for.
func notes(r *Result) []string {
	var out []string
	note := func(f string, a ...any) { out = append(out, fmt.Sprintf(f, a...)) }
	if c := r.CPU; c != nil {
		n := float64(runtime.NumCPU())
		if c.Idle < 0.1*n {
			note("the machine had %.1f of %.0f cores idle: the load generator (%.1f) and the server compete for it, so this is a floor of what the server can do", c.Idle, n, c.Client)
		}
		if known := c.Server + c.Postgres; known > 0 && c.Client > known {
			note("the load generator used more CPU (%.1f) than what it measured (%.1f)", c.Client, known)
		}
		if c.Other > 1 {
			note("other processes used %.1f cores meanwhile", c.Other)
		}
	}
	if r.Rate > 0 && r.Throughput < 0.95*r.Rate {
		note("the rate was not reached: %.0f of %.0f per second", r.Throughput, r.Rate)
	}
	if r.Late != nil && r.Latency != nil && r.Late.P99 > 10 && r.Late.P99 > r.Latency.P99/4 {
		if r.Service != nil {
			note("operations waited for a free worker (p99 %.0f ms): the server is behind the rate, or -concurrency is too low", r.Late.P99)
		} else {
			note("the load generator sent late (p99 %.0f ms)", r.Late.P99)
		}
	}
	return out
}

func line(r *Result) string {
	s := fmt.Sprintf("%-22s", r.Label)
	if d := r.Delivery; d != nil {
		s += fmt.Sprintf(" %.0f sends/s, %.0f deliveries/s", r.Throughput, d.PerSecond)
		if l := d.Latency; l != nil {
			s += fmt.Sprintf(", delivery p50 %.1f p90 %.1f p99 %.1f max %.0f ms", l.P50, l.P90, l.P99, l.Max)
		}
		s += fmt.Sprintf(", undelivered %d/%d, gaps %d, fills %d, slow %d", d.Undelivered, d.Expected, d.Gaps, d.Fills, d.Slow)
	} else {
		s += fmt.Sprintf(" %.0f ops/s", r.Throughput)
		if l := r.Latency; l != nil {
			s += fmt.Sprintf(", p50 %.1f p90 %.1f p99 %.1f max %.0f ms", l.P50, l.P90, l.P99, l.Max)
		}
	}
	if c := r.Connect; c != nil {
		s += fmt.Sprintf(", held %d, %.1f KiB each", c.Held, float64(c.PerSocket)/1024)
	}
	if c := r.CPU; c != nil {
		s += fmt.Sprintf(", cpu server %.1f pg %.1f bench %.1f other %.1f", c.Server, c.Postgres, c.Client, c.Other)
	}
	if len(r.Errors) > 0 {
		s += fmt.Sprintf(", errors %v", r.Errors)
	}
	for _, n := range r.Notes {
		s += "\n  ! " + n
	}
	return s
}

// spread uses several source addresses towards a loopback server, since one has
// only some 28,000 ports.
func (c *Client) spread() {
	u, err := url.Parse(c.bases[0])
	if err != nil || !net.ParseIP(u.Hostname()).IsLoopback() || net.ParseIP(u.Hostname()).To4() == nil {
		return
	}
	var n atomic.Uint32
	c.http.Transport.(*http.Transport).DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		d := net.Dialer{Timeout: 10 * time.Second, LocalAddr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, byte(2+n.Add(1)%8))}}
		return d.DialContext(ctx, network, addr)
	}
}
