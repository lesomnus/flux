package metrics

import (
	"strings"
	"testing"
	"time"
)

func TestWrite(t *testing.T) {
	r := New()
	c := r.Counter("b_total", "Counts.", "code", "why")
	c.Inc("200", `a "b"`+"\n")
	c.Add(2, "200", `a "b"`+"\n")
	r.Counter("c_total", "None yet.")
	r.Gauge("a", "Asked.", func() float64 { return 1.5 })
	r.Info("i", "What it is.", "version", "v1")
	h := r.Histogram("h_seconds", "Times.", []float64{.001, 1})
	h.Observe(time.Millisecond) // a bound is within
	h.Observe(500 * time.Millisecond)
	h.Observe(time.Minute)

	var out strings.Builder
	if err := r.Write(&out); err != nil {
		t.Fatal(err)
	}
	want := `# HELP a Asked.
# TYPE a gauge
a 1.5
# HELP b_total Counts.
# TYPE b_total counter
b_total{code="200",why="a \"b\"\n"} 3
# HELP c_total None yet.
# TYPE c_total counter
c_total 0
# HELP h_seconds Times.
# TYPE h_seconds histogram
h_seconds_bucket{le="0.001"} 1
h_seconds_bucket{le="1"} 2
h_seconds_bucket{le="+Inf"} 3
h_seconds_sum 60.501
h_seconds_count 3
# HELP i What it is.
# TYPE i gauge
i{version="v1"} 1
`
	if out.String() != want {
		t.Errorf("got\n%s", out.String())
	}
}

func TestNil(t *testing.T) {
	var r *Registry
	r.Counter("a", "").Inc()
	r.Histogram("b", "", Latencies).Observe(time.Second)
	r.Gauge("c", "", nil)
	r.Info("d", "")
}
