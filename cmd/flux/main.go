// Command flux is the message server.
package main

import (
	"cmp"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	stdlog "log"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/lesomnus/flux/msg/api"
	"github.com/lesomnus/flux/msg/bus"
	"github.com/lesomnus/flux/msg/bus/natsbus"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/files"
	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/preview"
	"github.com/lesomnus/flux/msg/push"
	"github.com/lesomnus/flux/msg/reindex"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/stats"
	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/msg/webhook"
)

func main() {
	command := ""
	if len(os.Args) > 1 {
		command = os.Args[1]
	}
	jobs := map[string]func(context.Context, []string, func(string) string, io.Writer) error{
		"sweep": sweep, "reindex": refill, "export": export, "purge": purge, "rollup": rollup, "import": importHistory,
	}
	job := jobs[command]
	if command != "serve" && job == nil {
		fmt.Fprintln(os.Stderr, "usage: flux serve|sweep|reindex|rollup|export|purge|import [flags]")
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var err error
	if job != nil {
		err = job(ctx, os.Args[2:], os.Getenv, os.Stdout)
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
	debugListen    string
	metricsListen  string
	directory      directoryConfig
	sessionSecrets string
	sessionTTL     time.Duration
	presenceEvery  time.Duration
	shutdownDelay  time.Duration
	shutdownGrace  time.Duration
	logLevel       slog.Level
	logFormat      string
	soft           softConfig
	bus            string
	natsURL        string
	natsCreds      string
	webhooksInside bool
	webhooksAllow  webhook.Allowed
	rollupEvery    time.Duration
	files          filesConfig
	previews       bool
	previewsURL    string
	push           pushConfig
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
	fs.StringVar(&c.debugListen, "debug-listen", env("FLUX_DEBUG_LISTEN", ""), "address to serve /metrics and /debug/pprof on, for nobody else to reach; none when empty ($FLUX_DEBUG_LISTEN)")
	fs.StringVar(&c.metricsListen, "metrics-listen", env("FLUX_METRICS_LISTEN", ""), "address to serve /metrics on and nothing else, for Prometheus; none when empty ($FLUX_METRICS_LISTEN)")
	errs = append(errs, c.directory.flags(fs, getenv))
	duration(&c.sessionTTL, "session-ttl", "FLUX_SESSION_TTL", session.DefaultTTL, "life of a session")
	duration(&c.presenceEvery, "presence-interval", "FLUX_PRESENCE_INTERVAL", 10*time.Second, "how often presence counts are sent")
	duration(&c.shutdownDelay, "shutdown-delay", "FLUX_SHUTDOWN_DELAY", 0, "how long to go on serving after SIGTERM with /healthz saying no, so that a balancer notices")
	duration(&c.shutdownGrace, "shutdown-grace", "FLUX_SHUTDOWN_GRACE", 10*time.Second, "how long open requests and sockets get at the end")
	duration(&c.rollupEvery, "rollup-interval", "FLUX_ROLLUP_INTERVAL", stats.DefaultInterval, "how often the analytics are filled in; 0 leaves it to flux rollup")
	fs.TextVar(&c.logLevel, "log-level", c.logLevel, "debug, info, warn or error ($FLUX_LOG_LEVEL)")
	fs.StringVar(&c.logFormat, "log-format", env("FLUX_LOG_FORMAT", "text"), "text or json ($FLUX_LOG_FORMAT)")
	errs = append(errs, c.soft.flags(fs, getenv), c.files.flags(fs, getenv), c.push.flags(fs, getenv))
	fs.StringVar(&c.bus, "bus", env("FLUX_BUS", "local"), "what joins the servers of a deployment: local for a single one, or nats ($FLUX_BUS)")
	fs.StringVar(&c.natsCreds, "nats-creds", env("FLUX_NATS_CREDS", ""), "NATS credentials file ($FLUX_NATS_CREDS)")
	if v := getenv("FLUX_WEBHOOKS_PRIVATE"); v != "" {
		var err error
		if c.webhooksInside, err = strconv.ParseBool(v); err != nil {
			errs = append(errs, fmt.Errorf("FLUX_WEBHOOKS_PRIVATE: %w", err))
		}
	}
	fs.BoolVar(&c.webhooksInside, "webhooks-private", c.webhooksInside,
		"let webhooks go to http and to private addresses, for development ($FLUX_WEBHOOKS_PRIVATE)")
	allow := fs.String("webhooks-allow", env("FLUX_WEBHOOKS_ALLOW", ""),
		"ranges of private addresses that webhooks may go to, 10.0.12.7/32,10.43.0.0/16 ($FLUX_WEBHOOKS_ALLOW)")
	c.previews = true
	if v := getenv("FLUX_PREVIEWS"); v != "" {
		var err error
		if c.previews, err = strconv.ParseBool(v); err != nil {
			errs = append(errs, fmt.Errorf("FLUX_PREVIEWS: %w", err))
		}
	}
	fs.BoolVar(&c.previews, "previews", c.previews, "look at the pages that messages link to, for boards that want it ($FLUX_PREVIEWS)")
	fs.StringVar(&c.previewsURL, "previews-url", env("FLUX_PREVIEWS_URL", ""), "URL at which browsers reach this server for the images of previews; that of files when empty ($FLUX_PREVIEWS_URL)")
	if err := fs.Parse(args); err != nil {
		return nil, err
	}

	var err error
	if c.webhooksAllow, err = webhook.ParseAllowed(*allow); err != nil {
		errs = append(errs, fmt.Errorf("FLUX_WEBHOOKS_ALLOW: %w", err))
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
	if c.logFormat != "text" && c.logFormat != "json" {
		errs = append(errs, fmt.Errorf("unknown log format %q", c.logFormat))
	}
	errs = append(errs, c.soft.check(), c.directory.check(getenv), c.files.check(), c.push.check())
	return c, errors.Join(errs...)
}

// newServer bounds how long a client may keep a connection busy. What takes longer, the
// exports and the files, moves the deadlines itself, and a socket has none.
func newServer(h http.Handler, log *stdlog.Logger) *http.Server {
	return &http.Server{
		Handler:           h,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		// Longer than any answer takes to make: deleting a room may take a minute.
		WriteTimeout: 2 * time.Minute,
		IdleTimeout:  2 * time.Minute,
		ErrorLog:     log,
	}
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
	for _, what := range c.careless() {
		log.Warn("NOT FOR PRODUCTION: " + what)
	}
	reg := metrics.New()
	processMetrics(reg)
	stopDebug, err := serveDebug(c.debugListen, reg, log)
	if err != nil {
		return fmt.Errorf("FLUX_DEBUG_LISTEN: %w", err)
	}
	defer stopDebug()
	stopMetrics, err := serveMetrics(c.metricsListen, reg, log)
	if err != nil {
		return fmt.Errorf("FLUX_METRICS_LISTEN: %w", err)
	}
	defer stopMetrics()
	st, err := store.Open(ctx, c.databaseURL)
	if err != nil {
		return fmt.Errorf("store: %w", err)
	}
	defer st.Close()
	dir, staff, err := c.directory.open(ctx, log, reg, st, secrets)
	if err != nil {
		return fmt.Errorf("directory: %w", err)
	}
	issuer, err := session.NewIssuer(dir, secrets, c.sessionTTL)
	if err != nil {
		return err
	}
	var b bus.Bus = bus.NewLocal()
	if c.bus == "nats" {
		nb, err := natsbus.Connect(natsbus.Options{URL: c.natsURL, CredsFile: c.natsCreds, Log: log})
		if err != nil {
			return fmt.Errorf("bus: %w", err)
		}
		reg.Gauge("flux_bus_connected", "1 while this server is connected to NATS.", func() float64 {
			if nb.Connected() {
				return 1
			}
			return 0
		})
		b = nb
	}
	defer b.Close()

	kept, err := c.files.open(ctx, secrets, log)
	if err != nil {
		return fmt.Errorf("files: %w", err)
	}
	if kept != nil {
		go files.NewCleaner(st, kept, 0, log, reg).Run(ctx)
	}

	hooks := webhook.New(webhook.Config{Store: st, Log: log, Private: c.webhooksInside, Allow: c.webhooksAllow, Metrics: reg, Withheld: directory.NoWebhooks(dir)})
	go hooks.Run(ctx)
	var previews *preview.Service
	if c.previews {
		previews = preview.New(preview.Config{Store: st, Directory: dir, Log: log, Metrics: reg, URL: cmp.Or(c.previewsURL, c.files.url)})
		go previews.Run(ctx)
	}
	notices := push.New(push.Config{
		Store: st, Directory: dir, Log: log, Metrics: reg,
		Contact: c.push.contact, Hosts: c.push.services(), Private: c.push.inside,
	})
	app := api.New(api.Config{
		Directory: dir, Admin: staff, Sessions: issuer, Store: st, Bus: b, Log: log, PresenceInterval: c.presenceEvery,
		Limits: c.soft.limits, Metrics: reg, Webhooks: hooks, Files: kept, Previews: previews, Push: notices,
	})
	go notices.Run(ctx) // it uses what the API lends it
	if c.soft.sweep {
		go c.soft.sweeper(st, dir, log, reg).Run(ctx)
	}
	go reindex.New(reindex.Config{Store: st, Directory: dir, Log: log, Metrics: reg}).Run(ctx)
	if c.rollupEvery > 0 {
		go stats.New(stats.Config{Store: st, Log: log, Interval: c.rollupEvery, Sockets: app.Sockets, Metrics: reg}).Run(ctx)
	}
	front := &drain{next: app}
	srv := newServer(front, slog.NewLogLogger(handler, slog.LevelWarn))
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

	log.Info("shutting down", "delay", c.shutdownDelay, "grace", c.shutdownGrace)
	last := func(ctx context.Context) error { return errors.Join(app.Flush(ctx), notices.Flush(ctx)) }
	// Sockets are not the http.Server's any more, so they are closed on their own.
	return front.end(c.shutdownDelay, c.shutdownGrace, last, app.Shutdown, srv.Shutdown)
}
