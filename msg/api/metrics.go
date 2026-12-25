package api

import (
	"context"
	"errors"
	"runtime"
	"strconv"
	"time"

	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/store"
)

// serverMetrics is what the protocol counts. docs/msg.md lists it.
type serverMetrics struct {
	requests  *metrics.Counter
	sends     *metrics.Counter
	latency   *metrics.Histogram
	pages     *metrics.Histogram
	refused   *metrics.Counter
	held      *metrics.Counter
	decided   *metrics.Counter
	reports   *metrics.Counter
	filtered  *metrics.Counter
	hooked    *metrics.Counter
	hookTime  *metrics.Histogram
	proofs    *metrics.Counter
	posted    *metrics.Counter
	polls     *metrics.Counter
	members   *metrics.Counter
	outsiders *metrics.Counter
	hub       hubMetrics

	searches   *metrics.Counter
	searchTime *metrics.Histogram
}

type hubMetrics struct {
	published *metrics.Counter
	failed    *metrics.Counter
	gaps      *metrics.Counter
	byes      *metrics.Counter
	evicted   *metrics.Counter
}

func newServerMetrics(r *metrics.Registry) *serverMetrics {
	return &serverMetrics{
		requests:   r.Counter("flux_http_requests_total", "Requests answered, by route and status. A socket counts when it closes.", "route", "code"),
		sends:      r.Counter("flux_sends_total", "Events sent, by what became of them: stored, held, duplicate or an error code.", "result"),
		latency:    r.Histogram("flux_send_seconds", "Time to store an event, of those stored.", metrics.Latencies),
		pages:      r.Histogram("flux_page_seconds", "Time to answer a GET of the events of a room.", metrics.Latencies),
		refused:    r.Counter("flux_rate_limited_total", "Refusals for a rate, by whose it was, and of writes to a restricted board.", "limit"),
		held:       r.Counter("flux_held_total", "Messages kept back for staff or hidden until they look, by cause.", "cause"),
		decided:    r.Counter("flux_held_decided_total", "Messages that waited, by what became of them.", "result"),
		reports:    r.Counter("flux_reports_total", "Reports made by participants."),
		members:    r.Counter("flux_member_changes_total", "Changes of who is in member-only rooms: created, direct, joined, left, blocked or unblocked.", "change"),
		outsiders:  r.Counter("flux_not_member_total", "Calls and frames refused since the room is for its members."),
		filtered:   r.Counter("flux_filter_hits_total", "Sends that the blocklist of a board changed the fate of, by action.", "action"),
		hooked:     r.Counter("flux_hook_checks_total", "Messages that the hook of a board was to look at, by what it said, or failed, busy or skipped.", "result"),
		hookTime:   r.Histogram("flux_hook_seconds", "Time that hooks took to answer, or not to.", metrics.Latencies),
		proofs:     r.Counter("flux_challenges_total", "Challenges for anonymous writers: asked, proven, wrong, or unavailable when a captcha could not be verified.", "result"),
		searches:   r.Counter("flux_searches_total", "Searches made: found, nothing, left when the client did not wait, or the code of the refusal.", "result"),
		searchTime: r.Histogram("flux_search_seconds", "Time to search, of those that were not refused outright.", metrics.Latencies),
		posted:     r.Counter("flux_system_messages_total", "Messages that backends of sites posted over the administration API."),
		polls:      r.Counter("flux_polls_total", "What was sent about polls: created, voted or closed.", "what"),
		hub: hubMetrics{
			published: r.Counter("flux_bus_publishes_total", "Payloads handed to the bus, by kind.", "kind"),
			failed:    r.Counter("flux_bus_publish_failures_total", "Payloads that other servers may not have heard."),
			gaps:      r.Counter("flux_bus_gaps_total", "Occasions on which this server may have missed payloads. Not how many payloads."),
			byes:      r.Counter("flux_socket_byes_total", "Sockets the server closed, by code.", "code"),
			evicted:   r.Counter("flux_subscriptions_ended_total", "Subscriptions ended since the participant is not in the room any more."),
		},
	}
}

// observe adds what is asked for at a scrape.
func (s *Server) observe(r *metrics.Registry) {
	hub := func(pick func(conns, subs, rooms int) int) func() float64 {
		return func() float64 { return float64(pick(s.hub.stats())) }
	}
	r.Gauge("flux_sockets", "Open sockets.", hub(func(n, _, _ int) int { return n }))
	r.Gauge("flux_subscriptions", "Subscriptions of the sockets to rooms.", hub(func(_, n, _ int) int { return n }))
	r.Gauge("flux_subscribed_rooms", "Rooms with a subscribed socket.", hub(func(_, _, n int) int { return n }))
	r.Gauge("flux_hooks_down", "Hooks of boards that this server does not ask for now, since they fail.", func() float64 { return float64(s.hooks.countDown()) })
	r.Info("flux_build_info", "The process.", "version", buildVersion(), "go", runtime.Version(), "node", s.hub.node)

	db := s.Store.PoolStat
	r.Gauge("flux_db_connections_max", "Connections the pool may open.", func() float64 { return float64(db().MaxConns()) })
	r.Gauge("flux_db_connections", "Connections open.", func() float64 { return float64(db().TotalConns()) })
	r.Gauge("flux_db_connections_in_use", "Connections in use.", func() float64 { return float64(db().AcquiredConns()) })
	r.CounterFunc("flux_db_acquires_total", "Connections taken from the pool.", func() float64 { return float64(db().AcquireCount()) })
	r.CounterFunc("flux_db_acquire_waits_total", "Those that found none idle.", func() float64 { return float64(db().EmptyAcquireCount()) })
	r.CounterFunc("flux_db_acquire_seconds_total", "Time spent taking them.", func() float64 { return db().AcquireDuration().Seconds() })
}

func (m *serverMetrics) request(route string, status int) {
	if route == "" {
		route = "none"
	}
	if status == 0 {
		status = 200
	}
	m.requests.Inc(route, strconv.Itoa(status))
}

// timedSend is [Server.send], counted.
func (s *Server) timedSend(ctx context.Context, q *request, ev *clientEvent) (*store.Event, bool, error) {
	start := time.Now()
	e, dup, err := s.send(ctx, q, ev)
	switch {
	case err != nil:
		s.metrics.sends.Inc(codeOf(err))
	case dup:
		s.metrics.sends.Inc("duplicate")
	case e.Held:
		s.metrics.sends.Inc("held")
	default:
		s.metrics.sends.Inc("stored")
		s.metrics.latency.Observe(time.Since(start))
	}
	return e, dup, err
}

// codeOf is the code that [Server.explain] finds for an error of a send.
func codeOf(err error) string {
	var (
		known   *apiError
		refusal *store.Refusal
	)
	switch {
	case errors.As(err, &known):
		return known.Code
	case errors.As(err, &refusal):
		return refusal.Code
	}
	return "unavailable"
}
