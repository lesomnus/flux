package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"sync/atomic"
	"testing"
	"time"
)

// While it drains, a server takes requests as before and tells the proxy to stop; one that
// is under way when it ends gets its answer.
func TestDrain(t *testing.T) {
	under, finish := make(chan struct{}), make(chan struct{})
	var served atomic.Bool
	d := &drain{next: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/slow" {
			close(under)
			<-finish
			served.Store(true)
		}
		_, _ = io.WriteString(w, "served")
	})}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: d}
	go func() { _ = srv.Serve(l) }()
	get := func(path string) (int, bool, string) {
		res, err := http.Get("http://" + l.Addr().String() + path)
		if err != nil {
			t.Error(err)
			return 0, false, ""
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return res.StatusCode, res.Close, string(b)
	}

	if code, closed, _ := get("/healthz"); code != 200 || closed {
		t.Errorf("before: %d, closed %v", code, closed)
	}
	slow, ended := make(chan string, 1), make(chan error, 1)
	inOrder := false
	last := func(context.Context) error { inOrder = served.Load(); return nil }
	go func() { _, _, b := get("/slow"); slow <- b }()
	<-under
	started := time.Now()
	sockets := func(ctx context.Context) error { <-ctx.Done(); return nil } // as slow as may be
	go func() { ended <- d.end(300*time.Millisecond, 2*time.Second, last, srv.Shutdown, sockets) }()
	for !d.on.Load() {
		time.Sleep(time.Millisecond)
	}
	if code, closed, _ := get("/healthz"); code != 503 || !closed {
		t.Errorf("draining: healthz %d, closed %v", code, closed)
	}
	if code, closed, body := get("/x"); code != 200 || !closed || body != "served" {
		t.Errorf("draining: %d, closed %v, %q", code, closed, body)
	}
	time.Sleep(400*time.Millisecond - time.Since(started))
	if c, err := net.DialTimeout("tcp", l.Addr().String(), time.Second); err == nil {
		c.Close()
		t.Error("it listens after the delay")
	}
	close(finish)
	if b := <-slow; b != "served" {
		t.Errorf("the request under way got %q", b)
	}
	if err := <-ended; err != nil {
		t.Error(err)
	}
	if !inOrder {
		t.Error("the last step came before the request under way was answered")
	}
}
