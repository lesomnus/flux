// Package push tells participants of what they miss while they are not looking: their
// browsers by Web Push, and the servers of their site by webhooks.
//
// A message is noted for whom it concerns, waits for a while so that several become
// one, and is read from the log again when the time has come. What is to be pushed then
// waits in a table, which the processes of a deployment empty together.
package push

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/markup"
	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/msg/webhook"
)

const (
	// defaultPoll is how often what waits is looked for.
	defaultPoll = time.Second
	// maxRooms is how many rooms with new messages wait to be looked at, and maxSpan how
	// many of their events one statement does.
	maxRooms = 10_000
	maxSpan  = 500
	// workers is how many rooms or notices a process works on at once.
	workers = 4
	// dueBatch is how many notices are looked for at once.
	dueBatch = 100
	// putOff is when a notice is tried again that could not be decided on.
	putOff = time.Minute

	timeout = 10 * time.Second
	// maxSending is how many push messages a process sends at once.
	maxSending = 32
	// life is how long a push service keeps a message for a browser that is away.
	life        = 24 * time.Hour
	maxAnswer   = 4 << 10
	maxEndpoint = 1000
	// maxWait is as long as a push service is waited for that says when to come back.
	maxWait = time.Hour

	snippetSize = 200
	// digestEvery is of the turns of polling.
	digestEvery = 60
	digestBatch = 100
)

// DefaultRetries is how long to wait after each failure. One more fails for good.
var DefaultRetries = []time.Duration{30 * time.Second, 5 * time.Minute, time.Hour}

// DefaultHosts are the push services of the browsers there are.
var DefaultHosts = []string{
	"fcm.googleapis.com", "jmt17.google.com", // Chrome and what is made of it
	"*.push.services.mozilla.com", "*.notify.windows.com", "*.push.apple.com",
}

type Config struct {
	Store     *store.Store
	Directory directory.Directory
	Log       *slog.Logger
	// Contact is a mailto: or https: URL at which push services find the operator.
	// Without it nothing is pushed.
	Contact string
	// Hosts are those of the push services that messages go to, where `*.` in front is
	// any name below and `*` alone any host. Nil is [DefaultHosts].
	Hosts []string
	// Private lets endpoints be on http, and at addresses that are not on the internet.
	// It is for development.
	Private bool
	// Retries is [DefaultRetries] when nil.
	Retries []time.Duration
	// Poll is how often a process looks for what is due. Zero is a second.
	Poll    time.Duration
	Metrics *metrics.Registry
}

// Ways are what the server of the protocol lends.
type Ways struct {
	// Present tells which of them have a socket subscribed to the room.
	Present func(ctx context.Context, who []store.DueNotice) []bool
	// Link gives the files of an event their URLs.
	Link func(k store.RoomKey, e *store.Event)
}

type Service struct {
	Config
	// withheld is whether a tenant has no webhooks, whatever is in the database.
	withheld func(ctx context.Context, tenant string) bool
	client   *http.Client
	ways     Ways

	mu    sync.Mutex
	rooms map[store.RoomKey]span
	wake  chan struct{}

	notices, pushes, removed *metrics.Counter
	dropped                  *metrics.Counter
	digests                  *metrics.Counter
}

// span is of the seqs of new messages in a room.
type span struct{ from, to int64 }

func (a span) and(b span) span {
	if a.to == 0 {
		return b
	}
	return span{min(a.from, b.from), max(a.to, b.to)}
}

func New(c Config) *Service {
	if c.Log == nil {
		c.Log = slog.Default()
	}
	if c.Retries == nil {
		c.Retries = DefaultRetries
	}
	if c.Poll <= 0 {
		c.Poll = defaultPoll
	}
	if c.Hosts == nil {
		c.Hosts = DefaultHosts
	}
	s := &Service{
		Config: c, withheld: directory.NoWebhooks(c.Directory), client: webhook.NewClient(c.Private, nil, timeout, 8),
		rooms: map[store.RoomKey]span{}, wake: make(chan struct{}, 1),
		notices: c.Metrics.Counter("flux_notices_total", "Notifications that were due, by what became of them: sent, nothing, present, capped, banned or off.", "result"),
		pushes:  c.Metrics.Counter("flux_pushes_total", "Attempts to push to a browser, by outcome: delivered, retry, refused, gone or stale.", "outcome"),
		removed: c.Metrics.Counter("flux_push_subscriptions_gone_total", "Browsers removed since their push service said that they are gone."),
		dropped: c.Metrics.Counter("flux_notice_rooms_dropped_total", "Rooms whose new messages nobody was told of, since too many waited or the database was in the way."),
		digests: c.Metrics.Counter("flux_digests_total", "Digests handed to webhooks."),
	}
	s.Use(Ways{})
	if c.Contact != "" {
		c.Metrics.Gauge("flux_push_backlog", "Push messages of the whole deployment that wait, or are on their way.", func() float64 {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			n, err := c.Store.PushBacklog(ctx)
			if err != nil {
				return math.NaN()
			}
			return float64(n)
		})
	}
	return s
}

