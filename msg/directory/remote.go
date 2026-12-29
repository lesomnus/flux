package directory

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"github.com/lesomnus/flux/msg/admin"
	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/ratelimit"
)

const (
	// DefaultStale is for how long a control plane that does not answer is done
	// without.
	DefaultStale = 24 * time.Hour

	// goodFor is after how long what was read is asked for again, should GetChanges
	// have missed something.
	goodFor = 5 * time.Minute
	// goneFor is for how long there is no such thing.
	goneFor = 30 * time.Second
	// staffFor is for how long a pass is not asked about again, unless it ends before.
	staffFor = time.Minute
	// retryAfter is how long an entry is left alone after a call for it failed.
	retryAfter = 5 * time.Second
	// callTimeout is well under the ten seconds for which GetChanges repeats itself,
	// so an answer that a change overtook is dropped by the next poll.
	callTimeout = 3 * time.Second

	maxHeld  = 100_000
	maxGone  = 10_000
	maxCalls = 64
	// maxStaffCalls is of those that ask about a pass, next to the others: anybody can
	// make passes up, and none of them is known here.
	maxStaffCalls = 8
	maxReply      = 4 << 20
)

// errRefused says that the directory does not know the token.
var errRefused = errors.New("the directory refused the token")

type RemoteOptions struct {
	// URL is where the control plane serves the directory: http://control:18081
	URL   string
	Token string
	// Stale is for how long an entry is used after it was last known to be right.
	// Zero is [DefaultStale].
	Stale time.Duration
	Log   *slog.Logger
	// Metrics is where lookups are counted. Nil counts nothing.
	Metrics *metrics.Registry
	// Client makes the calls. Nil is one of its own.
	Client *http.Client
	// Answers is where what is known of tenants, boards and keys is kept beyond the life of
	// the process, encrypted with the first of Secrets. Nil is nowhere.
	Answers Answers
	Secrets [][]byte
}

// Remote is the [Directory] of a control plane, remembered. It is an
// [admin.Authenticator] of the passes that the control plane gives its staff as well.
//
// What a request needs is answered from memory, also while the control plane is
// away. [Remote.Watch] is what makes changes noticed soon.
type Remote struct {
	base   string
	token  string
	client *http.Client
	log    *slog.Logger
	slots  chan struct{} // of calls under way
	passed chan struct{} // the same for GetStaff
	calls  *metrics.Counter

	boards  *lookup[Board]
	tenants *lookup[Tenant]
	keys    *lookup[Key]
	staff   *passes

	since string       // the `next` of the last GetChanges; Watch's own
	told  atomic.Int64 // when that was, in Unix nanoseconds
}

// NewRemote does not call the control plane; [Remote.Check] does.
func NewRemote(o RemoteOptions) (*Remote, error) {
	u, err := url.Parse(o.URL)
	if err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Host == "" {
		return nil, fmt.Errorf("directory: %q is not an http or https URL", o.URL)
	}
	if o.Token == "" {
		return nil, errors.New("directory: no token")
	}
	r := &Remote{
		base: strings.TrimRight(o.URL, "/") + "/flux.DirectoryService/", token: o.Token,
		client: o.Client, log: o.Log, slots: make(chan struct{}, maxCalls),
		passed: make(chan struct{}, maxStaffCalls), staff: newPasses(),
	}
	r.told.Store(time.Now().UnixNano())
	if r.log == nil {
		r.log = slog.Default()
	}
	if r.client == nil {
		t := http.DefaultTransport.(*http.Transport).Clone()
		t.MaxIdleConnsPerHost = maxCalls
		r.client = &http.Client{Transport: t}
	}
	if o.Stale <= 0 {
		o.Stale = DefaultStale
	}
	r.boards = newLookup(o.Stale, r.asks("GetBoard", "id"), r.readBoard, func(b *Board) string { return b.Tenant })
	r.tenants = newLookup(o.Stale, r.asks("GetTenant", "id"), r.readTenant, func(t *Tenant) string { return t.ID })
	r.keys = newLookup(o.Stale, r.asks("GetKey", "kid"), r.readKey, func(k *Key) string { return k.Tenant })
	if o.Answers != nil {
		kept, err := newSealer(o.Answers, o.Secrets, r.log)
		if err != nil {
			return nil, err
		}
		r.boards.kept, r.tenants.kept, r.keys.kept = kept.of("board"), kept.of("tenant"), kept.of("key")
	}
	lookups := o.Metrics.Counter("flux_directory_lookups_total",
		"Lookups by what answered: hit is memory, stale is memory that may be out of date, miss waited for the control plane, and kept is of those that the database answered then.",
		"kind", "result")
	r.boards.count = func(result string) { lookups.Inc("board", result) }
	r.tenants.count = func(result string) { lookups.Inc("tenant", result) }
	r.keys.count = func(result string) { lookups.Inc("key", result) }
	r.calls = o.Metrics.Counter("flux_directory_calls_total", "Calls to the control plane, by whether it answered.", "method", "result")
	return r, nil
}

