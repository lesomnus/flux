package main

import (
	"context"
	"errors"
	"net/http"
	"sync/atomic"
	"time"
)

// drain is in front of the API while the server ends. /healthz says no from then on, so
// that whoever sends clients here stops, and each answer has its connection closed.
type drain struct {
	next http.Handler
	on   atomic.Bool
}

func (d *drain) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if d.on.Load() {
		w.Header().Set("Connection", "close") // an upgrade writes its own
		if r.URL.Path == "/healthz" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"status":"shutting down"}` + "\n"))
			return
		}
	}
	d.next.ServeHTTP(w, r)
}

// end serves as before for the delay, but for /healthz, and then has the requests and the
// sockets end within the grace, both at once so that neither waits for the other's. What
// they stored is told to the other servers by last, within the same grace.
func (d *drain) end(delay, grace time.Duration, last func(context.Context) error, shutdown ...func(context.Context) error) error {
	d.on.Store(true)
	time.Sleep(delay)
	ctx, cancel := context.WithTimeout(context.Background(), grace)
	defer cancel()
	ended := make(chan error, len(shutdown))
	for _, f := range shutdown {
		go func() { ended <- f(ctx) }()
	}
	var errs []error
	for range shutdown {
		errs = append(errs, <-ended)
	}
	return errors.Join(append(errs, last(ctx))...)
}
