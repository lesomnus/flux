package cmd

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"strings"

	"github.com/lesomnus/payday/version"
	"github.com/lesomnus/payday/web"

	"github.com/lesomnus/flux/control/page"
)

// ConsoleConfig is the console, the pages people work in, and what it is told.
type ConsoleConfig struct {
	// Dir is where `npm run build` of console/ left its files. Empty is a page
	// that says there is no console here.
	Dir string `yaml:"dir"`
	// MessageServer is how a browser reaches the message server, whose
	// administration the console calls: an origin, and a path when it is under
	// one. Empty is a console with boards and keys alone.
	MessageServer string `yaml:"message_server"`
	// Roster is where people and their roles are managed, which the console links
	// to. `{tenant}` stands for the alias of the tenant.
	Roster string `yaml:"roster"`
	// Files are the origins that files of messages come from, as a browser sees them,
	// so that the page may show pictures: what the message server has as
	// FLUX_FILES_URL, and its bucket if it has one. That of MessageServer is among
	// them already. Links to files work without.
	Files []string `yaml:"files"`
}

// consoleInfo is `/console.json`: what the page needs before anybody signs in,
// so nothing in it is a secret.
type consoleInfo struct {
	MessageServer string `json:"messageServer"`
	Roster        string `json:"roster"`
	Version       string `json:"version"`
	// SignIn is whether there is anybody to sign in with.
	SignIn bool   `json:"signIn"`
	Issuer string `json:"issuer"`
	// Directory is whether the message server can ask this process, without which
	// a staff pass is good for nothing.
	Directory bool `json:"directory"`
	// Billing is whether tenants are billed, by levyan.
	Billing bool `json:"billing"`
}

func webUrl(name, v string) (*url.URL, error) {
	u, err := url.Parse(v)
	if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") || strings.ContainsAny(v, ";, '\"") {
		return nil, fmt.Errorf("%s: %q is no address of a web server", name, v)
	}

	return u, nil
}

// console serves the page and what it is told.
func console(c Config) (pages, info http.Handler, err error) {
	connect := "'self'"
	socket := ""
	if v := c.Console.MessageServer; v != "" {
		u, err := webUrl("console.message_server", v)
		if err != nil {
			return nil, nil, err
		}
		if u.RawQuery != "" || u.Fragment != "" {
			return nil, nil, errors.New("console.message_server: a query or a fragment in it")
		}
		connect += " " + u.Scheme + "://" + u.Host
		// A chat that is tried here has a socket, which the origin of http does not allow.
		socket = " " + strings.Replace(u.Scheme, "http", "ws", 1) + "://" + u.Host
	}
	if v := c.Console.Roster; v != "" {
		if _, err := webUrl("console.roster", strings.ReplaceAll(v, "{tenant}", "tenant")); err != nil {
			return nil, nil, err
		}
	}

	images := strings.TrimPrefix(connect, "'self'")
	for _, v := range c.Console.Files {
		u, err := webUrl("console.files", v)
		if err != nil {
			return nil, nil, err
		}
		images += " " + u.Scheme + "://" + u.Host
	}

	body, err := json.Marshal(consoleInfo{
		MessageServer: strings.TrimRight(c.Console.MessageServer, "/"),
		Roster:        c.Console.Roster,
		Version:       version.Get().Short(),
		SignIn:        c.Roster.Addr != "",
		Issuer:        c.Roster.Issuer,
		Directory:     c.Directory.Addr != "",
		Billing:       c.Billing.Levyan.Addr != "",
	})
	if err != nil {
		return nil, nil, err
	}
	info = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = w.Write(body)
	})

	files := fs.FS(page.Files)
	if c.Console.Dir != "" {
		files = os.DirFS(c.Console.Dir)
	}
	// Styles of attributes are set by script, which a policy does not look at. No
	// `form-action`: signing out is a form whose answer goes on to the issuer.
	policy := "default-src 'self'; connect-src " + connect + socket + "; img-src 'self' data: blob:" + images + "; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
	next := web.Page(files)
	pages = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", policy)
		h.Set("Referrer-Policy", "same-origin")
		h.Set("X-Content-Type-Options", "nosniff")
		if strings.HasPrefix(r.URL.Path, "/flux-elements.") {
			// The script of a snippet loads the files next to it as modules, which a
			// browser gives to the page of another site only with this.
			h.Set("Access-Control-Allow-Origin", "*")
		}
		next.ServeHTTP(w, r)
	})

	return pages, info, nil
}
