package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"strconv"
	"time"

	"github.com/lesomnus/flux/msg/admin"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/session"
)

// directoryConfig says where tenants, boards and staff are looked up.
type directoryConfig struct {
	kind  string
	file  string
	url   string
	token string
	every time.Duration
	stale time.Duration
	keep  bool
}

// flags registers what names a directory. A bad variable is an error of what it
// returns.
func (c *directoryConfig) flags(fs *flag.FlagSet, getenv func(string) string) error {
	var errs []error
	env := func(name, fallback string) string {
		if v := getenv(name); v != "" {
			return v
		}
		return fallback
	}
	duration := func(p *time.Duration, flag, name string, fallback time.Duration, usage string) {
		if v := getenv(name); v != "" {
			d, err := time.ParseDuration(v)
			if err != nil {
				errs = append(errs, fmt.Errorf("%s: %w", name, err))
			}
			fallback = d
		}
		fs.DurationVar(p, flag, fallback, usage+" ($"+name+")")
	}
	fs.StringVar(&c.kind, "directory", env("FLUX_DIRECTORY", "file"), "where tenants and boards are: file, or remote for a control plane ($FLUX_DIRECTORY)")
	fs.StringVar(&c.file, "directory-file", env("FLUX_DIRECTORY_FILE", ""), "YAML file of tenants and boards; with remote, of more staff ($FLUX_DIRECTORY_FILE)")
	fs.StringVar(&c.url, "directory-url", env("FLUX_DIRECTORY_URL", ""), "URL of the control plane's directory ($FLUX_DIRECTORY_URL)")
	fs.StringVar(&c.token, "directory-token", "", "token of the control plane's directory ($FLUX_DIRECTORY_TOKEN)")
	duration(&c.every, "directory-interval", "FLUX_DIRECTORY_INTERVAL", 5*time.Second, "how often the file is read again, or the control plane asked what changed")
	duration(&c.stale, "directory-stale", "FLUX_DIRECTORY_STALE", directory.DefaultStale, "how long to go on with what is known while the control plane is away")
	if v := getenv("FLUX_DIRECTORY_KEEP"); v != "" {
		var err error
		if c.keep, err = strconv.ParseBool(v); err != nil {
			errs = append(errs, fmt.Errorf("FLUX_DIRECTORY_KEEP: %w", err))
		}
	}
	fs.BoolVar(&c.keep, "directory-keep", c.keep, "keep what the control plane says in the database, encrypted, so that a server can start while it is away ($FLUX_DIRECTORY_KEEP)")
	return errors.Join(errs...)
}

// check fills in the secret, which -h would show as a default, and is called after
// the flags are parsed.
func (c *directoryConfig) check(getenv func(string) string) error {
	if c.token == "" {
		c.token = getenv("FLUX_DIRECTORY_TOKEN")
	}
	var errs []error
	switch c.kind {
	case "file":
		if c.file == "" {
			errs = append(errs, errors.New("no directory: set FLUX_DIRECTORY_FILE, or FLUX_DIRECTORY=remote"))
		}
	case "remote":
		if c.url == "" || c.token == "" {
			errs = append(errs, errors.New("a remote directory needs FLUX_DIRECTORY_URL and FLUX_DIRECTORY_TOKEN"))
		}
	default:
		errs = append(errs, fmt.Errorf("unknown directory %q: file or remote", c.kind))
	}
	if c.every <= 0 || c.stale <= 0 {
		errs = append(errs, errors.New("the interval of the directory, and how long it may be stale, must be positive"))
	}
	return errors.Join(errs...)
}

// open keeps the directory up to date until ctx ends. What a control plane says goes into
// answers, encrypted with the secrets of sessions, if that is asked for and they are given.
func (c *directoryConfig) open(ctx context.Context, log *slog.Logger, reg *metrics.Registry, answers directory.Answers, secrets []session.Secret) (directory.Directory, admin.Authenticator, error) {
	var file *directory.File
	if c.file != "" {
		var err error
		if file, err = directory.OpenFile(c.file); err != nil {
			return nil, nil, err
		}
		go file.Watch(ctx, c.every, log)
	}
	if c.kind == "file" {
		directoryAge(reg, file)
		return file, file, nil
	}

	o := directory.RemoteOptions{URL: c.url, Token: c.token, Stale: c.stale, Log: log, Metrics: reg}
	if c.keep && len(secrets) > 0 {
		o.Answers = answers
		for _, s := range secrets {
			o.Secrets = append(o.Secrets, s.Key)
		}
	}
	r, err := directory.NewRemote(o)
	if err != nil {
		return nil, nil, err
	}
	if err := r.Check(ctx); err != nil {
		return nil, nil, err
	}
	directoryAge(reg, r)
	go r.Watch(ctx, c.every)
	if file == nil {
		return r, r, nil
	}
	return r, admin.Any{file, r}, nil
}

func directoryAge(reg *metrics.Registry, d interface{ Age() time.Duration }) {
	reg.Gauge("flux_directory_age_seconds", "Since when the settings of tenants and boards may be out of date: the last good look at the directory.",
		func() float64 { return d.Age().Seconds() })
}
