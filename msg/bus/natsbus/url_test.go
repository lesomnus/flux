package natsbus

import (
	"log/slog"
	"strings"
	"testing"
)

// What it says is printed when the server does not start.
func TestErrorsHaveNoPassword(t *testing.T) {
	for _, u := range []string{"nats://u:hunter2 @127.0.0.1:1", "nats://u:hunter2@127.0.0.1:port"} {
		if _, err := Connect(Options{URL: u, Log: slog.Default()}); err == nil || strings.Contains(err.Error(), "hunter2") {
			t.Error(err)
		}
	}
}
