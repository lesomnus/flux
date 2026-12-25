package cmd

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/lesomnus/otx/log"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"

	"github.com/lesomnus/payday/auth"
	"github.com/lesomnus/payday/auth/authoidc"
	"github.com/lesomnus/payday/auth/authsession"
	"github.com/lesomnus/payday/frame"
	"github.com/lesomnus/payday/pdid"
	"github.com/lesomnus/payday/pdpb"
	"github.com/lesomnus/payday/spin"

	"github.com/lesomnus/roster/person"
	"github.com/lesomnus/roster/reach"
	"github.com/lesomnus/roster/relying"
	"github.com/lesomnus/roster/rstr"
	"github.com/lesomnus/roster/standing"
	"github.com/lesomnus/roster/tenancy"

	app "github.com/lesomnus/flux/control"
)

const (
	// hostTtl is how long a hostname's tenant is believed, and hostRetry how
	// long "nobody's" is.
	hostTtl   = time.Minute
	hostRetry = 5 * time.Second
	// hostsMax bounds what made-up `Host` headers can make this keep.
	hostsMax = 4096
	// discoverEvery is how often the tenants flux is installed in are read.
	discoverEvery = time.Minute
)

// Roster is flux as an app of roster's: who somebody is, whether they still are,
// what they may do, and which tenants there are.
//
// It asks as one deployment key. Every question about somebody is asked in a
// tenant -- the hostname's, the session's or the frame's -- as the holder that
// tenant answers flux as, so roster answers about nobody else's people.
type Roster struct {
	conf   RosterConfig
	secure bool

	ungated  app.Server
	conn     *grpc.ClientConn
	key      string
	tenancy  *tenancy.Tenancy
	accounts *standing.Accounts
	holders  *reach.Holders
	people   *person.People
	sessions *authsession.Sessions
	client   *http.Client

	mu    sync.Mutex
	hosts map[string]host
	pages map[string]http.Handler
}

type host struct {
	tenant pdid.Id
	until  time.Time
}

// RosterOption is for a test.
type RosterOption func(*Roster)

// WithIssuerClient is the client the issuer is called with.
func WithIssuerClient(c *http.Client) RosterOption { return func(r *Roster) { r.client = c } }

// NewRoster dials roster; nothing is asked of it until somebody comes.
func NewRoster(c RosterConfig, ungated app.Server, opts ...RosterOption) (*Roster, error) {
	if err := c.validate(); err != nil {
		return nil, err
	}
	key, err := c.Key.Value()
	if err != nil {
		return nil, fmt.Errorf("roster.key: %w", err)
	}
	key = strings.TrimSpace(key)
	if !strings.HasPrefix(key, rstr.PrefixDeployment) {
		return nil, fmt.Errorf("roster.key: a deployment key (%s), since flux serves every tenant it is installed in", rstr.PrefixDeployment)
	}
	d := tenancy.Dialing{Insecure: c.Insecure}
	if ca, err := c.Ca.Value(); err != nil {
		return nil, fmt.Errorf("roster.ca: %w", err)
	} else if ca != "" {
		d.Ca = []byte(ca)
	}
	conn, err := tenancy.Dial(c.Addr, d)
	if err != nil {
		return nil, err
	}

	r := &Roster{
		conf: c, secure: strings.HasPrefix(c.Origin, "https://"),
		ungated: ungated, conn: conn, key: key,
		hosts: map[string]host{}, pages: map[string]http.Handler{},
	}
	for _, o := range opts {
		o(r)
	}

	so := []authsession.Option{}
	if !r.secure {
		so = append(so, authsession.Insecure())
	}
	if c.Lifetime > 0 {
		so = append(so, authsession.WithLifetime(c.Lifetime))
	}
	if c.Idle > 0 {
		so = append(so, authsession.WithIdle(c.Idle))
	}
	r.sessions = authsession.New(authsession.NewMemStore(), so...)

	if r.tenancy, err = tenancy.New(tenancy.Config{Conn: conn, Key: key}); err == nil {
		r.accounts, err = standing.New(standing.Config{Conn: conn, As: r.as})
	}
	if err == nil {
		r.holders, err = reach.New(reach.Config{Conn: conn, As: r.as})
	}
	if err == nil {
		r.people, err = person.New(person.Config{Conn: conn, As: r.as})
	}
	if err != nil {
		conn.Close()
		return nil, err
	}

	return r, nil
}

