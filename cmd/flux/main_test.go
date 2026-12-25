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
	if c.bus != "local" {
		t.Errorf("bus %q", c.bus)
	}
	for _, args := range [][]string{{"-bus", "nats"}, {"-bus", "kafka"}} {
		if _, err := parseConfig(args, func(k string) string { return env[k] }); err == nil {
			t.Errorf("%v is taken", args)
		}
	}
	env["FLUX_BUS"], env["FLUX_NATS_URL"] = "nats", "nats://x"
	if c, err := parseConfig(nil, func(k string) string { return env[k] }); err != nil || c.bus != "nats" || c.natsURL != "nats://x" {
		t.Errorf("%+v %v", c, err)
	}
	if _, err := parseConfig(nil, func(string) string { return "" }); err == nil {
		t.Error("nothing is set and nothing is wrong")
	}
}