// The control plane's ids are UUIDs, written one way. Whatever else a client makes
// up is not worth a call, and a second spelling of a board would be a second board.
var remoteID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func remote[T any](ctx context.Context, l *lookup[T], id string) (*T, error) {
	if !remoteID.MatchString(id) {
		return nil, ErrNotFound
	}
	return l.get(ctx, id)
}

func (r *Remote) Board(ctx context.Context, id string) (*Board, error) {
	return remote(ctx, r.boards, id)
}

func (r *Remote) Tenant(ctx context.Context, id string) (*Tenant, error) {
	return remote(ctx, r.tenants, id)
}

func (r *Remote) Key(ctx context.Context, kid string) (*Key, error) {
	return remote(ctx, r.keys, kid)
}

// call asks the directory. Errors match [ErrNotFound] or [ErrUnavailable], and only
// the directory's own word makes the first.
func (r *Remote) call(ctx context.Context, method string, in, out any) error {
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	raw, err := r.post(ctx, method, in)
	if err == nil {
		err = json.Unmarshal(raw, out)
	}
	if err != nil && !errors.Is(err, ErrNotFound) {
		r.calls.Inc(method, "failed")
		return fmt.Errorf("%w: %s: %w", ErrUnavailable, method, err)
	}
	r.calls.Inc(method, "ok")
	return err
}

// asks is a lookup's question to the control plane.
func (r *Remote) asks(method, by string) func(context.Context, string) ([]byte, error) {
	return func(ctx context.Context, id string) ([]byte, error) {
		var raw json.RawMessage
		err := r.call(ctx, method, map[string]string{by: id}, &raw)
		return raw, err
	}
}

func (r *Remote) post(ctx context.Context, method string, in any) ([]byte, error) {
	slots := r.slots
	if method == "GetStaff" {
		slots = r.passed
	}
	select {
	case slots <- struct{}{}:
		defer func() { <-slots }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	body, err := json.Marshal(in)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, r.base+method, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+r.token)
	req.Header.Set("Content-Type", "application/json")
	// Without it the answer is a 404 that is not about what was asked for.
	req.Header.Set("Connect-Protocol-Version", "1")
	res, err := r.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxReply))
	if err != nil {
		return nil, err
	}
	if res.StatusCode == http.StatusOK {
		return raw, nil
	}

	var e struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(raw, &e) // a proxy's page has no code
	switch e.Code {
	case "not_found":
		return nil, ErrNotFound
	case "unauthenticated":
		return nil, errRefused
	}
	return nil, fmt.Errorf("status %d, code %q", res.StatusCode, e.Code)
}

type remoteRender struct {
	Format        Format        `json:"format"`
	Images        bool          `json:"images"`
	Previews      int           `json:"previews"`
	PreviewImages PreviewImages `json:"previewImages"`
	Polls         Access        `json:"polls"`
	Vote          Access        `json:"vote"`
	Reactions     []string      `json:"reactions"`
}

