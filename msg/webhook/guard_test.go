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
