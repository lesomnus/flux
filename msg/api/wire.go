package api

import (
	"bufio"
	"net"
	"net/http"
	"time"
)

// wire is the connection under a WebSocket. The library can only watch a write by a
// context, which costs two timers for each frame; here the connection has a deadline.
type wire struct{ net.Conn }

func (w *wire) Write(p []byte) (int, error) {
	if err := w.SetWriteDeadline(time.Now().Add(writeTimeout)); err != nil {
		return 0, err
	}
	return w.Conn.Write(p)
}

// wired hands the connection over to the library as a wire.
type wired struct{ http.ResponseWriter }

func (w wired) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err != nil {
		return nil, nil, err
	}
	out := &wire{conn}
	rw.Writer.Reset(out)
	return out, rw, nil
}