func (r *Remote) readBoard(id string, raw []byte) (*Board, error) {
	var a struct {
		ID         string    `json:"id"`
		Tenant     string    `json:"tenant"`
		Preset     Preset    `json:"preset"`
		Anonymity  Anonymity `json:"anonymity"`
		PublicRead bool      `json:"publicRead"`
		UserIDs    bool      `json:"userIds"`
		Write      Access    `json:"write"`
		React      Access    `json:"react"`
		Pin        Access    `json:"pin"` // absent from a control plane that has none
		Origins    []string  `json:"origins"`
		Retention  struct {
			MaxAgeSeconds int64 `json:"maxAgeSeconds"`
			MaxEvents     int64 `json:"maxEvents"`
			MaxBytes      int64 `json:"maxBytes,string"`
		} `json:"retention"`
		Features struct {
			Typing        bool `json:"typing"`
			Presence      bool `json:"presence"`
			RoomList      bool `json:"roomList"`
			Search        bool `json:"search"`
			Files         bool `json:"files"`
			Notifications bool `json:"notifications"`
		} `json:"features"`
		// Absent from a control plane that has none, which is off.
		PresenceList PresenceList `json:"presenceList"`
		// Empty, and absent from a control plane that has none, is the default.
		Limits struct {
			Participant string `json:"participant"`
			Room        string `json:"room"`
		} `json:"limits"`
		// What is absent is the default. An empty `repeat` is not one.
		Moderation struct {
			Mode      ModerationMode `json:"mode"`
			Reports   Access         `json:"reports"`
			HideAfter int            `json:"hideAfter"`
			MaxLinks  int            `json:"maxLinks"`
			Repeat    ratelimit.Rate `json:"repeat"`
		} `json:"moderation"`
		Files struct {
			MaxBytes int64    `json:"maxBytes,string"`
			MaxCount int      `json:"maxCount"`
			Types    []string `json:"types"`
			Upload   Access   `json:"upload"`
		} `json:"files"`
		Access      RoomAccess `json:"access"`
		MemberRooms struct {
			Create Access `json:"create"`
			Max    int    `json:"max"`
		} `json:"memberRooms"`
		Direct struct {
			From      Access     `json:"from"`
			Anonymous bool       `json:"anonymous"`
			MaxPeople int        `json:"maxPeople"`
			Staff     StaffReads `json:"staff"`
		} `json:"direct"`
		// What is absent is the default, which is markdown and nothing else.
		Render *remoteRender `json:"render"`
		// Deprecated: the name of Render before v0.1.0, until v0.2.0. A control plane of now says
		// both, and one of before, or an answer of it that was kept, this one alone.
		Content       *remoteRender `json:"content"`
		Notifications struct {
			Level         NotifyLevel `json:"level"`
			AutoFollow    bool        `json:"autoFollow"`
			WindowSeconds int64       `json:"windowSeconds"`
			PauseSeconds  int64       `json:"pauseSeconds"`
			Daily         int         `json:"daily"`
			Snippet       bool        `json:"snippet"`
			DigestHour    int         `json:"digestHour"`
		} `json:"notifications"`
		AnonymousSecret []byte `json:"anonymousSecret"`
		Restricted      string `json:"restricted"`
		// Absent from a control plane that has no plans, which is yes.
		Webhooks *bool `json:"webhooks"`
	}
	if err := json.Unmarshal(raw, &a); err != nil {
		return nil, r.odd("GetBoard", id, err)
	}
	b := &Board{
		ID: a.ID, Tenant: a.Tenant, Preset: a.Preset, Anonymity: a.Anonymity, PublicRead: a.PublicRead, UserIDs: a.UserIDs,
		Write: a.Write, React: a.React, Pin: a.Pin, Origins: a.Origins,
		Retention: Retention{
			MaxAge:    time.Duration(a.Retention.MaxAgeSeconds) * time.Second,
			MaxEvents: a.Retention.MaxEvents, MaxBytes: a.Retention.MaxBytes,
		},
		Features:   Features(a.Features),
		Presence:   Presence{List: a.PresenceList},
		Moderation: Moderation(a.Moderation),
		Files:      Files(a.Files),
		Render:     Render(*cmp.Or(a.Render, a.Content, &remoteRender{})),
		Notifications: Notifications{
			Level: a.Notifications.Level, AutoFollow: a.Notifications.AutoFollow,
			Window: time.Duration(a.Notifications.WindowSeconds) * time.Second,
			Pause:  time.Duration(a.Notifications.PauseSeconds) * time.Second,
			Daily:  a.Notifications.Daily, Snippet: a.Notifications.Snippet, DigestHour: a.Notifications.DigestHour,
		},
		Restricted: a.Restricted,
		Access:     a.Access, MemberRooms: MemberRooms(a.MemberRooms), Direct: Direct(a.Direct),
	}
	err := errors.Join(readRate(&b.Limits.Participant, a.Limits.Participant), readRate(&b.Limits.Room, a.Limits.Room))
	if err := errors.Join(err, sameID(id, a.ID), b.Normalize()); err != nil {
		return nil, r.odd("GetBoard", id, err)
	}
	if len(a.AnonymousSecret) > 0 {
		// A session needs both, so this saves its second call.
		r.tenants.put(b.Tenant, &Tenant{ID: b.Tenant, Secret: a.AnonymousSecret, NoWebhooks: a.Webhooks != nil && !*a.Webhooks})
	}
	return b, nil
}