// CheckContact says what is wrong with a contact.
func CheckContact(contact string) error {
	u, err := url.Parse(contact)
	if err != nil || !(u.Scheme == "mailto" && strings.Contains(u.Opaque, "@") || u.Scheme == "https" && u.Host != "") {
		return errors.New("a contact is a mailto: or https: URL")
	}
	return nil
}

// Use sets what the server lends, before anything runs.
func (s *Service) Use(w Ways) {
	if w.Present == nil {
		w.Present = func(_ context.Context, who []store.DueNotice) []bool { return make([]bool, len(who)) }
	}
	if w.Link == nil {
		w.Link = func(store.RoomKey, *store.Event) {}
	}
	s.ways = w
}

// Key is the applicationServerKey of a tenant, or empty when nothing is pushed.
func (s *Service) Key(ctx context.Context, tenant string) (string, error) {
	if s.Contact == "" {
		return "", nil
	}
	private, err := s.Store.VAPIDKey(ctx, tenant, newVAPIDKey)
	if err != nil {
		return "", err
	}
	return vapidPublic(private)
}

// Subscription is what a browser gives of its PushSubscription.
type Subscription struct {
	Endpoint string `json:"endpoint"`
	Keys     struct {
		P256dh string `json:"p256dh"`
		Auth   string `json:"auth"`
	} `json:"keys"`
}

// Browser checks a subscription. What is wrong with it is for its sender to read.
func (s *Service) Browser(v *Subscription) (store.Browser, error) {
	b := store.Browser{Endpoint: v.Endpoint}
	u, err := url.Parse(v.Endpoint)
	switch {
	case err != nil || u.Hostname() == "" || len(v.Endpoint) > maxEndpoint || strings.ContainsRune(v.Endpoint, 0):
		return b, errors.New("endpoint is not a URL of 1000 bytes at most")
	case u.Scheme != "https" && !(s.Private && u.Scheme == "http") || u.User != nil:
		return b, errors.New("endpoint must begin with https://, and have no user")
	case u.Port() != "" && u.Port() != "443" && !s.Private:
		return b, errors.New("endpoint is not at a push service")
	case !s.knows(u.Hostname()):
		return b, errors.New("endpoint is not at a push service that this server knows")
	}
	if b.P256dh, err = decodeKey(v.Keys.P256dh, 65); err == nil {
		_, err = ecdh.P256().NewPublicKey(b.P256dh)
	}
	if err != nil {
		return b, errors.New("keys.p256dh is not a key")
	}
	if b.Auth, err = decodeKey(v.Keys.Auth, authSize); err != nil {
		return b, errors.New("keys.auth is not a secret of 16 bytes")
	}
	return b, nil
}

func (s *Service) knows(host string) bool {
	host = strings.ToLower(host)
	for _, h := range s.Hosts {
		if h == "*" || h == host || strings.HasPrefix(h, "*.") && strings.HasSuffix(host, h[1:]) {
			return true
		}
	}
	return false
}

// Stored hears of every event of the log. It asks nobody and never waits.
func (s *Service) Stored(k store.RoomKey, e *store.Event) {
	if e.Type != store.TypeMessage || e.Held || e.Redacted {
		return
	}
	s.look(k, span{e.Seq, e.Seq})
}

func (s *Service) look(k store.RoomKey, v span) {
	s.mu.Lock()
	defer s.mu.Unlock()
	old, there := s.rooms[k]
	if !there && len(s.rooms) >= maxRooms {
		s.dropped.Inc()
		return
	}
	s.rooms[k] = old.and(v)
}

// Run works until ctx ends. [Service.Flush] comes after that.
func (s *Service) Run(ctx context.Context) {
	var wg sync.WaitGroup
	defer wg.Wait()
	wg.Go(func() { every(ctx, s.Poll, nil, func() { s.note(ctx) }) })
	wg.Go(func() { every(ctx, s.Poll, nil, func() { s.tell(ctx) }) })
	wg.Go(func() { every(ctx, digestEvery*s.Poll, nil, func() { s.digest(ctx, time.Now()) }) })
	if s.Contact != "" {
		wg.Go(func() { s.send(ctx) })
	}
}

