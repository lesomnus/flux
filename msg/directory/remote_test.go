package directory

import (
	"context"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/http/httptest"
	"path"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lesomnus/flux/msg/admin"
	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/ratelimit"
)

const (
	acme    = "00000000-0000-8000-8001-000000000001"
	boardID = "00000000-0000-8000-8007-000000000001"
	kidEd   = "00000000-0000-8000-8008-000000000001"
	kidHS   = "00000000-0000-8000-8008-000000000002"
	nobody  = "00000000-0000-8000-8009-000000000009"
	token   = "a-directory-token-of-the-deployment"
)

type obj = map[string]any

// control is a DirectoryService as docs/control.md has it.
type control struct {
	*testing.T
	url string

	mu      sync.Mutex
	down    bool // every call is answered with a 503
	hang    chan struct{}
	stuck   string // the method that alone hangs, or all
	board   obj
	closed  bool // the tenant
	keys    map[string]obj
	passes  map[string]obj
	changes obj
	since   []any
	calls   map[string]int
}

func serveControl(t *testing.T) *control {
	pub, _, _ := ed25519.GenerateKey(nil)
	der, _ := x509.MarshalPKIXPublicKey(pub)
	c := &control{
		T: t, calls: map[string]int{}, passes: map[string]obj{}, changes: obj{},
		board: obj{
			"id": boardID, "tenant": acme, "preset": "chat", "anonymity": "tenant", "publicRead": true,
			"write": "users", "react": "anyone", "origins": []string{"https://www.example.com"},
			"retention":       obj{"maxAgeSeconds": 60, "maxEvents": 10, "maxBytes": "1099511627776"},
			"features":        obj{"typing": false, "presence": true},
			"anonymousSecret": base64.StdEncoding.EncodeToString([]byte("+/secret of the tenant")),
			"dateUpdated":     "2026-12-25T02:31:05.428293Z",
		},
		keys: map[string]obj{
			kidEd: {"kid": kidEd, "tenant": acme, "alg": "EdDSA", "secret": "",
				"publicKey": string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))},
			kidHS: {"kid": kidHS, "tenant": acme, "alg": "HS256", "publicKey": "",
				"secret": base64.StdEncoding.EncodeToString([]byte("fxs_0123456789012345678901234567890123"))},
		},
	}
	s := httptest.NewServer(c)
	t.Cleanup(s.Close)
	c.url = s.URL
	return c
}

func (c *control) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	say := func(status int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(v)
	}
	method := path.Base(r.URL.Path)
	c.mu.Lock()
	hang := c.hang
	if c.stuck != "" && c.stuck != method {
		hang = nil
	}
	c.mu.Unlock()
	if hang != nil {
		<-hang
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.calls[method]++
	switch {
	case c.down:
		say(503, obj{"code": "unavailable", "message": "try again"})
		return
	case r.Header.Get("Connect-Protocol-Version") != "1" || r.Method != "POST" || path.Dir(r.URL.Path) != "/flux.DirectoryService":
		say(404, obj{"code": "unimplemented"})
		return
	case r.Header.Get("Authorization") != "Bearer "+token:
		say(401, obj{"code": "unauthenticated"})
		return
	}
	var in map[string]string
	json.NewDecoder(r.Body).Decode(&in)
	var out obj
	switch method {
	case "GetBoard":
		if in["id"] == boardID && !c.closed {
			out = c.board
		}
	case "GetTenant":
		if in["id"] == acme && !c.closed {
			out = obj{"id": acme, "alias": "acme", "anonymousSecret": c.board["anonymousSecret"]}
		}
	case "GetKey":
		if !c.closed {
			out = c.keys[in["kid"]]
		}
	case "GetStaff":
		out = c.passes[in["pass"]]
	case "GetChanges":
		c.since = append(c.since, in["since"])
		out = obj{"boards": []string{}, "tenants": []string{}, "keys": []string{}, "all": false, "next": "2026-12-25T02:31:13.07Z"}
		maps.Copy(out, c.changes)
	}
	if out == nil {
		say(404, obj{"code": "not_found", "message": "not found"})
		return
	}
	say(200, out)
}