func readRate(to *ratelimit.Rate, s string) error {
	if s == "" {
		return nil
	}
	return to.UnmarshalText([]byte(s))
}

func (r *Remote) readTenant(id string, raw []byte) (*Tenant, error) {
	var a struct {
		ID              string `json:"id"`
		AnonymousSecret []byte `json:"anonymousSecret"`
		Webhooks        *bool  `json:"webhooks"`
	}
	if err := json.Unmarshal(raw, &a); err != nil {
		return nil, r.odd("GetTenant", id, err)
	}
	err := sameID(id, a.ID)
	if err == nil && len(a.AnonymousSecret) == 0 {
		err = errors.New("no secret") // and everybody would be derived from nothing
	}
	if err != nil {
		return nil, r.odd("GetTenant", id, err)
	}
	return &Tenant{ID: a.ID, Secret: a.AnonymousSecret, NoWebhooks: a.Webhooks != nil && !*a.Webhooks}, nil
}

func (r *Remote) readKey(kid string, raw []byte) (*Key, error) {
	var a struct {
		Kid       string `json:"kid"`
		Tenant    string `json:"tenant"`
		Alg       string `json:"alg"`
		PublicKey string `json:"publicKey"`
		Secret    []byte `json:"secret"`
		// Empty, and absent from a control plane that has none, is every board of the tenant.
		Boards []string `json:"boards"`
	}
	if err := json.Unmarshal(raw, &a); err != nil {
		return nil, r.odd("GetKey", kid, err)
	}
	k := &Key{ID: a.Kid, Tenant: a.Tenant, Alg: a.Alg, Boards: a.Boards}
	var err error
	if a.Alg == "HS256" {
		k.Public = a.Secret
	} else {
		k.Public, err = ParsePEM(a.PublicKey)
	}
	if err == nil {
		err = errors.Join(sameID(kid, a.Kid), k.Validate())
	}
	if err != nil {
		return nil, r.odd("GetKey", kid, err)
	}
	return k, nil
}

// odd is for an answer that makes no sense, which is not taken for a "no" either.
func (r *Remote) odd(method, id string, err error) error {
	r.log.Warn("the control plane answered something odd", "method", method, "id", id, "error", err)
	return fmt.Errorf("%w: %s: %w", ErrUnavailable, method, err)
}

