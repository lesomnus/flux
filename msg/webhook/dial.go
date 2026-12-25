package webhook

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strings"
	"time"
)

// Dial connects to what customers and visitors name, and so only to addresses of the
// internet, as a [Sender] does. Private lets it connect anywhere, for tests.
func Dial(timeout time.Duration, private bool) func(ctx context.Context, network, address string) (net.Conn, error) {
	d := &net.Dialer{Timeout: timeout}
	if !private {
		d.Control = Allowed(nil).guard
	}
	return d.DialContext
}

// Inside reports whether [Dial] failed since the address is not one of the internet.
func Inside(err error) bool { return errors.Is(err, errInside) }

// PublicHost reports whether a host might be one of the internet, for a URL that others
// than flux will ask. Names are not resolved: one may still lead anywhere.
func PublicHost(host string) bool {
	if a, err := netip.ParseAddr(host); err == nil {
		return public(a)
	}
	host = strings.TrimSuffix(host, ".")
	last := host[strings.LastIndexByte(host, '.')+1:]
	// A browser takes 2130706433 and 0x7f.1 for addresses.
	return len(last) < len(host) && last != "" && (last[0] < '0' || last[0] > '9')
}
