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
	env["FLUX_WEBHOOKS_ALLOW"] = "10.43.0.0/16"
	if c, err := parseConfig(nil, func(k string) string { return env[k] }); err != nil || len(c.webhooksAllow) != 1 {
		t.Errorf("%+v %v", c, err)
	}
	env["FLUX_WEBHOOKS_ALLOW"] = "example.com"
	if _, err := parseConfig(nil, func(k string) string { return env[k] }); err == nil {
		t.Error("a name is taken for a range")
	}
	delete(env, "FLUX_WEBHOOKS_ALLOW")
	env["FLUX_BUS"], env["FLUX_NATS_URL"] = "nats", "nats://x"
	if c, err := parseConfig(nil, func(k string) string { return env[k] }); err != nil || c.bus != "nats" || c.natsURL != "nats://x" {
		t.Errorf("%+v %v", c, err)
	}
	if _, err := parseConfig(nil, func(string) string { return "" }); err == nil {
		t.Error("nothing is set and nothing is wrong")
	}
}

func TestSoftConfig(t *testing.T) {
	env := map[string]string{
		"FLUX_DATABASE_URL": "postgres://x", "FLUX_DIRECTORY_FILE": "d.yaml",
		"FLUX_RATE_SESSIONS": "off", "FLUX_RATE_TYPING": "1/s", "FLUX_SWEEP": "false",
	}
	getenv := func(k string) string { return env[k] }
	c, err := parseConfig([]string{"-rate-typing", "3/s:4", "-sweep-interval", "1m"}, getenv)
	if err != nil {
		t.Fatal(err)
	}
	if s := c.soft; !s.limits.Sessions.Unlimited() || s.limits.Sockets.N != 300 || s.limits.Typing.Burst != 4 ||
		s.sweep || s.sweepInterval != time.Minute || s.sweepRooms != 5000 {
		t.Errorf("%+v", s)
	}
	for name, v := range map[string]string{
		"FLUX_RATE_SOCKETS": "fast", "FLUX_SWEEP": "maybe", "FLUX_SWEEP_INTERVAL": "-1s", "FLUX_SWEEP_BATCH": "0",
	} {
		old := env[name]
		env[name] = v
		if _, err := parseConfig(nil, getenv); err == nil {
			t.Errorf("%s=%s is accepted", name, v)
		}
		env[name] = old
	}
}

func TestFilesConfig(t *testing.T) {
	parse := func(kv ...string) error {
		env := map[string]string{"FLUX_DATABASE_URL": "postgres://x", "FLUX_DIRECTORY_FILE": "d.yaml"}
		for i := 0; i < len(kv); i += 2 {
			env[kv[i]] = kv[i+1]
		}
		_, err := parseConfig(nil, func(k string) string { return env[k] })
		return err
	}
	s3 := []string{"FLUX_FILES", "s3", "FLUX_FILES_URL", "http://x", "FLUX_FILES_S3_URL", "http://s3/b", "FLUX_FILES_S3_ACCESS_KEY", "a"}
	for _, kv := range [][]string{
		{"FLUX_FILES", "dir", "FLUX_FILES_URL", "http://x", "FLUX_FILES_DIR", "/x"},
		append(s3, "FLUX_FILES_S3_SECRET_KEY", "s"),
	} {
		if err := parse(kv...); err != nil {
			t.Errorf("%v: %v", kv, err)
		}
	}
	for _, kv := range [][]string{
		{"FLUX_FILES", "tape", "FLUX_FILES_URL", "http://x"},
		{"FLUX_FILES", "dir", "FLUX_FILES_DIR", "/x"},
		{"FLUX_FILES", "dir", "FLUX_FILES_URL", "http://x"},
		{"FLUX_FILES", "dir", "FLUX_FILES_URL", "http://x", "FLUX_FILES_DIR", "/x", "FLUX_FILES_TTL", "1s"},
		s3,
	} {
		if parse(kv...) == nil {
			t.Errorf("%v is accepted", kv)
		}
	}
}

func TestDirectoryConfig(t *testing.T) {
	env := map[string]string{"FLUX_DATABASE_URL": "postgres://x"}
	getenv := func(k string) string { return env[k] }
	with := func(kv ...string) (*config, error) {
		clear(env)
		env["FLUX_DATABASE_URL"] = "postgres://x"
		for i := 0; i < len(kv); i += 2 {
			env[kv[i]] = kv[i+1]
		}
		return parseConfig(nil, getenv)
	}
	c, err := with("FLUX_DIRECTORY", "remote", "FLUX_DIRECTORY_URL", "http://x", "FLUX_DIRECTORY_TOKEN", "t", "FLUX_DIRECTORY_STALE", "1h")
	if err != nil || c.directory.token != "t" || c.directory.stale != time.Hour || c.directory.every != 5*time.Second {
		t.Errorf("%+v %v", c, err)
	}
	for _, kv := range [][]string{
		{"FLUX_DIRECTORY", "remote", "FLUX_DIRECTORY_URL", "http://x"},
		{"FLUX_DIRECTORY", "remote", "FLUX_DIRECTORY_TOKEN", "t"},
		{"FLUX_DIRECTORY", "ldap", "FLUX_DIRECTORY_FILE", "d.yaml"},
		{"FLUX_DIRECTORY_FILE", "d.yaml", "FLUX_DIRECTORY_INTERVAL", "0s"},
		{"FLUX_DIRECTORY_FILE", "d.yaml", "FLUX_DIRECTORY_STALE", "soon"},
	} {
		if _, err := with(kv...); err == nil {
			t.Errorf("%v is accepted", kv)
		}
	}
}
