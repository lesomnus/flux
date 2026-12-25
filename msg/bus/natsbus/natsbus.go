// Package natsbus joins the servers of a deployment over NATS Core.
//
// A process subscribes to the rooms it has sockets for and to nothing else.
// Nothing is kept: what is published while a process is away from NATS is lost to
// it, and what the bus promises instead is to say so, see [bus.Bus.OnGap].
package natsbus

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"sync/atomic"
	"time"

	"github.com/nats-io/nats.go"

	"github.com/lesomnus/flux/msg/bus"
)

const (
	// gapSubject is where a process that was away says so, since the others did not
	// hear what it published meanwhile. It has fewer parts than any room.
	gapSubject = "flux.gap"

	// What may wait for the handlers of one room. They only fill queues of sockets,
	// so this is reached when the process gets no CPU.
	maxWaitingMsgs  = 8192
	maxWaitingBytes = 16 << 20

	// A connection that went silent is given up after three of these.
	pingInterval = 10 * time.Second
	// writeTimeout bounds how long a NATS server that does not read holds up
	// whoever publishes or subscribes.
	writeTimeout = 2 * time.Second
	flushTimeout = 2 * time.Second
)

type Options struct {
	// URL is one server or several, separated by commas. It may carry a user and a
	// password, or a token.
	URL string
	// CredsFile is the path of a NATS credentials file (JWT and seed). Optional.
	CredsFile string
	Log       *slog.Logger
}

// Bus is a [bus.Bus] over a NATS connection. What a process publishes reaches its
// own subscriptions directly, so they hear it with NATS down as well.
type Bus struct {
	nc    *nats.Conn
	local *bus.Local
	log   *slog.Logger
	gap   atomic.Pointer[func(string)]

	// away is why NATS was not reached the last time, and empty while it is there. It is
	// of the goroutine that calls the handlers of the connection.
	away string
}

var _ bus.Bus = (*Bus)(nil)

// Connect fails for options that cannot be right. When NATS is not there, or does not let
// it in, that is logged and tried again for as long as it takes, now as later on.
func Connect(o Options) (*Bus, error) {
	if o.URL == "" {
		return nil, errors.New("natsbus: no URL")
	}
	b := &Bus{local: bus.NewLocal(), log: o.Log}
	if b.log == nil {
		b.log = slog.Default()
	}
	opts := []nats.Option{
		nats.Name("flux"),
		nats.NoEcho(),
		nats.RetryOnFailedConnect(true),
		nats.MaxReconnects(-1),
		nats.IgnoreAuthErrorAbort(),
		nats.ReconnectWait(time.Second),
		nats.ReconnectJitter(500*time.Millisecond, 500*time.Millisecond),
		// Nothing is held back for later: it would be mostly old presence, and the
		// gap signal makes up for the events.
		nats.ReconnectBufSize(-1),
		nats.PingInterval(pingInterval),
		nats.MaxPingsOutstanding(2),
		nats.FlusherTimeout(writeTimeout),
		nats.DisconnectErrHandler(func(_ *nats.Conn, err error) {
			b.log.Warn("NATS connection lost", "error", err)
		}),
		nats.ConnectHandler(func(nc *nats.Conn) {
			if b.away != "" { // others spoke meanwhile, and so did this one
				b.reconnected(nc)
			}
		}),
		nats.ReconnectErrHandler(func(_ *nats.Conn, err error) {
			if err != nil && err.Error() != b.away {
				b.away = err.Error()
				b.log.Warn("NATS is not reached, trying again; other servers do not hear this one", "error", err)
			}
		}),
		nats.ReconnectHandler(b.reconnected),
		nats.ErrorHandler(b.failed),
	}
	if o.CredsFile != "" {
		opts = append(opts, nats.UserCredentials(o.CredsFile))
	}
	nc, err := nats.Connect(o.URL, opts...)
	if err != nil {
		// Such an error has the URL in it, with the password.
		if e := (*url.Error)(nil); errors.As(err, &e) {
			err = errors.New("the URL cannot be read")
		}
		return nil, fmt.Errorf("natsbus: %w", err)
	}
	b.nc = nc
	if _, err := nc.Subscribe(gapSubject, func(*nats.Msg) { b.missed("") }); err != nil {
		nc.Close()
		return nil, fmt.Errorf("natsbus: %w", err)
	}
	return b, nil
}

