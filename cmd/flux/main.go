// Command flux is the message server.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/lesomnus/flux/msg/api"
	"github.com/lesomnus/flux/msg/bus"
	"github.com/lesomnus/flux/msg/bus/natsbus"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

func main() {
	command := ""
	if len(os.Args) > 1 {
		command = os.Args[1]
	}
	if command != "serve" && command != "sweep" {
		fmt.Fprintln(os.Stderr, "usage: flux serve|sweep [flags]")
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var err error
	if command == "sweep" {
		err = sweep(ctx, os.Args[2:], os.Getenv, os.Stdout)
	} else {
		err = serve(ctx, os.Args[2:])
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "flux:", err)
		os.Exit(1)
	}
}

type config struct {
	databaseURL    string
	listen         string
	directoryFile  string
	directoryEvery time.Duration
	sessionSecrets string
	sessionTTL     time.Duration
	presenceEvery  time.Duration
	shutdownGrace  time.Duration
	logLevel       slog.Level
	logFormat      string
	soft           softConfig
	bus            string
	natsURL        string
	natsCreds      string
}

// parseConfig reads the flags, whose defaults come from the environment.
func parseConfig(args []string, getenv func(string) string) (*config, error) {
	c := &config{}
	fs := flag.NewFlagSet("flux serve", flag.ContinueOnError)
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
	if err := c.logLevel.UnmarshalText([]byte(env("FLUX_LOG_LEVEL", "info"))); err != nil {
		errs = append(errs, fmt.Errorf("FLUX_LOG_LEVEL: %w", err))
	}

	// Secrets are shown by -h when they are defaults, so these are filled in after.
	fs.StringVar(&c.natsURL, "nats-url", "", "NATS servers, separated by commas ($FLUX_NATS_URL)")
	fs.StringVar(&c.databaseURL, "database-url", "", "PostgreSQL URL ($FLUX_DATABASE_URL)")
	fs.StringVar(&c.sessionSecrets, "session-secrets", "", "kid:secret[,kid:secret...]; the first signs, all verify ($FLUX_SESSION_SECRETS)")
	fs.StringVar(&c.listen, "listen", env("FLUX_LISTEN", ":8080"), "address to serve on ($FLUX_LISTEN)")
	fs.StringVar(&c.directoryFile, "directory-file", env("FLUX_DIRECTORY_FILE", ""), "YAML file of tenants and boards ($FLUX_DIRECTORY_FILE)")
	duration(&c.directoryEvery, "directory-interval", "FLUX_DIRECTORY_INTERVAL", 5*time.Second, "how often the directory file is read again")
	duration(&c.sessionTTL, "session-ttl", "FLUX_SESSION_TTL", session.DefaultTTL, "life of a session")
	duration(&c.presenceEvery, "presence-interval", "FLUX_PRESENCE_INTERVAL", 10*time.Second, "how often presence counts are sent")
	duration(&c.shutdownGrace, "shutdown-grace", "FLUX_SHUTDOWN_GRACE", 10*time.Second, "how long open requests and sockets get at the end")
	fs.TextVar(&c.logLevel, "log-level", c.logLevel, "debug, info, warn or error ($FLUX_LOG_LEVEL)")
	fs.StringVar(&c.logFormat, "log-format", env("FLUX_LOG_FORMAT", "text"), "text or json ($FLUX_LOG_FORMAT)")
	errs = append(errs, c.soft.flags(fs, getenv))
	fs.StringVar(&c.bus, "bus", env("FLUX_BUS", "local"), "what joins the servers of a deployment: local for a single one, or nats ($FLUX_BUS)")
	fs.StringVar(&c.natsCreds, "nats-creds", env("FLUX_NATS_CREDS", ""), "NATS credentials file ($FLUX_NATS_CREDS)")
	if err := fs.Parse(args); err != nil {
		return nil, err
	}

	if c.databaseURL == "" {
		c.databaseURL = getenv("FLUX_DATABASE_URL")
	}
	if c.sessionSecrets == "" {
		c.sessionSecrets = getenv("FLUX_SESSION_SECRETS")
	}
	if c.natsURL == "" {
		c.natsURL = getenv("FLUX_NATS_URL")
	}
	switch {
	case c.bus != "local" && c.bus != "nats":
		errs = append(errs, fmt.Errorf("unknown bus %q", c.bus))
	case c.bus == "nats" && c.natsURL == "":
		errs = append(errs, errors.New("no NATS: set FLUX_NATS_URL"))
	}
	if c.databaseURL == "" {
		errs = append(errs, errors.New("no database: set FLUX_DATABASE_URL"))
	}
	if c.directoryFile == "" {
		errs = append(errs, errors.New("no directory: set FLUX_DIRECTORY_FILE"))
	}
	if c.directoryEvery <= 0 {
		errs = append(errs, errors.New("the directory interval must be positive"))
	}
	if c.logFormat != "text" && c.logFormat != "json" {
		errs = append(errs, fmt.Errorf("unknown log format %q", c.logFormat))
	}
	errs = append(errs, c.soft.check())
	return c, errors.Join(errs...)
}

func serve(ctx context.Context, args []string) error {
	c, err := parseConfig(args, os.Getenv)
	if errors.Is(err, flag.ErrHelp) {
		return nil
	}
	if err != nil {
		return err
	}
	opts := &slog.HandlerOptions{Level: c.logLevel}
	var handler slog.Handler = slog.NewTextHandler(os.Stderr, opts)
	if c.logFormat == "json" {
		handler = slog.NewJSONHandler(os.Stderr, opts)
	}
	log := slog.New(handler)

	secrets, err := session.ParseSecrets(c.sessionSecrets)
	if err != nil {
		return fmt.Errorf("FLUX_SESSION_SECRETS: %w", err)
	}
	dir, err := directory.OpenFile(c.directoryFile)
	if err != nil {
		return fmt.Errorf("directory: %w", err)
	}
	go dir.Watch(ctx, c.directoryEvery, log)
	issuer, err := session.NewIssuer(dir, secrets, c.sessionTTL)
	if err != nil {
		return err
	}
	st, err := store.Open(ctx, c.databaseURL)
	if err != nil {
		return fmt.Errorf("store: %w", err)
	}
	defer st.Close()
	var b bus.Bus = bus.NewLocal()
	if c.bus == "nats" {
		b, err = natsbus.Connect(natsbus.Options{URL: c.natsURL, CredsFile: c.natsCreds, Log: log})
		if err != nil {
			return fmt.Errorf("bus: %w", err)
		}
	}
	defer b.Close()

	app := api.New(api.Config{
		Directory: dir, Admin: dir, Sessions: issuer, Store: st, Bus: b, Log: log, PresenceInterval: c.presenceEvery,
		Limits: c.soft.limits,
	})
	if c.soft.sweep {
		go c.soft.sweeper(st, dir, log).Run(ctx)
	}
	srv := &http.Server{
		Handler:           app,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       2 * time.Minute,
		ErrorLog:          slog.NewLogLogger(handler, slog.LevelWarn),
	}
	l, err := net.Listen("tcp", c.listen)
	if err != nil {
		return err
	}
	log.Info("serving", "address", l.Addr().String())

	failed := make(chan error, 1)
	go func() { failed <- srv.Serve(l) }()
	select {
	case err := <-failed:
		return err
	case <-ctx.Done():
	}

	log.Info("shutting down")
	end, cancel := context.WithTimeout(context.Background(), c.shutdownGrace)
	defer cancel()
	// Sockets are not the http.Server's any more, so they are closed on their own.
	return errors.Join(app.Shutdown(end), srv.Shutdown(end))
}
