// Package metrics counts what a process does and writes it in the text format of
// Prometheus. It has the little of a client library that flux needs.
package metrics

import (
	"bufio"
	"io"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Registry is the metrics of one process. A nil one counts and tells nothing, and so
// do the nil metrics that it makes.
type Registry struct {
	mu       sync.Mutex
	families map[string]*family
}

type family struct {
	name, help, kind string
	write            func(w *bufio.Writer)
}

func New() *Registry { return &Registry{families: map[string]*family{}} }

// add panics when the name is taken, which is a mistake in the code.
func (r *Registry) add(f *family) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.families[f.name] != nil {
		panic("metrics: " + f.name + " is there twice")
	}
	r.families[f.name] = f
}

// ServeHTTP answers a scrape.
func (r *Registry) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	_ = r.Write(w)
}

// Write writes every metric, in the order of their names.
func (r *Registry) Write(w io.Writer) error {
	r.mu.Lock()
	all := make([]*family, 0, len(r.families))
	for _, f := range r.families {
		all = append(all, f)
	}
	r.mu.Unlock()
	slices.SortFunc(all, func(a, b *family) int { return strings.Compare(a.name, b.name) })

	b := bufio.NewWriter(w)
	for _, f := range all {
		b.WriteString("# HELP " + f.name + " " + f.help + "\n# TYPE " + f.name + " " + f.kind + "\n")
		f.write(b)
	}
	return b.Flush()
}

func number(v float64) string { return strconv.FormatFloat(v, 'g', -1, 64) }

var escaper = strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`)

// Counter counts up, for each combination of the values of its labels. Values come
// from the code and not from requests, or they would never end.
type Counter struct {
	labels []string

	mu sync.RWMutex
	m  map[string]*atomic.Uint64 // by the labels as they are written
}

func (r *Registry) Counter(name, help string, labels ...string) *Counter {
	if r == nil {
		return nil
	}
	c := &Counter{labels: labels, m: map[string]*atomic.Uint64{}}
	if len(labels) == 0 {
		c.m[""] = new(atomic.Uint64) // so that it is there before it counts
	}
	r.add(&family{name, help, "counter", func(w *bufio.Writer) {
		c.mu.RLock()
		defer c.mu.RUnlock()
		keys := make([]string, 0, len(c.m))
		for k := range c.m {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			w.WriteString(name + k + " " + strconv.FormatUint(c.m[k].Load(), 10) + "\n")
		}
	}})
	return c
}

func (c *Counter) Inc(values ...string) { c.Add(1, values...) }

// Add takes as many values as the counter has labels.
func (c *Counter) Add(n uint64, values ...string) {
	if c == nil {
		return
	}
	k := c.key(values)
	c.mu.RLock()
	v := c.m[k]
	c.mu.RUnlock()
	if v == nil {
		c.mu.Lock()
		if v = c.m[k]; v == nil {
			v = new(atomic.Uint64)
			c.m[k] = v
		}
		c.mu.Unlock()
	}
	v.Add(n)
}

func (c *Counter) key(values []string) string {
	if len(values) != len(c.labels) {
		panic("metrics: a value for each label is needed")
	}
	if len(values) == 0 {
		return ""
	}
	var b strings.Builder
	for i, v := range values {
		b.WriteByte("{,"[min(i, 1)])
		b.WriteString(c.labels[i])
		b.WriteString(`="`)
		_, _ = escaper.WriteString(&b, v)
		b.WriteByte('"')
	}
	b.WriteByte('}')
	return b.String()
}

// Gauge asks for a value at every scrape.
func (r *Registry) Gauge(name, help string, f func() float64) { r.ask(name, help, "gauge", f) }

// CounterFunc is a counter that somebody else keeps.
func (r *Registry) CounterFunc(name, help string, f func() float64) { r.ask(name, help, "counter", f) }

func (r *Registry) ask(name, help, kind string, f func() float64) {
	if r == nil {
		return
	}
	r.add(&family{name, help, kind, func(w *bufio.Writer) { w.WriteString(name + " " + number(f()) + "\n") }})
}

// Info is a gauge that is always 1, for what its labels say.
func (r *Registry) Info(name, help string, labels ...string) {
	if r == nil {
		return
	}
	var names, values []string
	for i := 0; i < len(labels); i += 2 {
		names, values = append(names, labels[i]), append(values, labels[i+1])
	}
	line := name + (&Counter{labels: names}).key(values) + " 1\n"
	r.add(&family{name, help, "gauge", func(w *bufio.Writer) { w.WriteString(line) }})
}

// Histogram counts durations by how long they are.
type Histogram struct {
	bounds []float64 // in seconds, ascending
	counts []atomic.Uint64
	nanos  atomic.Uint64
}

// Latencies are bounds for what takes a millisecond when all is well.
var Latencies = []float64{.0005, .001, .002, .003, .005, .0075, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10}

func (r *Registry) Histogram(name, help string, bounds []float64) *Histogram {
	if r == nil {
		return nil
	}
	h := &Histogram{bounds: bounds, counts: make([]atomic.Uint64, len(bounds)+1)}
	r.add(&family{name, help, "histogram", func(w *bufio.Writer) {
		n := uint64(0)
		for i := range h.counts {
			le := math.Inf(1)
			if i < len(bounds) {
				le = bounds[i]
			}
			n += h.counts[i].Load()
			w.WriteString(name + `_bucket{le="` + number(le) + `"} ` + strconv.FormatUint(n, 10) + "\n")
		}
		w.WriteString(name + "_sum " + number(time.Duration(h.nanos.Load()).Seconds()) + "\n")
		w.WriteString(name + "_count " + strconv.FormatUint(n, 10) + "\n")
	}})
	return h
}

func (h *Histogram) Observe(d time.Duration) {
	if h == nil {
		return
	}
	i, _ := slices.BinarySearch(h.bounds, d.Seconds())
	h.counts[i].Add(1)
	h.nanos.Add(uint64(max(0, d)))
}
