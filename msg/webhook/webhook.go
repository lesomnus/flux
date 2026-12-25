// Package webhook tells the servers of tenants what happened. What is to be told
// waits in a table, which the processes of a deployment empty together.
package webhook

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/store"
)

// Kinds of what is told.
const (
	MessageCreated = "message.created"
	MessageHeld    = "message.held"
	ReportOpened   = "report.opened"
	MentionCreated = "mention.created"
	BanCreated     = "ban.created"
	RoomClosed     = "room.closed"
	RoomDeleted    = "room.deleted"
	// Notify and NotifyDigest are for one participant each. msg/push makes them.
	Notify       = "notify"
	NotifyDigest = "notify.digest"
	// Test is sent when staff ask for it, and cannot be chosen.
	Test = "webhook.test"
)

// Kinds are those a webhook can be for.
var Kinds = []string{MessageCreated, MessageHeld, ReportOpened, MentionCreated, BanCreated, RoomClosed, RoomDeleted, Notify, NotifyDigest}

const (
	timeout = 5 * time.Second
	// maxAnswer is how much of an answer is read, so that the connection can be used
	// again. Nobody looks at it.
	maxAnswer = 4 << 10
	// maxBusy is how many webhooks a process delivers to at once, and batch how many
	// deliveries go to one of them at once.
	maxBusy = 64
	batch   = 10
	// turns is how many batches a webhook gets before others that wait.
	turns = 10
	poll  = time.Second
)

// DefaultRetries is how long to wait after each failure. One more fails for good.
var DefaultRetries = []time.Duration{10 * time.Second, time.Minute, 10 * time.Minute, time.Hour}

type Config struct {
	Store *store.Store
	Log   *slog.Logger
	// Private lets endpoints be on http, and at addresses that are not on the
	// internet. It is for development.
	Private bool
	// Allow has endpoints be at some addresses that are not on the internet, too.
	Allow Allowed
	// Retries is [DefaultRetries] when nil.
	Retries []time.Duration
	// Metrics is where deliveries are counted. Nil counts nothing.
	Metrics *metrics.Registry
	// Withheld is whether nothing is to be delivered of a tenant any more, though it has
	// webhooks. Nil withholds nothing. It is asked only of tenants that have some.
	Withheld func(ctx context.Context, tenant string) bool
}

type Sender struct {
	store   *store.Store
	log     *slog.Logger
	client  *http.Client
	asking  *http.Client // see Ask
	private bool
	allow   Allowed
	retries []time.Duration
	nudge   chan struct{}
	sent    *metrics.Counter
	off     *metrics.Counter
	// withheld is never nil.
	withheld func(ctx context.Context, tenant string) bool

	mu   sync.Mutex
	busy map[int64]struct{}
}

func New(c Config) *Sender {
	if c.Log == nil {
		c.Log = slog.Default()
	}
	if c.Retries == nil {
		c.Retries = DefaultRetries
	}
	if c.Withheld == nil {
		c.Withheld = func(context.Context, string) bool { return false }
	}
	c.Metrics.Gauge("flux_webhook_backlog", "Deliveries of the whole deployment that wait, or are on their way.", func() float64 {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		n, err := c.Store.Backlog(ctx)
		if err != nil {
			return math.NaN()
		}
		return float64(n)
	})
	return &Sender{
		sent:  c.Metrics.Counter("flux_webhook_deliveries_total", "Attempts to deliver, by outcome: delivered, retry or failed.", "outcome"),
		off:   c.Metrics.Counter("flux_webhooks_disabled_total", "Webhooks turned off since they kept failing."),
		store: c.Store, log: c.Log, private: c.Private, allow: c.Allow, retries: c.Retries, withheld: c.Withheld,
		nudge: make(chan struct{}, 1), busy: map[int64]struct{}{},
		client: NewClient(c.Private, c.Allow, timeout, batch),
		asking: NewClient(c.Private, c.Allow, timeout, maxAsked),
	}
}

