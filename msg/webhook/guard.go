package webhook

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"syscall"
)

const maxURL = 2000

// inside are addresses that no customer's endpoint has, next to those that
// [netip.Addr] knows of. Those of IPv6 that carry one of IPv4 are among them.
var inside = func() (ps []netip.Prefix) {
	for _, s := range []string{
		"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "198.18.0.0/15",
		"198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4",
		"168.63.129.16/32", // what a machine at Azure asks about itself
		"2001::/23", "2001:db8::/32", "2002::/16",
	} {
		ps = append(ps, netip.MustParsePrefix(s))
	}
	return ps
}()

var global6 = netip.MustParsePrefix("2000::/3")

// public reports whether the address is one of the internet.
func public(a netip.Addr) bool {
	a = a.Unmap()
	if !a.IsValid() || !a.IsGlobalUnicast() || a.IsPrivate() || a.Is6() && !global6.Contains(a) {
		return false
	}
	for _, p := range inside {
		if p.Contains(a) {
			return false
		}
	}
	return true
}

var errInside = errors.New("the address is not on the internet")

// Allowed are ranges that are let through though they are not on the internet.
type Allowed []netip.Prefix

// ParseAllowed reads ranges with commas between, such as 10.0.12.7/32,10.43.0.0/16.
func ParseAllowed(s string) (Allowed, error) {
	var as Allowed
	for _, v := range strings.Split(s, ",") {
		if v = strings.TrimSpace(v); v == "" {
			continue
		}
		p, err := netip.ParsePrefix(v)
		if err != nil {
			return nil, fmt.Errorf("%q is not a range such as 10.0.12.7/32", v)
		}
		// One that says more than it means is likely a mistake.
		if p != p.Masked() {
			return nil, fmt.Errorf("%s: the range is %s, or %s for the one address", v, p.Masked(), netip.PrefixFrom(p.Addr(), p.Addr().BitLen()))
		}
		as = append(as, p)
	}
	return as, nil
}

func (as Allowed) takes(a netip.Addr) bool {
	if public(a) {
		return true
	}
	a = a.Unmap().WithZone("")
	return slices.ContainsFunc(as, func(p netip.Prefix) bool { return p.Contains(a) })
}

// guard is asked with the address that is about to be connected to, after the name
// was resolved, so there is no moment for the name to mean something else.
func (as Allowed) guard(_, address string, _ syscall.RawConn) error {
	ap, err := netip.ParseAddrPort(address)
	if err != nil || !as.takes(ap.Addr()) {
		return errInside
	}
	return nil
}

// CheckURL says what is wrong with the URL of an endpoint. A name is not resolved
// here; that is for every connection.
func (s *Sender) CheckURL(raw string) error {
	u, err := url.Parse(raw)
	switch {
	case err != nil || u.Hostname() == "" || len(raw) > maxURL:
		return errors.New("url is not a URL of 2000 bytes at most")
	case u.Scheme != "https" && !(s.private && u.Scheme == "http"):
		return errors.New("url must begin with https://")
	case u.User != nil:
		return errors.New("url must not have a user or a password")
	}
	if ip := net.ParseIP(u.Hostname()); ip != nil && !s.private {
		if a, _ := netip.AddrFromSlice(ip); !s.allow.takes(a) {
			return fmt.Errorf("url: %w", errInside)
		}
	}
	return nil
}