func every(ctx context.Context, d time.Duration, wake <-chan struct{}, f func()) {
	t := time.NewTicker(d)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-wake:
		}
		f()
	}
}

// Flush notes what was stored since [Service.Run] last did, for another process to go
// on with.
func (s *Service) Flush(ctx context.Context) error {
	s.note(ctx)
	return ctx.Err()
}

// each calls f for each of n, a few at once.
func each(n int, f func(i int)) {
	var wg sync.WaitGroup
	slots := make(chan struct{}, workers)
	for i := range n {
		slots <- struct{}{}
		wg.Go(func() {
			defer func() { <-slots }()
			f(i)
		})
	}
	wg.Wait()
}

// board is nil for one that is gone or tells nobody of anything.
func (s *Service) board(ctx context.Context, tenant, id string) (*directory.Board, error) {
	b, err := s.Directory.Board(ctx, id)
	if errors.Is(err, directory.ErrNotFound) {
		return nil, nil
	}
	if err != nil || !b.Features.Notifications || b.Tenant != tenant {
		return nil, err
	}
	return b, nil
}

// note finds whom the messages concern that were stored since the last time. A room is
// looked at once for all of them, however busy it is.
func (s *Service) note(ctx context.Context) {
	s.mu.Lock()
	rooms := s.rooms
	s.rooms = map[store.RoomKey]span{}
	s.mu.Unlock()
	keys := make([]store.RoomKey, 0, len(rooms))
	for k := range rooms {
		keys = append(keys, k)
	}
	var failed sync.Once
	each(len(keys), func(i int) {
		k, v := keys[i], rooms[keys[i]]
		if err := s.noteRoom(ctx, k, v); err != nil {
			// Once more, with what came since.
			s.look(k, v)
			failed.Do(func() {
				if ctx.Err() == nil {
					s.Log.Warn("new messages not looked at for notifications", "error", err)
				}
			})
		}
	})
}

func (s *Service) noteRoom(ctx context.Context, k store.RoomKey, v span) error {
	b, err := s.board(ctx, k.Tenant, k.Board)
	if b == nil || err != nil {
		return err
	}
	hooks, err := s.hooks(ctx, k.Tenant, k.Board, webhook.Notify)
	if err != nil {
		return err
	}
	digests, err := s.hooks(ctx, k.Tenant, k.Board, webhook.NotifyDigest)
	if err != nil {
		return err
	}
	for from := v.from; from <= v.to; from += maxSpan {
		if err := s.Store.NoteMessages(ctx, k, from, min(v.to, from+maxSpan-1), &b.Notifications, len(hooks) > 0, len(digests) > 0); err != nil {
			return err
		}
	}
	return nil
}

// tell does what is due.
func (s *Service) tell(ctx context.Context) {
	for ctx.Err() == nil {
		due, err := s.Store.DueNotices(ctx, dueBatch)
		if err != nil {
			if ctx.Err() == nil {
				s.Log.Warn("notifications not looked at", "error", err)
			}
			return
		}
		if len(due) == 0 {
			return
		}
		present := s.ways.Present(ctx, due)
		var mu sync.Mutex
		failed := false
		each(len(due), func(i int) {
			result, err := s.notice(ctx, due[i], present[i])
			if err != nil {
				if ctx.Err() == nil {
					s.Log.Warn("a notification was not made", "error", err)
					// Or it would be the first again, for as long as something is wrong with it.
					_ = s.Store.PutOffNotice(ctx, due[i], putOff)
				}
				mu.Lock()
				failed = true
				mu.Unlock()
				return
			}
			if result != store.NoticeTaken {
				s.notices.Inc(result)
			}
		})
		s.nudge()
		if failed || len(due) < dueBatch {
			return
		}
	}
}

func (s *Service) notice(ctx context.Context, d store.DueNotice, present bool) (string, error) {
	k := d.Key
	if present {
		return "present", s.Store.DropNotice(ctx, d)
	}
	b, err := s.board(ctx, k.Tenant, k.Board)
	if err != nil {
		return "", err
	}
	if b == nil {
		return "off", s.Store.DropNotice(ctx, d)
	}
	st, err := s.Store.Standing(ctx, k.Tenant, d.Participant)
	if err != nil {
		return "", err
	}
	if v := st.Sanction(k.Board, k.Room); v != nil && v.Kind == store.Ban {
		return "banned", s.Store.DropNotice(ctx, d)
	}
	hooks, err := s.hooks(ctx, k.Tenant, k.Board, webhook.Notify)
	if err != nil {
		return "", err
	}
	return s.Store.SendNotice(ctx, d, &b.Notifications, b.Access, hooks, webhook.Notify, func(n *store.Missed) (push, hook []byte, err error) {
		n.Text = textOf(b, n.Event)
		if push, err = json.Marshal(payloadOf(n, b.Notifications.Snippet)); err != nil {
			return nil, nil, err
		}
		s.ways.Link(k, n.Event)
		hook, err = json.Marshal(n)
		return push, hook, err
	})
}