func (r *Roster) Close() error { return r.conn.Close() }

// Spin is what runs for as long as the server does.
func (r *Roster) Spin() []any {
	return []any{
		r.accounts.Follower("flux.roster-standing", nil),
		r.holders.Follower("flux.roster-reach"),
		spin.Called("flux.roster-tenants", spin.InEveryProcess(spin.Func(r.follow))),
	}
}

type atTenant struct{}

func at(ctx context.Context, tenant pdid.Id) context.Context {
	return context.WithValue(ctx, atTenant{}, tenant)
}

// as is the context a call of roster is made with: in the tenant the question is
// about, or, with none, as the key itself -- which may read the stream, whose
// hostname is whose, and nothing of anybody.
func (r *Roster) as(ctx context.Context) (context.Context, error) {
	if t, ok := ctx.Value(atTenant{}).(pdid.Id); ok {
		return r.tenancy.Roster(ctx, t)
	}

	return auth.BearerProvider(r.key).Provide(ctx), nil
}

// TenantOf is the tenant a name a request arrived at is for.
func (r *Roster) TenantOf(ctx context.Context, name string) (pdid.Id, error) {
	name = hostname(name)
	now := time.Now()

	r.mu.Lock()
	v, ok := r.hosts[name]
	r.mu.Unlock()
	if !ok || now.After(v.until) {
		as, err := r.as(context.WithoutCancel(ctx))
		if err != nil {
			return pdid.Nil, err
		}
		as, cancel := context.WithTimeout(as, tenancy.CallWait)
		defer cancel()

		res, err := rstr.NewFrontServiceClient(r.conn).WhoseHost(as, rstr.FrontWhoseHostRequest_builder{Host: name}.Build())
		switch status.Code(err) {
		case codes.OK:
			id, err := pdid.From(res.GetTenant())
			if err != nil {
				return pdid.Nil, err
			}
			v = host{id, now.Add(hostTtl)}
		case codes.NotFound, codes.InvalidArgument:
			v = host{pdid.Nil, now.Add(hostRetry)}
		default:
			return pdid.Nil, fmt.Errorf("whose host: %w: %w", auth.ErrUnavailable, err)
		}

		r.mu.Lock()
		if len(r.hosts) >= hostsMax {
			clear(r.hosts)
		}
		r.hosts[name] = v
		r.mu.Unlock()
	}
	if v.tenant == pdid.Nil {
		return pdid.Nil, tenancy.ErrNotServed
	}

	return v.tenant, nil
}

func hostname(v string) string {
	v = strings.ToLower(v)
	if i := strings.LastIndexByte(v, ':'); i >= 0 && !strings.HasSuffix(v, "]") {
		v = v[:i]
	}

	return strings.TrimSuffix(v, ".")
}

// SignIn is `/oidc/login`, `/oidc/callback` and `/oidc/logout`, at every
// tenant's name.
func (r *Roster) SignIn() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		tenant, err := r.TenantOf(req.Context(), req.Host)
		switch {
		case errors.Is(err, tenancy.ErrNotServed):
			http.Error(w, "nobody signs in at this name", http.StatusNotFound)
			return
		case err != nil:
			log.From(req.Context()).WarnContext(req.Context(), "sign-in: roster did not say whose name this is", slog.Any("err", err))
			http.Error(w, "signing in is not possible right now; try again", http.StatusServiceUnavailable)
			return
		}

		h, err := r.page(hostname(req.Host))
		if err != nil {
			log.From(req.Context()).ErrorContext(req.Context(), "sign-in: no page", slog.Any("err", err))
			http.Error(w, "signing in is not possible here", http.StatusInternalServerError)
			return
		}
		h.ServeHTTP(w, req.WithContext(at(req.Context(), tenant)))
	})
}

// page is the sign-in at one name. A name reaches here only once roster has said
// it is a tenant's, so there are as many as there are names.
func (r *Roster) page(name string) (http.Handler, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if h, ok := r.pages[name]; ok {
		return h, nil
	}

	opts := []authoidc.PageOption{authoidc.WithPageSession(r.signedIn)}
	if r.client != nil {
		opts = append(opts, authoidc.WithPageClient(r.client))
	}
	p, err := authoidc.NewPage(authoidc.PageConfig{
		Issuer:       r.conf.Issuer,
		ClientId:     r.conf.ClientId,
		ClientSecret: r.conf.ClientSecret,
		Origin:       r.conf.origin(name),
	}, r.sessions, opts...)
	if err != nil {
		return nil, err
	}
	mux := http.NewServeMux()
	p.Mount(mux)
	r.pages[name] = mux

	return mux, nil
}