func (b *Bus) missed(subject string) {
	if h := b.gap.Load(); h != nil {
		(*h)(subject)
	}
}

func (b *Bus) reconnected(nc *nats.Conn) {
	b.away = ""
	b.log.Info("NATS connection is back", "server", nc.ConnectedUrlRedacted())
	// The subscriptions were sent again just now. What is published before the server
	// has them is missed, so it is the state after that which has to be looked up.
	if err := nc.FlushTimeout(flushTimeout); err != nil {
		b.log.Warn("NATS flush", "error", err)
	}
	if err := nc.Publish(gapSubject, nil); err != nil {
		b.log.Warn("gap not published", "error", err)
	}
	b.missed("")
}

func (b *Bus) failed(_ *nats.Conn, sub *nats.Subscription, err error) {
	if sub == nil {
		b.log.Warn("NATS", "error", err)
		return
	}
	b.log.Warn("NATS subscription", "subject", sub.Subject, "error", err)
	if !errors.Is(err, nats.ErrSlowConsumer) {
		return
	}
	if sub.Subject == gapSubject {
		b.missed("")
	} else {
		b.missed(sub.Subject)
	}
}

// Publish does not wait for NATS: it is written out by another goroutine.
func (b *Bus) Publish(ctx context.Context, subject string, payload []byte) error {
	if err := b.local.Publish(ctx, subject, payload); err != nil {
		return err
	}
	if err := b.nc.Publish(subject, payload); err != nil {
		if errors.Is(err, nats.ErrReconnectBufExceeded) {
			return fmt.Errorf("natsbus: %w", nats.ErrDisconnected)
		}
		return fmt.Errorf("natsbus: %w", err)
	}
	return nil
}

type subscription struct {
	remote *nats.Subscription
	local  bus.Subscription
}

// Subscribe does not wait for NATS either, see [Bus.Flush]. Each subscription costs
// a goroutine.
func (b *Bus) Subscribe(subject string, h func([]byte)) (bus.Subscription, error) {
	remote, err := b.nc.Subscribe(subject, func(m *nats.Msg) { h(m.Data) })
	if err != nil {
		return nil, fmt.Errorf("natsbus: %w", err)
	}
	if err := remote.SetPendingLimits(maxWaitingMsgs, maxWaitingBytes); err != nil {
		b.log.Warn("NATS pending limits", "error", err)
	}
	local, err := b.local.Subscribe(subject, h)
	if err != nil {
		return nil, errors.Join(err, remote.Unsubscribe())
	}
	return &subscription{remote, local}, nil
}

func (s *subscription) Unsubscribe() error {
	return errors.Join(s.local.Unsubscribe(), s.remote.Unsubscribe())
}

func (b *Bus) Flush(ctx context.Context) error {
	if !b.nc.IsConnected() {
		return nil // a gap is told of when it is back
	}
	ctx, cancel := context.WithTimeout(ctx, flushTimeout)
	defer cancel()
	return b.nc.FlushWithContext(ctx)
}

// Connected reports whether NATS is there now.
func (b *Bus) Connected() bool { return b.nc.IsConnected() }

// Kind names the bus in the stats.
func (b *Bus) Kind() string { return "nats" }

func (b *Bus) OnGap(h func(subject string)) { b.gap.Store(&h) }

// Close sends what is still in the buffer first.
func (b *Bus) Close() error {
	var err error
	if b.nc.IsConnected() {
		err = b.nc.FlushTimeout(flushTimeout)
	}
	b.nc.Close()
	return err
}