// payload is what a browser gets.
type payload struct {
	V      int    `json:"v"`
	Board  string `json:"board"`
	Room   string `json:"room"`
	Event  string `json:"event"`
	Seq    int64  `json:"seq"`
	Reason string `json:"reason"`
	Count  int    `json:"count"`
	From   string `json:"from,omitempty"`
	Text   string `json:"text,omitempty"`
}

func payloadOf(n *store.Missed, snippet bool) payload {
	p := payload{
		V: 1, Board: n.Key.Board, Room: n.Key.Room, Event: n.Event.ID, Seq: n.Event.Seq, Reason: n.Reason, Count: n.Count,
	}
	if snippet {
		p.From, p.Text = n.Event.Sender.Name, n.Text
	}
	return p
}

// textOf is how a message begins, in plain words and with what is a spoiler left out.
func textOf(b *directory.Board, e *store.Event) string {
	if e.Body == nil {
		return ""
	}
	text := *e.Body
	if b.Content.Format == directory.FormatMarkdown {
		text = markup.Text(text)
	}
	return cut(text, snippetSize)
}

// cut is the first characters of a text.
func cut(s string, n int) string {
	i := 0
	for at := range s {
		if i == n {
			return s[:at] + "…"
		}
		i++
	}
	return s
}

func (s *Service) nudge() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// send empties the table of push messages.
func (s *Service) send(ctx context.Context) {
	var wg sync.WaitGroup
	defer wg.Wait()
	slots := make(chan struct{}, maxSending)
	down := false
	every(ctx, s.Poll, s.wake, func() {
		for ctx.Err() == nil {
			free := maxSending - len(slots)
			if free == 0 {
				return // whoever ends says so
			}
			ps, err := s.Store.ClaimPushes(ctx, free)
			if err != nil {
				if !down && ctx.Err() == nil {
					s.Log.Warn("push messages not looked at", "error", err)
				}
				down = true
				return
			}
			down = false
			if len(ps) == 0 {
				return
			}
			for _, p := range ps {
				slots <- struct{}{}
				wg.Go(func() {
					s.push(ctx, &p)
					<-slots
					s.nudge()
				})
			}
		}
	})
}

func (s *Service) push(ctx context.Context, p *store.Push) {
	outcome, retry, name := store.PushDone, time.Duration(0), "stale"
	if !p.Gone && time.Since(p.Created) < life {
		outcome, retry = s.post(ctx, p)
		if ctx.Err() != nil {
			return // whoever claims it next tries again
		}
		if outcome == store.PushRetry && p.Attempts > len(s.Retries) {
			outcome = store.PushRefused
		} else if outcome == store.PushRetry {
			retry = max(retry, s.Retries[p.Attempts-1])
		}
		name = map[store.PushOutcome]string{
			store.PushDone: "delivered", store.PushRefused: "refused", store.PushGone: "gone", store.PushRetry: "retry",
		}[outcome]
	}
	s.pushes.Inc(name)
	if outcome == store.PushGone {
		s.removed.Inc()
	}
	if err := s.Store.FinishPush(ctx, p, outcome, retry); err != nil && ctx.Err() == nil {
		s.Log.Warn("the outcome of a push message is not written", "error", err)
	}
}