func TestRemoteReadsRates(t *testing.T) {
	for _, tc := range []struct {
		limits            any
		participant, room ratelimit.Rate
	}{
		{nil, DefaultParticipantRate, DefaultRoomRate},
		{obj{"participant": "", "room": ""}, DefaultParticipantRate, DefaultRoomRate},
		{obj{"participant": "10/s:3", "room": "off"}, ratelimit.Rate{N: 10, Per: time.Second, Burst: 3}, ratelimit.Off},
		{obj{"participant": "", "room": "60/h"}, DefaultParticipantRate, ratelimit.Rate{N: 60, Per: time.Hour, Burst: 5}},
	} {
		c := serveControl(t)
		if tc.limits != nil {
			c.board["limits"] = tc.limits
		}
		b, err := c.remote(RemoteOptions{}).Board(t.Context(), boardID)
		if err != nil || b.Limits != (Limits{Participant: tc.participant, Room: tc.room}) {
			t.Errorf("%v: %+v %v", tc.limits, b, err)
		}
	}

	c := serveControl(t)
	c.board["limits"] = obj{"participant": "often"}
	if _, err := c.remote(RemoteOptions{}).Board(t.Context(), boardID); !errors.Is(err, ErrUnavailable) {
		t.Errorf("a rate that is none: %v", err)
	}
}

// The answers are written as the control plane writes them, control/cmd/directory_test.go.
func TestRemoteReadsFiles(t *testing.T) {
	for name, tc := range map[string]struct {
		files any
		want  Files
	}{
		"a control plane of before":   {nil, DefaultFiles},
		"a board that says nothing":   {obj{"maxBytes": "0", "maxCount": 0, "types": []string{}, "upload": ""}, DefaultFiles},
		"a board that says all of it": {obj{"maxBytes": "5368709120", "maxCount": 1, "types": []string{"image/*"}, "upload": "anyone"}, Files{MaxBytes: 5 << 30, MaxCount: 1, Types: []string{"image/*"}, Upload: AccessAnyone}},
	} {
		c := serveControl(t)
		if tc.files != nil {
			c.board["files"] = tc.files
			c.board["features"] = obj{"files": true, "search": true}
		}
		b, err := c.remote(RemoteOptions{}).Board(t.Context(), boardID)
		if err != nil {
			t.Fatal(name, err)
		}
		if !reflect.DeepEqual(b.Files, tc.want) || b.Features.Files != (tc.files != nil) || b.Features.Search != (tc.files != nil) {
			t.Errorf("%s: %+v %+v", name, b.Files, b.Features)
		}
	}
}

func TestRemoteReadsWhoPins(t *testing.T) {
	for says, want := range map[any]Access{nil: AccessWriters, "": AccessWriters, "writers": AccessWriters, "moderators": AccessModerators, "users": ""} {
		c := serveControl(t)
		if says != nil {
			c.board["pin"] = says
		}
		b, err := c.remote(RemoteOptions{}).Board(t.Context(), boardID)
		if want == "" {
			if !errors.Is(err, ErrUnavailable) {
				t.Errorf("%v: %v", says, err)
			}
		} else if err != nil || b.Pin != want {
			t.Errorf("%v: %+v %v", says, b, err)
		}
	}
}

func TestRemoteReadsTheBoardsOfAKey(t *testing.T) {
	for name, tc := range map[string]struct {
		boards     any
		this, that bool
	}{
		"a control plane of before": {nil, true, true},
		"a key of all":              {[]string{}, true, true},
		"a key of one":              {[]string{boardID}, true, false},
	} {
		c := serveControl(t)
		if tc.boards != nil {
			c.keys[kidHS]["boards"] = tc.boards
		}
		k, err := c.remote(RemoteOptions{}).Key(t.Context(), kidHS)
		if err != nil || k.Covers(boardID) != tc.this || k.Covers(nobody) != tc.that {
			t.Errorf("%s: %+v %v", name, k, err)
		}
	}
	c := serveControl(t)
	c.keys[kidHS]["boards"] = []string{"no board"}
	if _, err := c.remote(RemoteOptions{}).Key(t.Context(), kidHS); !errors.Is(err, ErrUnavailable) {
		t.Errorf("a board that is none: %v", err)
	}
}