// signedIn is a session for somebody the issuer signed in: of the tenant whose
// name they came to, and of no other.
func (r *Roster) signedIn(ctx context.Context, s authoidc.PageSignedIn) (authsession.Session, error) {
	tenant, ok := ctx.Value(atTenant{}).(pdid.Id)
	if !ok {
		return authsession.Session{}, errors.New("sign-in: in no tenant")
	}
	v, err := relying.Session(r.accounts)(ctx, s)
	if err != nil {
		return authsession.Session{}, err
	}
	if v.TenantId != tenant.String() {
		return authsession.Session{}, errors.New("sign-in: somebody of another tenant")
	}
	holder, err := pdid.Parse(v.Id)
	if err != nil {
		return authsession.Session{}, err
	}
	if err := r.known(ctx, tenant, holder); err != nil {
		return authsession.Session{}, err
	}

	return v, nil
}

// Auth is who a call is from: a staff key when it carries one, or the session of
// its cookie.
func (r *Roster) Auth() auth.Handler {
	return auth.Seq(auth.Bearer(auth.TokenStoreFunc(r.staffKey)), auth.HandlerFunc(r.session))
}

// session holds the session a cookie names to roster's word, asked in the
// session's own tenant.
func (r *Roster) session(ctx context.Context) (auth.Identity, error) {
	id, err := r.sessions.Handler().Handle(ctx)
	if err != nil {
		return id, err
	}
	tenant, err := pdid.Parse(id.TenantId)
	if err != nil {
		return auth.Identity{}, fmt.Errorf("%w: the session names no tenant", auth.ErrNoCredential)
	}

	found := auth.HandlerFunc(func(context.Context) (auth.Identity, error) { return id, nil })
	return relying.Held(found, r.accounts, r.sessions).Handle(at(ctx, tenant))
}

// staffKey reads a key somebody made at roster for flux (`rt_`), in the tenant
// whose name the call was made to: a key says nothing of its tenant, and roster
// answers for one only to the app in it.
func (r *Roster) staffKey(ctx context.Context, token string) (auth.Identity, error) {
	if !strings.HasPrefix(token, rstr.PrefixTenant) {
		return auth.Identity{}, auth.ErrUnknownToken
	}
	md, _ := metadata.FromIncomingContext(ctx)
	name := ""
	if vs := md.Get(":authority"); len(vs) > 0 {
		name = vs[0]
	}
	tenant, err := r.TenantOf(ctx, name)
	if errors.Is(err, tenancy.ErrNotServed) {
		return auth.Identity{}, fmt.Errorf("%w: called at %q, which is no tenant's name", auth.ErrUnknownToken, name)
	}
	if err != nil {
		return auth.Identity{}, err
	}

	ctx = at(ctx, tenant)
	as, err := r.as(ctx)
	if errors.Is(err, tenancy.ErrNotServed) {
		return auth.Identity{}, auth.ErrUnknownToken
	}
	if err != nil {
		return auth.Identity{}, fmt.Errorf("%w: %w", auth.ErrUnavailable, err)
	}
	id, err := auth.Remote(pdpb.NewTokenServiceClient(r.conn)).Lookup(as, token)
	if err != nil {
		return auth.Identity{}, err
	}
	if id.TenantId != tenant.String() {
		return auth.Identity{}, auth.ErrUnknownToken
	}
	holder, err := pdid.Parse(id.Id)
	if err != nil {
		return auth.Identity{}, auth.ErrUnknownToken
	}
	if err := r.known(ctx, tenant, holder); err != nil {
		return auth.Identity{}, fmt.Errorf("%w: %w", auth.ErrUnavailable, err)
	}

	return id, nil
}

// Policy is roster's word on what somebody may do.
func (r *Roster) Policy() *Policy { return &Policy{People: r} }

func (r *Roster) Covers(ctx context.Context, tenant, holder pdid.Id, method string) (bool, error) {
	err := r.holders.May(at(ctx, tenant), holder, method)
	if errors.Is(err, reach.ErrDenied) {
		return false, nil
	}

	return err == nil, err
}

