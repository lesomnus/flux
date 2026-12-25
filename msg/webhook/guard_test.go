package webhook

import (
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"

	"github.com/lesomnus/flux/msg/store"
)

func TestPublic(t *testing.T) {
	for _, a := range []string{
		"127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "0.1.2.3",
		"224.0.0.1", "255.255.255.255", "198.18.0.1", "::1", "::", "fe80::1", "fd00::1", "ff02::1",
		"::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:a00:1::", "2001::1", "::10.0.0.1",
		"168.63.129.16", "::ffff:168.63.129.16",
	} {
		if public(netip.MustParseAddr(a)) {
			t.Errorf("%s is public", a)
		}
	}
	for _, a := range []string{"8.8.8.8", "1.1.1.1", "2606:4700::1111", "::ffff:8.8.8.8"} {
		if !public(netip.MustParseAddr(a)) {
			t.Errorf("%s is not public", a)
		}
	}
}

func TestCheckURL(t *testing.T) {
	s := New(Config{})
	for _, u := range []string{
		"", "x", "http://example.com", "ftp://example.com", "https://", "https://u:p@example.com", "https://127.0.0.1/x",
		"https://[::1]/", "https://169.254.169.254/latest", "https://example.com/" + strings.Repeat("x", 2000),
	} {
		if s.CheckURL(u) == nil {
			t.Errorf("%q is good", u)
		}
	}
	if err := s.CheckURL("https://example.com:8443/hook?x=1"); err != nil {
		t.Error(err)
	}
	if err := New(Config{Private: true}).CheckURL("http://127.0.0.1:1/x"); err != nil {
		t.Error(err)
	}
}

// A name is no way around: what counts is the address connected to.
func TestGuard(t *testing.T) {
	called := false
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }))
	defer srv.Close()
	for _, u := range []string{srv.URL, strings.Replace(srv.URL, "127.0.0.1", "localhost", 1)} {
		o := New(Config{}).post(t.Context(), "t", &store.Webhook{URL: u}, &store.Delivery{Data: []byte(`{}`)})
		if o.OK || o.Error != errInside.Error() || called {
			t.Errorf("%s: %+v", u, o)
		}
	}
	if o := New(Config{Private: true}).post(t.Context(), "t", &store.Webhook{URL: srv.URL}, &store.Delivery{Data: []byte(`{}`)}); !o.OK || !called {
		t.Errorf("%+v", o)
	}
}

// What is let through is an address as well, whatever the name, and nothing beside it.
func TestAllowed(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer srv.Close()
	named := strings.Replace(srv.URL, "127.0.0.1", "localhost", 1)
	for _, c := range []struct {
		allow, url string
		ok         bool
	}{
		{"127.0.0.1/32", srv.URL, true},
		{"10.0.0.0/8, 127.0.0.0/8,::1/128", named, true},
		{"10.0.0.0/8", srv.URL, false},
		{"127.0.0.2/32,10.0.0.0/8", named, false},
	} {
		allow, err := ParseAllowed(c.allow)
		if err != nil {
			t.Fatal(err)
		}
		s := New(Config{Allow: allow})
		if o := s.post(t.Context(), "t", &store.Webhook{URL: c.url}, &store.Delivery{Data: []byte(`{}`)}); o.OK != c.ok || !c.ok && o.Error != errInside.Error() {
			t.Errorf("%s to %s: %+v", c.allow, c.url, o)
		}
		if _, err := s.PostForm(t.Context(), c.url, nil); (err == nil) != c.ok {
			t.Errorf("%s to %s: %v", c.allow, c.url, err)
		}
	}

	allow, _ := ParseAllowed("10.43.0.0/16,fd00:1::/32")
	for a, ok := range map[string]bool{
		"10.43.1.2": true, "::ffff:10.43.1.2": true, "fd00:1::7": true, "8.8.8.8": true,
		"10.44.0.1": false, "169.254.169.254": false, "127.0.0.1": false, "fd00:2::7": false, "64:ff9b::a2b:102": false,
	} {
		if allow.takes(netip.MustParseAddr(a)) != ok {
			t.Errorf("%s: %v", a, !ok)
		}
	}
	s := New(Config{Allow: allow})
	for u, ok := range map[string]bool{
		"https://10.43.1.2/x": true, "https://10.44.1.2/x": false,
		"http://10.43.1.2/x": false, // https all the same
	} {
		if err := s.CheckURL(u); (err == nil) != ok {
			t.Errorf("%s: %v", u, err)
		}
	}
	for _, bad := range []string{"10.0.0.1", "10.0.0.1/8", ".example.com", "10.0.0.0/33"} {
		if _, err := ParseAllowed(bad); err == nil {
			t.Errorf("%s is taken", bad)
		}
	}
}

func TestRedirectIsNotFollowed(t *testing.T) {
	srv := httptest.NewServer(http.RedirectHandler("http://127.0.0.1:1/", http.StatusFound))
	defer srv.Close()
	o := New(Config{Private: true}).post(t.Context(), "t", &store.Webhook{URL: srv.URL}, &store.Delivery{Data: []byte(`{}`)})
	if o.OK || o.Status != 302 {
		t.Errorf("%+v", o)
	}
}

func TestAskIsGuarded(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte(`{}`)) }))
	defer srv.Close()
	guarded, open := New(Config{}), New(Config{Private: true})
	if _, err := guarded.Ask(t.Context(), srv.URL, "s", "t", "b", "r", nil); err == nil || err.Error() != errInside.Error() {
		t.Error(err)
	}
	if _, err := guarded.PostForm(t.Context(), srv.URL, nil); err == nil || err.Error() != errInside.Error() {
		t.Error(err)
	}
	if got, err := open.Ask(t.Context(), srv.URL, "s", "t", "b", "r", nil); err != nil || string(got) != `{}` {
		t.Error(string(got), err)
	}
	long := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.Write(make([]byte, maxVerdict+1)) }))
	defer long.Close()
	if _, err := open.Ask(t.Context(), long.URL, "s", "t", "b", "r", nil); err == nil {
		t.Error("read an answer without end")
	}
}
