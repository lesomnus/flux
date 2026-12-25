package api

import (
	"bufio"
	"net"
	"net/http"
	"sync"
	"time"
)

// maxFlush is about how much goes to the kernel in one call.
const maxFlush = 64 << 10

// wire is the connection under a WebSocket. The library can only watch a write by a
// context, which costs two timers for each frame; here the connection has a deadline.
// And it makes a system call for each frame, where this one takes several at once.
type wire struct {
	net.Conn

	mu   sync.Mutex // of the writer against the pings
	held bool
	buf  []byte
}

func (w *wire) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.held {
		w.buf = append(w.buf, p...)
		return len(p), nil
	}
	return w.write(p)
}

func (w *wire) write(p []byte) (int, error) {
	if err := w.SetWriteDeadline(time.Now().Add(writeTimeout)); err != nil {
		return 0, err
	}
	return w.Conn.Write(p)
}

// together writes what f does in one call.
func (w *wire) together(f func() error) error {
	w.mu.Lock()
	w.held = true
	w.mu.Unlock()
	err := f()
	w.mu.Lock()
	defer w.mu.Unlock()
	w.held = false
	if err == nil {
		_, err = w.write(w.buf)
	}
	w.buf = nil // most sockets are quiet most of the time
	return err
}

// wired hands the connection over to the library as a wire.
type wired struct {
	http.ResponseWriter
	wire *wire
}

func (w *wired) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err != nil {
		return nil, nil, err
	}
	w.wire = &wire{Conn: conn}
	rw.Writer.Reset(w.wire)
	return w.wire, rw, nil
}
