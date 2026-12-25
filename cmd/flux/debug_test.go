package main

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/lesomnus/flux/msg/metrics"
)

func TestDebug(t *testing.T) {
	c, err := parseConfig(nil, func(k string) string {
		return map[string]string{"FLUX_DATABASE_URL": "postgres://x", "FLUX_DIRECTORY_FILE": "d.yaml"}[k]
	})
	if err != nil || c.debugListen != "" {
		t.Errorf("it is not off by default: %q %v", c.debugListen, err)
	}

	reg := metrics.New()
	processMetrics(reg)
	srv := httptest.NewServer(debugHandler(reg))
	defer srv.Close()
	for path, want := range map[string]string{
		"/metrics":                       "\ngo_goroutines ",
		"/debug/pprof/":                  "goroutine",
		"/debug/pprof/heap?debug=1":      "heap profile",
		"/debug/pprof/profile?seconds=1": "",
	} {
		res, err := http.Get(srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if res.StatusCode != 200 || !strings.Contains(string(body), want) {
			t.Errorf("%s: %d %.200s", path, res.StatusCode, body)
		}
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	stop, err := serveDebug("127.0.0.1:0", reg, log)
	if err != nil {
		t.Fatal(err)
	}
	stop()
	if _, err := serveDebug("nonsense", reg, log); err == nil {
		t.Error("a bad address is taken")
	}
}
