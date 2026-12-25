package main

import (
	"testing"
	"time"
)

func TestParseConfig(t *testing.T) {
	env := map[string]string{
		"FLUX_DATABASE_URL": "postgres://x", "FLUX_DIRECTORY_FILE": "d.yaml",
		"FLUX_LISTEN": ":1", "FLUX_SESSION_TTL": "5m",
	}
	c, err := parseConfig([]string{"-listen", ":2"}, func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	if c.listen != ":2" || c.sessionTTL != 5*time.Minute || c.databaseURL != "postgres://x" {
		t.Errorf("%+v", c)
	}
	if _, err := parseConfig(nil, func(string) string { return "" }); err == nil {
		t.Error("nothing is set and nothing is wrong")
	}
}