func (r *Roster) Methods(ctx context.Context, tenant, holder pdid.Id) ([]string, error) {
	v, err := r.holders.Reach(at(ctx, tenant), holder)
	if errors.Is(err, reach.ErrNoPerson) {
		return nil, nil
	}

	return v.Everywhere, err
}

func (r *Roster) Operates(ctx context.Context, tenant pdid.Id) (bool, error) {
	if r.conf.Operator == "" {
		return false, nil
	}
	if r.conf.Operator == tenant.String() {
		return true, nil
	}
	v, err := r.served(ctx, tenant)
	if errors.Is(err, tenancy.ErrNotServed) {
		return false, nil
	}
	if err != nil {
		return false, status.Error(codes.Unavailable, "roster cannot be asked just now")
	}

	return v.Alias == r.conf.Operator, nil
}

func (r *Roster) served(ctx context.Context, tenant pdid.Id) (tenancy.Tenant, error) {
	vs, err := r.tenancy.Serves(ctx)
	if err != nil {
		return tenancy.Tenant{}, err
	}
	for _, v := range vs {
		if v.Id == tenant {
			return v, nil
		}
	}

	return tenancy.Tenant{}, tenancy.ErrNotServed
}

// follow keeps a row for each tenant flux is installed in. One that is not any
// more keeps its row and its boards: taking boards off a customer's pages is the
// operator's to do (`TenantService.Close`), and not a reading's.
func (r *Roster) follow(ctx context.Context) error {
	for {
		vs, err := r.tenancy.Serves(ctx)
		if err != nil && ctx.Err() == nil {
			log.From(ctx).WarnContext(ctx, "roster: could not read which tenants flux is installed in", slog.Any("err", err))
		}
		for _, v := range vs {
			if err := r.tenant(ctx, v); err != nil && ctx.Err() == nil {
				log.From(ctx).WarnContext(ctx, "roster: a tenant was not written down", slog.String("tenant", v.Id.String()), slog.Any("err", err))
			}
		}

		// Often until there is one, so that a deployment just put up is usable.
		d := discoverEvery
		if len(vs) == 0 {
			d = 2 * time.Second
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(d):
		}
	}
}

// tenant writes a tenant down under roster's identifier, once.
func (r *Roster) tenant(ctx context.Context, v tenancy.Tenant) error {
	// The deployment's own work, whoever's call brought it about.
	ctx = frame.Without(ctx)
	have := func() error {
		_, err := r.ungated.Tenant().Get(ctx, app.TenantGetById(v.Id.Bytes()))
		return err
	}
	err := have()
	if status.Code(err) != codes.NotFound {
		return err
	}

	return underAlias(v.Id, v.Alias, func(alias string) error {
		_, err := r.ungated.Tenant().Add(ctx, app.TenantAddRequest_builder{Id: v.Id.Bytes(), Alias: alias, Name: v.Alias}.Build())
		return err
	}, have)
}

// known writes somebody down, and their tenant, the first time they come. The
// name is roster's as it was then.
func (r *Roster) known(ctx context.Context, tenant, holder pdid.Id) error {
	own := frame.Without(ctx)
	have := func() error {
		_, err := r.ungated.Holder().Get(own, app.HolderGetById(holder.Bytes()))
		return err
	}
	err := have()
	if status.Code(err) != codes.NotFound {
		return err
	}

	t, err := r.served(ctx, tenant)
	if err != nil {
		return err
	}
	if err := r.tenant(ctx, t); err != nil {
		return err
	}
	p, err := r.people.Of(ctx, holder)
	if err != nil {
		return err
	}

	return underAlias(holder, p.Alias, func(alias string) error {
		_, err := r.ungated.Holder().Add(own, app.HolderAddRequest_builder{
			Id:     holder.Bytes(),
			Tenant: app.TenantRef_builder{Id: tenant.Bytes()}.Build(),
			Alias:  alias,
			Name:   p.Name,
		}.Build())
		return err
	}, have)
}

// underAlias adds a row under its alias, and under its alias and identifier when
// somebody else has the alias here: an alias can be let go of at roster and taken
// by another, and the row here goes on under it. A row two callers add at once is
// there for both.
func underAlias(id pdid.Id, alias string, add func(alias string) error, have func() error) error {
	if alias == "" {
		alias = id.String()
	}
	err := add(alias)
	if status.Code(err) != codes.AlreadyExists || have() == nil {
		if err != nil && have() == nil {
			return nil
		}
		return err
	}

	return add(alias + "-" + id.String()[24:])
}