// post makes one attempt.
func (s *Service) post(ctx context.Context, p *store.Push) (store.PushOutcome, time.Duration) {
	host := ""
	if u, err := url.Parse(p.Endpoint); err == nil {
		host = u.Hostname()
	}
	refused := func(why any) (store.PushOutcome, time.Duration) {
		// The host alone: the rest is what lets somebody send there.
		s.Log.Warn("a push message was refused", "tenant", p.Tenant, "service", host, "error", why)
		return store.PushRefused, 0
	}
	if !s.knows(host) { // it did once
		return store.PushGone, 0
	}
	body, err := encrypt(p.Payload, p.P256dh, p.Auth)
	if err != nil {
		return refused(err)
	}
	auth, err := vapid(p.Endpoint, s.Contact, p.Key, time.Now())
	if err != nil {
		return refused(err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.Endpoint, bytes.NewReader(body))
	if err != nil {
		return refused("the endpoint is not a URL")
	}
	topic := sha256.Sum256(fmt.Appendf(nil, "%s\x00%d", p.Board, p.Room))
	req.Header.Set("Authorization", auth)
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("Content-Encoding", "aes128gcm")
	req.Header.Set("User-Agent", "flux-push/1")
	req.Header.Set("TTL", strconv.Itoa(int(life/time.Second)))
	req.Header.Set("Urgency", "normal")
	// A browser that was away gets the last one of a room alone.
	req.Header.Set("Topic", b64.EncodeToString(topic[:24]))
	res, err := s.client.Do(req)
	if err != nil {
		return store.PushRetry, 0
	}
	defer res.Body.Close()
	why, _ := io.ReadAll(io.LimitReader(res.Body, maxAnswer))
	switch code := res.StatusCode; {
	case code/100 == 2:
		return store.PushDone, 0
	case code == http.StatusNotFound || code == http.StatusGone:
		return store.PushGone, 0
	case code == http.StatusTooManyRequests || code == http.StatusRequestTimeout || code >= 500:
		wait, _ := strconv.Atoi(res.Header.Get("Retry-After"))
		return store.PushRetry, min(time.Duration(max(wait, 0))*time.Second, maxWait)
	default:
		return refused(fmt.Sprintf("answered %d: %.200q", code, why))
	}
}

// digest makes those that are due at a time, unless another process does.
func (s *Service) digest(ctx context.Context, now time.Time) {
	boards, err := s.Store.DigestBoards(ctx)
	if err != nil || len(boards) == 0 {
		if err != nil && ctx.Err() == nil {
			s.Log.Warn("digests not looked at", "error", err)
		}
		return
	}
	unlock, err := s.Store.LockDigests(ctx)
	if err != nil || unlock == nil {
		return
	}
	defer unlock()
	for _, at := range boards {
		if err := s.digestBoard(ctx, at, now); err != nil && ctx.Err() == nil {
			s.Log.Warn("digests of a board not made", "tenant", at.Tenant, "board", at.Board, "error", err)
		}
	}
}

// hooks are the webhooks of a kind, none for a tenant whose plan has none.
func (s *Service) hooks(ctx context.Context, tenant, board, kind string) ([]int64, error) {
	hooks, err := s.Store.WebhooksFor(ctx, tenant, board, kind)
	if len(hooks) > 0 && s.withheld(ctx, tenant) {
		return nil, nil
	}
	return hooks, err
}

// lastDigest is when digests were last due.
func lastDigest(now time.Time, hour int) time.Time {
	now = now.UTC()
	at := time.Date(now.Year(), now.Month(), now.Day(), hour, 0, 0, 0, time.UTC)
	if at.After(now) {
		at = at.AddDate(0, 0, -1)
	}
	return at
}

func (s *Service) digestBoard(ctx context.Context, at store.BoardOf, now time.Time) error {
	b, err := s.board(ctx, at.Tenant, at.Board)
	if err != nil {
		return err
	}
	if b == nil {
		return s.Store.DropDigests(ctx, at, now)
	}
	hooks, err := s.hooks(ctx, at.Tenant, at.Board, webhook.NotifyDigest)
	if err != nil {
		return err
	}
	due := lastDigest(now, b.Notifications.DigestHour)
	if len(hooks) == 0 {
		return s.Store.DropDigests(ctx, at, due)
	}
	for ctx.Err() == nil {
		who, err := s.Store.DigestFor(ctx, at, due, digestBatch)
		if err != nil || len(who) == 0 {
			return err
		}
		for _, id := range who {
			compose := func(d *store.Digest) ([]byte, error) {
				for i, v := range d.Items {
					s.ways.Link(store.RoomKey{Tenant: at.Tenant, Board: at.Board, Room: v.Room}, v.Event)
					d.Items[i].Text = textOf(b, v.Event)
				}
				return json.Marshal(d)
			}
			st, err := s.Store.Standing(ctx, at.Tenant, id)
			if err != nil {
				return err
			}
			banned := func(room string) bool {
				v := st.Sanction(at.Board, room)
				return v != nil && v.Kind == store.Ban
			}
			sent, err := s.Store.SendDigest(ctx, at, id, b.Notifications.Level, b.Access, hooks, webhook.NotifyDigest, banned, compose)
			if err != nil {
				return err
			}
			if sent {
				s.digests.Inc()
			}
		}
	}
	return ctx.Err()
}

// Lasting reports whether a participant is the same the next time.
func Lasting(b *directory.Board, p *session.Participant) bool {
	return p != nil && (p.Kind == session.KindUser || b.Anonymity != directory.AnonymitySession)
}