func TestRemoteReadsThePlan(t *testing.T) {
	for name, tc := range map[string]struct {
		says       obj
		restricted string
		none       bool
	}{
		"a control plane of before": {nil, "", false},
		"within its plan":           {obj{"restricted": "", "webhooks": true}, "", false},
		"nobody pays for it":        {obj{"restricted": "billing", "webhooks": true}, RestrictedBilling, false},
		"a plan without webhooks":   {obj{"restricted": "", "webhooks": false}, "", true},
	} {
		c := serveControl(t)
		for k, v := range tc.says {
			c.board[k] = v
		}
		r := c.remote(RemoteOptions{})
		b, err := r.Board(t.Context(), boardID)
		if err != nil || b.Restricted != tc.restricted {
			t.Errorf("%s: %+v %v", name, b, err)
		}
		// The answer of a board is that of its tenant as well.
		if v, err := r.Tenant(t.Context(), acme); err != nil || v.NoWebhooks != tc.none || c.count("GetTenant") != 0 {
			t.Errorf("%s: %+v %v", name, v, err)
		}
	}
}

func (c *control) set(f func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	f()
}

func (c *control) count(method string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.calls[method]
}

func (c *control) remote(o RemoteOptions) *Remote {
	c.Helper()
	o.URL, o.Token, o.Log = c.url, token, slog.New(slog.NewTextHandler(io.Discard, nil))
	r, err := NewRemote(o)
	if err != nil {
		c.Fatal(err)
	}
	return r
}

func (c *control) poll(r *Remote) {
	c.Helper()
	if err := r.Poll(c.Context()); err != nil {
		c.Fatal(err)
	}
}

