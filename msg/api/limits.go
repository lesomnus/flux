package api

import (
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/lesomnus/flux/msg/ratelimit"
	"github.com/lesomnus/flux/msg/store"
)

// maxBuckets is how many keys each limiter remembers.
const maxBuckets = 100_000

// Limits are the rates that no board can know. The zero value limits nothing.
type Limits struct {
	// Sessions is of sessions opened, per client address.
	Sessions ratelimit.Rate
	// Sockets is of connections opened, per client address.
	Sockets ratelimit.Rate
	// Typing is of typing signals, per connection.
	Typing ratelimit.Rate
	// Searches is of searches, per participant, or per client address without one.
	Searches ratelimit.Rate
	// ClientIPHeader names the header in which the proxy in front tells the address
	// of the client. Empty takes the address of the connection.
	ClientIPHeader string
}

type limiters struct {
	participants *ratelimit.Limiter[participantKey]
	rooms        *ratelimit.Limiter[store.RoomKey]
	sessions     *ratelimit.Limiter[netip.Prefix]
	sockets      *ratelimit.Limiter[netip.Prefix]
	reports      *ratelimit.Limiter[participantKey]
	repeats      *ratelimit.Limiter[repeatKey]
	searches     *ratelimit.Limiter[participantKey]
	searchers    *ratelimit.Limiter[netip.Prefix]
	files        *ratelimit.Limiter[participantKey]
	slow         *ratelimit.Limiter[slowKey]
	daily        dailyCount
	floods       floods
	changes      *ratelimit.Limiter[participantKey]

	hintProxy sync.Once
}

type participantKey struct{ tenant, board, id string }

func newLimiters() *limiters {
	return &limiters{
		participants: ratelimit.New[participantKey](maxBuckets),
		rooms:        ratelimit.New[store.RoomKey](maxBuckets),
		sessions:     ratelimit.New[netip.Prefix](maxBuckets),
		sockets:      ratelimit.New[netip.Prefix](maxBuckets),
		reports:      ratelimit.New[participantKey](maxBuckets),
		repeats:      ratelimit.New[repeatKey](maxBuckets),
		searches:     ratelimit.New[participantKey](maxBuckets),
		searchers:    ratelimit.New[netip.Prefix](maxBuckets),
		files:        ratelimit.New[participantKey](maxBuckets),
		slow:         ratelimit.New[slowKey](maxBuckets),
		changes:      ratelimit.New[participantKey](maxBuckets),
	}
}

func limited(what string, wait time.Duration) error {
	return &apiError{
		Code: "rate_limited", Message: what,
		RetryAfter: int((wait + time.Second - 1) / time.Second),
	}
}

// limitSend takes a token of the participant and one of the room. On a board that is
// restricted there are none.
func (s *Server) limitSend(q *request, typ string) error {
	if err := refuseRestricted(q.board, typ); err != nil {
		s.metrics.refused.Inc("restricted")
		return err
	}
	limits := &q.board.Limits
	who := participantKey{q.key.Tenant, q.key.Board, q.participant().ID}
	if wait, ok := s.limits.participants.Allow(who, limits.Participant); !ok {
		s.metrics.refused.Inc("participant")
		return limited("you are sending too fast", wait)
	}
	// Taking things back must work in a room that is being flooded.
	if typ == store.TypeRedaction {
		return nil
	}
	if wait, ok := s.limits.rooms.Allow(q.key, limits.Room); !ok {
		s.metrics.refused.Inc("room")
		return limited("the room is too busy", wait)
	}
	return nil
}

func (s *Server) limitAddress(l *ratelimit.Limiter[netip.Prefix], rate ratelimit.Rate, r *http.Request) error {
	if rate.Unlimited() {
		return nil
	}
	if s.Limits.ClientIPHeader == "" && r.Header.Get("X-Forwarded-For") != "" {
		s.limits.hintProxy.Do(func() {
			s.Log.Warn("requests come through a proxy and no client IP header is set: every client behind it shares one rate limit")
		})
	}
	if wait, ok := l.Allow(clientNet(r, s.Limits.ClientIPHeader), rate); !ok {
		which := "sessions"
		switch l {
		case s.limits.sockets:
			which = "sockets"
		case s.limits.searchers:
			which = "search"
		}
		s.metrics.refused.Inc(which)
		return limited("too many from your address", wait)
	}
	return nil
}

// clientNet is the address of the client, or its /64 for IPv6, which is what one
// subscriber gets. Of a list in the header the last is taken: the one that the
// nearest proxy wrote, where those before it are whatever the client claimed.
func clientNet(r *http.Request, header string) netip.Prefix {
	addr := parseAddr(r.RemoteAddr)
	if header != "" {
		if vs := r.Header.Values(header); len(vs) > 0 {
			last := vs[len(vs)-1]
			if a := parseAddr(strings.TrimSpace(last[strings.LastIndexByte(last, ',')+1:])); a.IsValid() {
				addr = a
			}
		}
	}
	bits := 32
	if addr.Is6() {
		bits = 64
	}
	p, _ := addr.Prefix(bits) // of no address it is the zero Prefix, a key as well
	return p
}

func parseAddr(s string) netip.Addr {
	a, err := netip.ParseAddr(s)
	if err != nil {
		ap, _ := netip.ParseAddrPort(s)
		a = ap.Addr()
	}
	return a.Unmap().WithZone("")
}

// retryAfter is the header of an answer that says when to try again.
func retryAfter(h http.Header, e *apiError) {
	if e.RetryAfter > 0 {
		h.Set("Retry-After", strconv.Itoa(e.RetryAfter))
	}
}
