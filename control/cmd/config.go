package cmd

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strings"
	"time"

	"github.com/lesomnus/flob"
	"github.com/lesomnus/xli/cfg/ref"

	"github.com/lesomnus/payday/config"
)

// Name is what the app is called: its command line, its configuration file and
// the prefix of its environment (`FLUX_DB_DSN`).
const Name = "flux"

// Config is what a deployment says. `flux.yaml` explains the blocks.
type Config struct {
	Server config.ServerConfig `yaml:"server"`
	Db     config.DbConfig     `yaml:"db"`
	Otel   config.OtelConfig   `yaml:"otel"`
	Watch  config.WatchConfig  `yaml:"watch"`
	Spin   config.SpinConfig   `yaml:"spin"`

	Audit  config.AuditConfig  `yaml:"audit"`
	Assets config.AssetsConfig `yaml:"assets"`

	Client config.ClientConfig `yaml:"client"`

	Directory DirectoryConfig `yaml:"directory"`
	Roster    RosterConfig    `yaml:"roster"`
	Console   ConsoleConfig   `yaml:"console"`
	Billing   BillingConfig   `yaml:"billing"`

	// AuthPlain believes whatever a caller says of themselves and asks nobody
	// what they may do. For a checkout with no roster beside it.
	AuthPlain bool `yaml:"auth_plain"`

	AssetStores flob.Stores `yaml:"-"`
}

// PlainStaysHere refuses auth_plain on an address that another machine reaches, since
// there everybody is who they say. The directory's listener is not looked at: it asks
// for its token either way.
func (c Config) PlainStaysHere() error {
	at := map[string]string{"server.addr": c.Server.ListenAddr()}
	if c.Server.Http.Serves() {
		at["server.http.addr"] = c.Server.Http.Addr
	}
	for name, addr := range at {
		host, _, err := net.SplitHostPort(addr)
		if err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
		if ip, err := netip.ParseAddr(host); host != "localhost" && (err != nil || !ip.Unmap().IsLoopback()) {
			return fmt.Errorf("auth_plain believes whoever calls, and %s is %q: it is for 127.0.0.1, [::1] and localhost alone; fill `roster` in", name, addr)
		}
	}

	return nil
}

// DirectoryConfig is the listener the message server asks.
type DirectoryConfig struct {
	// Addr is where it listens; empty is no listener.
	Addr string           `yaml:"addr"`
	Tls  config.TlsConfig `yaml:"tls"`

	// Tokens are the bearer tokens it answers to, each of 32 characters or
	// more. Several, so that one can be replaced: add the new, move the message
	// server, take the old out.
	Tokens []ref.String `yaml:"tokens"`

	Timeout time.Duration `yaml:"timeout"`
}

// minToken is long enough that a directory token is not one somebody typed.
const minToken = 32

func (c DirectoryConfig) tokens() ([]string, error) {
	if len(c.Tokens) == 0 {
		return nil, errors.New("directory.tokens: at least one, since what the listener answers is every tenant's secrets")
	}

	vs := make([]string, len(c.Tokens))
	for i, t := range c.Tokens {
		v, err := t.Value()
		if err != nil {
			return nil, fmt.Errorf("directory.tokens[%d]: %w", i, err)
		}
		v = strings.TrimSpace(v)
		if len(v) < minToken {
			return nil, fmt.Errorf("directory.tokens[%d]: shorter than %d characters", i, minToken)
		}
		vs[i] = v
	}

	return vs, nil
}

// RosterConfig is who signs people in: a roster, and the issuer in front of it.
type RosterConfig struct {
	// Addr is roster's data plane, host:port of its gRPC listener. Empty is no
	// roster, and then nobody can sign in.
	Addr     string `yaml:"addr"`
	Insecure bool   `yaml:"insecure"`
	// Ca is the PEM of the roots to trust in place of the system's.
	Ca ref.String `yaml:"ca"`
	// Key is flux's deployment key there (`rk_`).
	Key ref.String `yaml:"key"`

	// Operator is the tenant, by its alias or identifier at roster, whose people
	// run this deployment: what a role gives them, they have over every tenant.
	Operator string `yaml:"operator"`

	Issuer       string     `yaml:"issuer"`
	ClientId     string     `yaml:"client_id"`
	ClientSecret ref.String `yaml:"client_secret"`

	// Origin is how a browser reaches a tenant's pages, `{name}` standing for the
	// hostname roster has for the tenant: `https://{name}`. A port goes after it.
	Origin string `yaml:"origin"`

	// Lifetime and Idle are how long somebody stays signed in.
	Lifetime time.Duration `yaml:"lifetime"`
	Idle     time.Duration `yaml:"idle"`
}

func (c RosterConfig) origin(host string) string {
	return strings.ReplaceAll(c.Origin, "{name}", host)
}

func (c RosterConfig) validate() error {
	if !strings.Contains(c.Origin, "{name}") {
		return errors.New("roster.origin: has to say where the hostname goes: https://{name}")
	}
	if u, err := url.Parse(c.origin("tenant.test")); err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") {
		return fmt.Errorf("roster.origin: %q makes no origin", c.Origin)
	}
	if c.Issuer == "" || c.ClientId == "" {
		return errors.New("roster.issuer and roster.client_id: who signs people in, and what flux is to it")
	}

	return nil
}