func sameID(asked, got string) error {
	if asked != got {
		return fmt.Errorf("asked for %q and got %q", asked, got)
	}
	return nil
}

// Check asks the control plane once. It fails when the token is refused, which no
// waiting mends; a control plane that is away is only logged, since it may come back.
func (r *Remote) Check(ctx context.Context) error {
	err := r.Poll(ctx)
	if errors.Is(err, errRefused) {
		return err
	}
	if err != nil {
		r.log.Warn("the control plane does not answer; boards are unavailable until it does", "error", err)
	}
	return nil
}

// Watch asks what changed at every interval until ctx ends.
func (r *Remote) Watch(ctx context.Context, interval time.Duration) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for down := false; ; {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		err := r.Poll(ctx)
		if ctx.Err() != nil {
			return
		}
		if err != nil && !down {
			r.log.Error("the control plane does not answer; going on with what is known", "error", err)
		} else if err == nil && down {
			r.log.Info("the control plane answers again")
		}
		down = err != nil
	}
}

// Age is how long ago the control plane last said what changed. Before it ever did it is
// that of the process.
func (r *Remote) Age() time.Duration { return time.Since(time.Unix(0, r.told.Load())) }

// Poll asks what changed since the last time and has it read again when it is next
// needed. It must not be called concurrently with itself.
func (r *Remote) Poll(ctx context.Context) error {
	at := time.Now()
	in := map[string]string{}
	if r.since != "" {
		in["since"] = r.since
	}
	var a struct {
		Boards  []string `json:"boards"`
		Tenants []string `json:"tenants"`
		Keys    []string `json:"keys"`
		Next    string   `json:"next"`
		All     bool     `json:"all"`
	}
	if err := r.call(ctx, "GetChanges", in, &a); err != nil {
		return err
	}
	if a.Next == "" {
		return fmt.Errorf("%w: GetChanges: no next", ErrUnavailable)
	}
	// The first answer says nothing of what was read before it.
	all := a.All || r.since == ""
	r.boards.changed(at, a.Boards, a.Tenants, all)
	r.keys.changed(at, a.Keys, a.Tenants, all)
	r.tenants.changed(at, a.Tenants, nil, all)
	r.since = a.Next
	r.told.Store(at.UnixNano())
	return nil
}

// Authenticate finds whose a pass is. A credential that does not look like one is
// not asked about.
func (r *Remote) Authenticate(ctx context.Context, credential string) (*admin.Caller, error) {
	if !strings.HasPrefix(credential, "fxp_") {
		return nil, admin.ErrUnauthenticated
	}
	sum := sha256.Sum256([]byte(credential))
	if c := r.staff.get(sum); c != nil {
		return c, nil
	}
	var a struct {
		Holder      string    `json:"holder"`
		HolderAlias string    `json:"holderAlias"`
		HolderName  string    `json:"holderName"`
		Tenant      string    `json:"tenant"`
		Operator    bool      `json:"operator"`
		Moderate    bool      `json:"moderate"`
		Administer  bool      `json:"administer"`
		DateExpired time.Time `json:"dateExpired"`
	}
	err := r.call(ctx, "GetStaff", map[string]string{"pass": credential}, &a)
	if errors.Is(err, ErrNotFound) {
		return nil, admin.ErrUnauthenticated
	}
	if err != nil {
		return nil, err
	}
	c := &admin.Caller{ID: a.Holder, Name: a.HolderName, Operator: a.Operator}
	if c.Name == "" {
		c.Name = a.HolderAlias
	}
	switch {
	case a.Administer:
		c.Role = admin.RoleAdmin
	case a.Moderate:
		c.Role = admin.RoleModerator
	default:
		return nil, admin.ErrUnauthenticated
	}
	if !a.Operator {
		if a.Tenant == "" {
			return nil, r.odd("GetStaff", a.Holder, errors.New("staff of no tenant"))
		}
		c.Tenant = a.Tenant
	}
	r.staff.put(sum, c, a.DateExpired)
	return c, nil
}
