package main

import (
	"log/slog"
	"net"
	"net/http"
	"net/http/pprof"
	"runtime"
	rtmetrics "runtime/metrics"
	"syscall"
	"time"

	"github.com/lesomnus/flux/msg/metrics"
)

// processMetrics is about the Go runtime. Reading them does not stop it.
func processMetrics(r *metrics.Registry) {
	r.Gauge("go_goroutines", "Goroutines.", func() float64 { return float64(runtime.NumGoroutine()) })
	read := func(name string) func() float64 {
		return func() float64 {
			s := []rtmetrics.Sample{{Name: name}}
			rtmetrics.Read(s)
			if s[0].Value.Kind() != rtmetrics.KindUint64 {
				return 0
			}
			return float64(s[0].Value.Uint64())
		}
	}
	r.Gauge("flux_go_heap_bytes", "Memory of objects, those not collected yet included.", read("/memory/classes/heap/objects:bytes"))
	r.Gauge("flux_go_memory_bytes", "Memory that the runtime has from the system.", read("/memory/classes/total:bytes"))
	r.CounterFunc("flux_go_gc_cycles_total", "Garbage collections.", read("/gc/cycles/total:gc-cycles"))
	r.CounterFunc("process_cpu_seconds_total", "Time on the CPU, the system's part included.", func() float64 {
		var u syscall.Rusage
		if syscall.Getrusage(syscall.RUSAGE_SELF, &u) != nil {
			return 0
		}
		return time.Duration(u.Utime.Nano() + u.Stime.Nano()).Seconds()
	})
	start := float64(time.Now().UnixMilli()) / 1000
	r.Gauge("process_start_time_seconds", "When the process started.", func() float64 { return start })
}

// debugHandler has what is not for the public: /metrics and /debug/pprof/. Nothing
// of it asks who calls.
func debugHandler(r *metrics.Registry) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /metrics", r)
	mux.HandleFunc("/debug/pprof/", pprof.Index)
	mux.HandleFunc("/debug/pprof/cmdline", pprof.Cmdline)
	mux.HandleFunc("/debug/pprof/profile", pprof.Profile)
	mux.HandleFunc("/debug/pprof/symbol", pprof.Symbol)
	mux.HandleFunc("/debug/pprof/trace", pprof.Trace)
	return mux
}

// serveDebug listens on a port of its own until it is closed. An empty address is
// none at all.
func serveDebug(address string, r *metrics.Registry, log *slog.Logger) (stop func(), err error) {
	if address == "" {
		return func() {}, nil
	}
	l, err := net.Listen("tcp", address)
	if err != nil {
		return nil, err
	}
	at := l.Addr().(*net.TCPAddr)
	log.Info("serving metrics and profiles", "address", at.String())
	if !at.IP.IsLoopback() {
		log.Warn("the debug listener is open to other machines, and asks nobody for a credential")
	}
	return serveOn(l, debugHandler(r)), nil
}

// serveMetrics is for a Prometheus on another machine, which has no business with what a
// profile shows.
func serveMetrics(address string, r *metrics.Registry, log *slog.Logger) (stop func(), err error) {
	if address == "" {
		return func() {}, nil
	}
	l, err := net.Listen("tcp", address)
	if err != nil {
		return nil, err
	}
	log.Info("serving metrics", "address", l.Addr().String())
	mux := http.NewServeMux()
	mux.Handle("GET /metrics", r)
	return serveOn(l, mux), nil
}

func serveOn(l net.Listener, h http.Handler) (stop func()) {
	srv := &http.Server{Handler: h, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = srv.Serve(l) }()
	return func() { _ = srv.Close() }
}