// NewClient makes a client for endpoints that somebody else chose. It connects only to
// addresses of the internet and those allowed, unless private, and follows no redirect.
func NewClient(private bool, allow Allowed, timeout time.Duration, idlePerHost int) *http.Client {
	d := &net.Dialer{Timeout: timeout}
	if !private {
		d.Control = allow.guard
	}
	return &http.Client{
		Timeout: timeout,
		// No proxy: the guard would see its address and not the endpoint's.
		Transport: &http.Transport{
			DialContext: d.DialContext, TLSHandshakeTimeout: timeout, ForceAttemptHTTP2: true,
			MaxIdleConns: 256, MaxIdleConnsPerHost: idlePerHost, IdleConnTimeout: 30 * time.Second,
			MaxResponseHeaderBytes: 16 << 10,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// Notify has something delivered to the webhooks that want to hear of it. What
// cannot be written down is logged and lost: it must not undo what happened.
func (s *Sender) Notify(ctx context.Context, tenant, board, room, kind string, data any) {
	hooks, err := s.store.WebhooksFor(ctx, tenant, board, kind)
	if len(hooks) > 0 && s.withheld(ctx, tenant) {
		return
	}
	if len(hooks) > 0 {
		var raw []byte
		if raw, err = json.Marshal(data); err == nil {
			err = s.store.Enqueue(ctx, tenant, hooks, store.Notice{Kind: kind, Board: board, Room: room, Data: raw})
		}
	}
	if err != nil {
		s.log.Warn("webhooks not told", "tenant", tenant, "kind", kind, "error", err)
		return
	}
	if len(hooks) > 0 {
		s.wake()
	}
}

func (s *Sender) wake() {
	select {
	case s.nudge <- struct{}{}:
	default:
	}
}

// Run delivers until ctx ends. What is on its way then is sent again by another
// process, or the next one.
func (s *Sender) Run(ctx context.Context) {
	t := time.NewTicker(poll)
	defer t.Stop()
	var wg sync.WaitGroup
	defer wg.Wait()
	for down := false; ; {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-s.nudge:
		}
		s.mu.Lock()
		busy := make([]int64, 0, len(s.busy))
		for id := range s.busy {
			busy = append(busy, id)
		}
		s.mu.Unlock()
		if len(busy) >= maxBusy {
			continue
		}
		due, err := s.store.Due(ctx, busy, maxBusy-len(busy))
		if err != nil {
			if !down && ctx.Err() == nil {
				s.log.Warn("webhooks not looked at", "error", err)
			}
			down = true
			continue
		}
		down = false
		for _, h := range due {
			s.mu.Lock()
			s.busy[h.ID] = struct{}{}
			s.mu.Unlock()
			wg.Go(func() {
				ok := s.empty(ctx, h)
				s.mu.Lock()
				delete(s.busy, h.ID)
				s.mu.Unlock()
				if ok {
					s.wake()
				}
			})
		}
	}
}

// empty delivers what waits for one webhook, for some turns. It is false when the
// database is in the way.
func (s *Sender) empty(ctx context.Context, h store.DueWebhook) bool {
	for range turns {
		ds, err := s.store.Claim(ctx, h.ID, batch)
		if err != nil || len(ds) == 0 {
			if err != nil && ctx.Err() == nil {
				s.log.Warn("deliveries not claimed", "webhook", h.ID, "error", err)
			}
			return err == nil
		}
		var wg sync.WaitGroup
		for _, d := range ds {
			wg.Go(func() { s.deliver(ctx, h, d) })
		}
		wg.Wait()
	}
	return true
}

func (s *Sender) deliver(ctx context.Context, h store.DueWebhook, d store.Delivery) {
	o := s.post(ctx, h.Tenant, &h.Webhook, &d)
	if ctx.Err() != nil {
		return // whoever claims it next tries again
	}
	outcome := "delivered"
	if !o.OK {
		outcome = "failed"
		if d.Attempts <= len(s.retries) {
			outcome, o.Retry = "retry", s.retries[d.Attempts-1]
		}
	}
	s.sent.Inc(outcome)
	disabled, err := s.store.Finish(ctx, h.Tenant, h.ID, d.ID, o)
	if err != nil && ctx.Err() == nil {
		s.log.Warn("the outcome of a delivery is not written", "webhook", h.ID, "error", err)
	}
	if disabled {
		s.off.Inc()
		s.log.Info("webhook turned off, as it keeps failing", "tenant", h.Tenant, "webhook", h.ID)
	}
}

// SendTest sends a delivery of the kind [Test] at once, whether the webhook is on or
// not, and lists it with the others. It is not tried again.
func (s *Sender) SendTest(ctx context.Context, tenant string, h store.Webhook) (store.Delivery, error) {
	id, err := uuid.NewV7()
	if err != nil {
		return store.Delivery{}, err
	}
	d := store.Delivery{
		ID: id.String(), Kind: Test, Board: h.Board, CreatedAt: time.Now().UTC().Truncate(time.Microsecond),
		State: "delivered", Attempts: 1, Data: json.RawMessage(`{}`),
	}
	o := s.post(ctx, tenant, &h, &d)
	now := time.Now().UTC().Truncate(time.Microsecond)
	d.FinishedAt = &now
	if o.Status != 0 {
		d.Status = &o.Status
	}
	if !o.OK {
		d.State, d.Error = "failed", &o.Error
	}
	return d, s.store.LogDelivery(ctx, h.ID, d)
}

type payload struct {
	ID     string          `json:"id"`
	Kind   string          `json:"kind"`
	At     time.Time       `json:"at"`
	Tenant string          `json:"tenant"`
	Board  *string         `json:"board"`
	Room   *string         `json:"room"`
	Data   json.RawMessage `json:"data"`
}

func (s *Sender) post(ctx context.Context, tenant string, h *store.Webhook, d *store.Delivery) store.Outcome {
	body, err := json.Marshal(payload{ID: d.ID, Kind: d.Kind, At: d.CreatedAt, Tenant: tenant, Board: d.Board, Room: d.Room, Data: d.Data})
	if err != nil {
		return store.Outcome{Error: err.Error()}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, h.URL, bytes.NewReader(body))
	if err != nil {
		return store.Outcome{Error: "the url is not good"}
	}
	sign(req, h.Secret, d.ID, d.Kind, body)
	res, err := s.client.Do(req)
	if err != nil {
		return store.Outcome{Error: explain(err)}
	}
	defer res.Body.Close()
	_, _ = io.CopyN(io.Discard, res.Body, maxAnswer)
	o := store.Outcome{OK: res.StatusCode/100 == 2, Status: res.StatusCode}
	if !o.OK {
		o.Error = "answered " + strconv.Itoa(res.StatusCode)
	}
	return o
}

// sign sets the headers by which an endpoint knows what it gets, and from whom.
func sign(req *http.Request, secret, id, kind string, body []byte) {
	at := strconv.FormatInt(time.Now().Unix(), 10)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "flux-webhook/1")
	req.Header.Set("Flux-Delivery", id)
	req.Header.Set("Flux-Kind", kind)
	req.Header.Set("Flux-Timestamp", at)
	req.Header.Set("Flux-Signature", "v1="+Sign(secret, at, body))
}

// explain says to staff why there was no answer, in few words.
func explain(err error) string {
	if e := (*url.Error)(nil); errors.As(err, &e) {
		err = e.Err
	}
	timed, dns := net.Error(nil), (*net.DNSError)(nil)
	switch {
	case errors.Is(err, errInside):
		return errInside.Error()
	case errors.Is(err, context.DeadlineExceeded) || errors.As(err, &timed) && timed.Timeout():
		return "no answer within 5 s"
	case errors.As(err, &dns): // its words name our resolver
		return "the name of the host is not found"
	}
	msg := err.Error()
	return strings.ToValidUTF8(msg[:min(len(msg), 300)], "")
}

// Sign is the signature of a delivery, in hex.
func Sign(secret, timestamp string, body []byte) string {
	h := hmac.New(sha256.New, []byte(secret))
	h.Write([]byte(timestamp + "."))
	h.Write(body)
	return hex.EncodeToString(h.Sum(nil))
}

// NewSecret makes a secret for a webhook that came without.
func NewSecret() string { return "whsec_" + rand.Text() }