// overdue makes an entry due to be asked for again.
func (l *lookup[T]) overdue(id string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.held[id].again = time.Time{}
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for range 200 {
		if ok() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("never: " + what)
}

func TestRemoteCounts(t *testing.T) {
	c := serveControl(t)
	reg := metrics.New()
	r := c.remote(RemoteOptions{Metrics: reg})
	c.set(func() { c.board["features"] = obj{"roomList": true} })
	for range 2 { // a miss, a hit
		if b, err := r.Board(t.Context(), boardID); err != nil || b.Features != (Features{RoomList: true}) {
			t.Fatal(b, err)
		}
	}
	r.boards.overdue(boardID)
	if _, err := r.Board(t.Context(), boardID); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	reg.Write(&out)
	for _, result := range []string{"miss", "hit", "stale"} {
		if line := `flux_directory_lookups_total{kind="board",result="` + result + `"} 1` + "\n"; !strings.Contains(out.String(), line) {
			t.Errorf("no %s in\n%s", line, out.String())
		}
	}
}

func TestRemoteAnswers(t *testing.T) {
	c := serveControl(t)
	r := c.remote(RemoteOptions{})
	b, err := r.Board(t.Context(), boardID)
	if err != nil {
		t.Fatal(err)
	}
	if b.ID != boardID || b.Tenant != acme || b.Preset != PresetChat || b.Anonymity != AnonymityTenant || !b.PublicRead ||
		b.Write != AccessUsers || b.React != AccessAnyone || !slices.Equal(b.Origins, []string{"https://www.example.com"}) ||
		b.Retention != (Retention{MaxAge: time.Minute, MaxEvents: 10, MaxBytes: 1 << 40}) ||
		b.Features != (Features{Presence: true}) || b.Limits.Room != DefaultRoomRate || b.Limits.Participant != DefaultParticipantRate {
		t.Errorf("%+v", b)
	}
	if v, err := r.Tenant(t.Context(), acme); err != nil || string(v.Secret) != "+/secret of the tenant" || c.count("GetTenant") != 0 {
		t.Errorf("%+v %v", v, err)
	}
	if k, err := r.Key(t.Context(), kidEd); err != nil || k.Alg != "EdDSA" || k.Tenant != acme {
		t.Errorf("%+v %v", k, err)
	}
	if k, err := r.Key(t.Context(), kidHS); err != nil || string(k.Public.([]byte)) != "fxs_0123456789012345678901234567890123" {
		t.Errorf("%+v %v", k, err)
	}
	for range 3 {
		if _, err := r.Board(t.Context(), boardID); err != nil {
			t.Error(err)
		}
		if _, err := r.Board(t.Context(), nobody); !errors.Is(err, ErrNotFound) {
			t.Error(err)
		}
		// Not one of the control plane's ids, so it is not asked.
		if _, err := r.Board(t.Context(), "demo"); !errors.Is(err, ErrNotFound) {
			t.Error(err)
		}
	}
	if n := c.count("GetBoard"); n != 2 {
		t.Errorf("%d calls for one board and one that is not", n)
	}
	r2 := c.remote(RemoteOptions{})
	if v, err := r2.Tenant(t.Context(), acme); err != nil || len(v.Secret) == 0 {
		t.Error(v, err)
	}
}

func TestRemoteAsksOnce(t *testing.T) {
	c := serveControl(t)
	r := c.remote(RemoteOptions{})
	hang := make(chan struct{})
	c.hang = hang

	// The first who asks gives up; the call goes on for the others.
	ctx, cancel := context.WithCancel(t.Context())
	first := make(chan error)
	go func() { _, err := r.Board(ctx, boardID); first <- err }()
	eventually(t, "a call", func() bool { r.boards.mu.RLock(); defer r.boards.mu.RUnlock(); return len(r.boards.calls) == 1 })
	var wg sync.WaitGroup
	for range 20 {
		wg.Go(func() {
			if _, err := r.Board(t.Context(), boardID); err != nil {
				t.Error(err)
			}
		})
	}
	cancel()
	if err := <-first; !errors.Is(err, ErrUnavailable) || !errors.Is(err, context.Canceled) {
		t.Error(err)
	}
	c.set(func() { c.hang = nil })
	close(hang)
	wg.Wait()
	if n := c.count("GetBoard"); n != 1 {
		t.Errorf("%d calls", n)
	}
}

func TestRemoteOutage(t *testing.T) {
	c := serveControl(t)
	r := c.remote(RemoteOptions{Stale: time.Second})
	if _, err := r.Board(t.Context(), boardID); err != nil {
		t.Fatal(err)
	}
	c.poll(r) // the first says nothing of what was known before it
	c.set(func() { c.down = true })

	// It is due and known to have changed, and still better than nothing.
	for range 3 {
		if b, err := r.Board(t.Context(), boardID); err != nil || b.ID != boardID {
			t.Fatal(b, err)
		}
	}
	if n := c.count("GetBoard"); n != 2 {
		t.Errorf("%d calls: a control plane that is down is asked every time", n)
	}
	// What is not known is not a "no".
	if _, err := r.Board(t.Context(), nobody); !errors.Is(err, ErrUnavailable) || errors.Is(err, ErrNotFound) {
		t.Error(err)
	}
	if err := r.Poll(t.Context()); !errors.Is(err, ErrUnavailable) {
		t.Error(err)
	}
	time.Sleep(1100 * time.Millisecond)
	if _, err := r.Board(t.Context(), boardID); !errors.Is(err, ErrUnavailable) {
		t.Error("used for longer than it may be", err)
	}

	c.set(func() { c.down = false })
	r.boards.overdue(boardID)
	if _, err := r.Board(t.Context(), boardID); err != nil {
		t.Error(err)
	}
}

func TestRemoteStaleCountsFromTheLastPoll(t *testing.T) {
	c := serveControl(t)
	r := c.remote(RemoteOptions{Stale: 500 * time.Millisecond})
	c.poll(r)
	if _, err := r.Board(t.Context(), boardID); err != nil {
		t.Fatal(err)
	}
	time.Sleep(600 * time.Millisecond)
	c.poll(r) // it has not changed, so it is right as of now
	c.set(func() { c.down = true })
	if _, err := r.Board(t.Context(), boardID); err != nil {
		t.Error(err)
	}
	time.Sleep(600 * time.Millisecond)
	if _, err := r.Board(t.Context(), boardID); !errors.Is(err, ErrUnavailable) {
		t.Error(err)
	}
}

func TestRemoteRefreshesBehind(t *testing.T) {
	c := serveControl(t)
	r := c.remote(RemoteOptions{})
	if _, err := r.Board(t.Context(), boardID); err != nil {
		t.Fatal(err)
	}
	hang := make(chan struct{})
	c.set(func() { c.board["write"] = "writers"; c.hang = hang })
	r.boards.overdue(boardID)
	// Nobody waits for a control plane that is slow.
	if b, err := r.Board(t.Context(), boardID); err != nil || b.Write != AccessUsers {
		t.Fatal(b, err)
	}
	c.set(func() { c.hang = nil })
	close(hang)
	eventually(t, "the new policy", func() bool {
		b, err := r.Board(t.Context(), boardID)
		return err == nil && b.Write == AccessWriters
	})
}

func TestRemoteChanges(t *testing.T) {
	c := serveControl(t)
	r := c.remote(RemoteOptions{})
	c.poll(r)
	board := func() (*Board, error) { return r.Board(t.Context(), boardID) }
	if _, err := board(); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Key(t.Context(), kidHS); err != nil {
		t.Fatal(err)
	}

	c.set(func() { c.board["write"] = "writers" })
	c.poll(r)
	if b, _ := board(); b.Write != AccessUsers {
		t.Error("nobody said that it changed")
	}
	c.set(func() { c.changes = obj{"boards": []string{boardID, nobody}} })
	c.poll(r)
	if b, err := board(); err != nil || b.Write != AccessWriters {
		t.Error(b, err)
	}
	if want := []any{"", "2026-12-25T02:31:13.07Z", "2026-12-25T02:31:13.07Z"}; !slices.Equal(c.since, want) {
		t.Error(c.since)
	}

	// A key that is erased.
	hs := c.keys[kidHS]
	c.set(func() { delete(c.keys, kidHS); c.changes = obj{"keys": []string{kidHS}} })
	c.poll(r)
	if _, err := r.Key(t.Context(), kidHS); !errors.Is(err, ErrNotFound) {
		t.Error(err)
	}
	c.set(func() { c.keys[kidHS] = hs; c.changes = obj{"all": true} })
	c.poll(r)
	if _, err := r.Key(t.Context(), kidHS); err != nil {
		t.Error("what was not there is remembered past a change of everything:", err)
	}

	// A tenant that is closed takes its boards and keys along, and brings them back.
	gone := func(want error) {
		t.Helper()
		c.poll(r)
		_, e1 := board()
		_, e2 := r.Tenant(t.Context(), acme)
		_, e3 := r.Key(t.Context(), kidHS)
		for _, err := range []error{e1, e2, e3} {
			if !errors.Is(err, want) {
				t.Error(err)
			}
		}
	}
	c.set(func() { c.closed = true; c.changes = obj{"tenants": []string{acme}} })
	gone(ErrNotFound)
	c.set(func() { c.closed = false })
	gone(nil)
}

func TestRemoteWatch(t *testing.T) {
	c := serveControl(t)
	r := c.remote(RemoteOptions{})
	if err := r.Check(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Board(t.Context(), boardID); err != nil {
		t.Fatal(err)
	}
	go r.Watch(t.Context(), 10*time.Millisecond)
	c.set(func() { c.down = true; c.board["write"] = "writers" })
	n := c.count("GetChanges")
	eventually(t, "polls through an outage", func() bool { return c.count("GetChanges") > n+2 })
	c.set(func() { c.down = false; c.changes = obj{"boards": []string{boardID}} })
	eventually(t, "the change made meanwhile", func() bool {
		b, err := r.Board(t.Context(), boardID)
		return err == nil && b.Write == AccessWriters
	})
}

func TestRemoteOddAnswers(t *testing.T) {
	c := serveControl(t)
	r := c.remote(RemoteOptions{})

	wrong := c.remote(RemoteOptions{})
	wrong.token = "another"
	if err := wrong.Check(t.Context()); !errors.Is(err, errRefused) {
		t.Error(err)
	}
	if _, err := wrong.Board(t.Context(), boardID); !errors.Is(err, ErrUnavailable) {
		t.Error(err)
	}
	// A 404 that is about the call and not about the board.
	lost := c.remote(RemoteOptions{})
	lost.base = c.url + "/elsewhere/"
	if _, err := lost.Board(t.Context(), boardID); !errors.Is(err, ErrUnavailable) || errors.Is(err, ErrNotFound) {
		t.Error(err)
	}
	for field, v := range map[string]any{"write": "everybody", "preset": "forum", "tenant": "", "id": nobody} {
		old := c.board[field]
		c.set(func() { c.board[field] = v })
		if _, err := c.remote(RemoteOptions{}).Board(t.Context(), boardID); !errors.Is(err, ErrUnavailable) {
			t.Errorf("%s: %v", field, err)
		}
		c.set(func() { c.board[field] = old })
	}
	c.set(func() { c.down = true })
	if err := r.Check(t.Context()); err != nil {
		t.Error("an outage at the start is not for good:", err)
	}
	for _, o := range []RemoteOptions{{URL: "control:18081", Token: "x"}, {URL: "http://control:18081"}} {
		if _, err := NewRemote(o); err == nil {
			t.Errorf("%+v is accepted", o)
		}
	}
}

func TestRemoteForgets(t *testing.T) {
	c := serveControl(t)
	r := c.remote(RemoteOptions{})
	r.tenants.max = 20
	for i := range 100 {
		r.tenants.put(string(rune('a'+i)), &Tenant{ID: "x"})
	}
	if n := len(r.tenants.held); n != 20 {
		t.Error(n)
	}
}

func TestRemoteStaff(t *testing.T) {
	c := serveControl(t)
	r := c.remote(RemoteOptions{})
	in := func(d time.Duration) string { return time.Now().Add(d).UTC().Format(time.RFC3339) }
	staff := func(operator, moderate, administer bool, exp string) obj {
		return obj{"holder": nobody, "tenant": acme, "operator": operator, "moderate": moderate, "administer": administer, "dateExpired": exp}
	}
	c.passes = map[string]obj{
		"fxp_admin":    staff(false, true, true, in(time.Hour)),
		"fxp_mod":      staff(false, true, false, in(time.Hour)),
		"fxp_op":       staff(true, true, true, in(time.Hour)),
		"fxp_op_mod":   staff(true, true, false, in(time.Hour)),
		"fxp_nothing":  staff(true, false, false, in(time.Hour)),
		"fxp_last_sec": staff(false, true, true, in(-time.Second)),
	}
	c.passes["fxp_admin"]["holderAlias"], c.passes["fxp_admin"]["holderName"] = "ann", "Ann Lee"
	c.passes["fxp_mod"]["holderAlias"] = "moe"
	for pass, want := range map[string]admin.Caller{
		"fxp_admin":  {ID: nobody, Name: "Ann Lee", Tenant: acme, Role: admin.RoleAdmin},
		"fxp_mod":    {ID: nobody, Name: "moe", Tenant: acme, Role: admin.RoleModerator},
		"fxp_op":     {ID: nobody, Operator: true, Role: admin.RoleAdmin},
		"fxp_op_mod": {ID: nobody, Operator: true, Role: admin.RoleModerator},
	} {
		if got, err := r.Authenticate(t.Context(), pass); err != nil || !reflect.DeepEqual(*got, want) {
			t.Errorf("%s: %+v %v", pass, got, err)
		}
	}
	if (&admin.Caller{Operator: true, Role: admin.RoleModerator}).Has(admin.RoleAdmin) || !(&admin.Caller{Operator: true}).Has(admin.RoleAdmin) {
		t.Error("roles of operators")
	}
	n := c.count("GetStaff")
	for _, pass := range []string{"fxp_admin", "fxp_mod"} {
		if _, err := r.Authenticate(t.Context(), pass); err != nil {
			t.Error(err)
		}
	}
	if c.count("GetStaff") != n {
		t.Error("asked again at once")
	}
	for _, pass := range []string{"fxp_nothing", "fxp_forged", "a-static-token"} {
		if _, err := r.Authenticate(t.Context(), pass); !errors.Is(err, admin.ErrUnauthenticated) {
			t.Error(pass, err)
		}
	}
	for range 2 { // good by the control plane's clock, and not remembered by ours
		n = c.count("GetStaff")
		if _, err := r.Authenticate(t.Context(), "fxp_last_sec"); err != nil || c.count("GetStaff") != n+1 {
			t.Error(err)
		}
	}

	// Beside static tokens, which work without the control plane.
	s, err := parse([]byte(`operators: [{name: ops, token: 0123456789abcdef0123456789abcdef}]`))
	if err != nil {
		t.Fatal(err)
	}
	f := &File{}
	f.cur.Store(s)
	both := admin.Any{f, r}
	c.set(func() { c.down = true })
	if got, err := both.Authenticate(t.Context(), "0123456789abcdef0123456789abcdef"); err != nil || got.ID != "ops" {
		t.Error(got, err)
	}
	if _, err := both.Authenticate(t.Context(), "fxp_admin"); err != nil {
		t.Error(err)
	}
	if _, err := both.Authenticate(t.Context(), "fxp_new"); !errors.Is(err, ErrUnavailable) {
		t.Error("an outage is taken for a no:", err)
	}
	if _, err := both.Authenticate(t.Context(), "junk"); !errors.Is(err, admin.ErrUnauthenticated) {
		t.Error(err)
	}
}

// Anybody can send passes that are none, each of which has to be asked about.
func TestMadeUpPassesDoNotHoldUpBoards(t *testing.T) {
	c := serveControl(t)
	c.stuck, c.hang = "GetStaff", make(chan struct{})
	r, err := NewRemote(RemoteOptions{URL: c.url, Token: token, Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := range 2 * maxCalls {
		wg.Go(func() { r.Authenticate(t.Context(), "fxp_"+strings.Repeat("x", i+1)+".y") })
	}
	time.Sleep(200 * time.Millisecond)
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	if _, err := r.Board(ctx, boardID); err != nil {
		t.Error(err)
	}
	close(c.hang)
	wg.Wait()
}

// A control plane that does not know of it yet says nothing, which is markdown.
func TestRemoteRender(t *testing.T) {
	c := serveControl(t)
	b, err := c.remote(RemoteOptions{}).Board(t.Context(), boardID)
	if err != nil {
		t.Fatal(err)
	}
	if want := (Render{Format: FormatMarkdown, PreviewImages: ImagesLinked, Polls: PollsOff, Vote: AccessUsers}); !reflect.DeepEqual(b.Render, want) {
		t.Errorf("%+v", b.Render)
	}
	for said, want := range map[string]Format{"": FormatMarkdown, "plain": FormatPlain} {
		c = serveControl(t)
		c.board["render"] = obj{"format": said}
		if b, err = c.remote(RemoteOptions{}).Board(t.Context(), boardID); err != nil || b.Render.Format != want || b.Render.Images {
			t.Errorf("%q: %+v %v", said, b, err)
		}
	}
	c = serveControl(t)
	c.board["render"] = obj{"format": "markdown", "images": true, "previews": 2, "previewImages": "proxy", "polls": "users", "vote": "anyone", "reactions": []string{":*:"}}
	if b, err = c.remote(RemoteOptions{}).Board(t.Context(), boardID); err != nil {
		t.Fatal(err)
	}
	want := Render{Format: FormatMarkdown, Images: true, Previews: 2, PreviewImages: ImagesProxied, Polls: AccessUsers, Vote: AccessAnyone, Reactions: []string{":*:"}}
	if !reflect.DeepEqual(b.Render, want) {
		t.Errorf("%+v", b.Render)
	}
}

// A control plane from before v0.1.0 says `content` alone, and one of now both.
func TestRemoteRenderByItsOldName(t *testing.T) {
	c := serveControl(t)
	c.board["content"] = obj{"format": "plain", "previews": 2}
	if b, err := c.remote(RemoteOptions{}).Board(t.Context(), boardID); err != nil || b.Render.Format != FormatPlain || b.Render.Previews != 2 {
		t.Errorf("%+v %v", b, err)
	}
	c.board["render"] = obj{"format": "markdown"}
	if b, err := c.remote(RemoteOptions{}).Board(t.Context(), boardID); err != nil || b.Render.Format != FormatMarkdown || b.Render.Previews != 0 {
		t.Errorf("%+v %v", b, err)
	}
}

func TestRenderSettings(t *testing.T) {
	for _, c := range []Render{
		{Format: "html"}, {Previews: 6}, {Previews: -1}, {PreviewImages: "x"}, {Polls: "x"}, {Vote: "off"},
		{Reactions: []string{""}}, {Reactions: []string{strings.Repeat("x", 65)}}, {Reactions: make([]string, 101)},
	} {
		if err := c.normalize(); err == nil {
			t.Errorf("%+v", c)
		}
	}
}

func TestRemotePresenceList(t *testing.T) {
	c := serveControl(t)
	if b, err := c.remote(RemoteOptions{}).Board(t.Context(), boardID); err != nil || b.Presence.List != PresenceListOff {
		t.Error(b, err) // of a control plane that has none
	}
	c.board["presenceList"], c.board["features"] = "optional", obj{}
	if b, err := c.remote(RemoteOptions{}).Board(t.Context(), boardID); err != nil || b.Presence.List != PresenceListOptional || !b.Features.Presence {
		t.Error(b, err)
	}
	c.board["presenceList"] = "sometimes"
	if _, err := c.remote(RemoteOptions{}).Board(t.Context(), boardID); err == nil {
		t.Error("a list there is none of")
	}
}
