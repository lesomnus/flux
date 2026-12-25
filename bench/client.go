package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

// Client speaks docs/protocol.md. It shares no code with the server on purpose.
type Client struct {
	bases []string // servers of one deployment, taken in turns
	turn  atomic.Uint32
	board string
	http  *http.Client
}

func NewClient(urls, board string) *Client {
	var bases []string
	for u := range strings.SplitSeq(urls, ",") {
		bases = append(bases, strings.TrimRight(u, "/"))
	}
	return &Client{
		bases: bases, board: board,
		http: &http.Client{
			Timeout: 30 * time.Second,
			Transport: &http.Transport{
				DialContext:         (&net.Dialer{Timeout: 10 * time.Second}).DialContext,
				MaxIdleConns:        0,
				MaxIdleConnsPerHost: 4096,
				IdleConnTimeout:     90 * time.Second,
				DisableCompression:  true,
			},
		},
	}
}

func (c *Client) base() string {
	if len(c.bases) == 1 {
		return c.bases[0]
	}
	return c.bases[int(c.turn.Add(1))%len(c.bases)]
}

// codeError is an answer of the server that is not a success, by the code of the
// protocol, or what went wrong on the way, as "net:...".
type codeError struct{ code, detail string }

func (e *codeError) Error() string { return e.code + ": " + e.detail }

func codeOf(err error) string {
	var c *codeError
	if errors.As(err, &c) {
		return c.code
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "net:timeout"
	}
	return "net:other"
}

func (c *Client) call(ctx context.Context, method, path, token string, in any) ([]byte, error) {
	var body io.Reader
	if in != nil {
		raw, err := json.Marshal(in)
		if err != nil {
			return nil, err
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base()+path, body)
	if err != nil {
		return nil, err
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusOK {
		var e struct {
			Error struct{ Code, Message string }
		}
		if json.Unmarshal(raw, &e) != nil || e.Error.Code == "" {
			e.Error.Code = "http:" + strconv.Itoa(res.StatusCode)
		}
		return nil, &codeError{e.Error.Code, e.Error.Message}
	}
	return raw, nil
}

func (c *Client) Session(ctx context.Context, seed string) (token string, err error) {
	raw, err := c.call(ctx, "POST", "/v1/session", "", map[string]string{"board": c.board, "seed": seed})
	if err != nil {
		return "", err
	}
	var out struct {
		Token    string `json:"token"`
		CanWrite bool   `json:"can_write"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || out.Token == "" {
		return "", &codeError{"bad_answer", "no token in the session"}
	}
	return out.Token, nil
}

func (c *Client) room(room string) string {
	return "/v1/boards/" + url.PathEscape(c.board) + "/rooms/" + url.PathEscape(room)
}

type Draft struct {
	ID      string          `json:"id"`
	Type    string          `json:"type"`
	Body    string          `json:"body,omitempty"`
	Content json.RawMessage `json:"content,omitempty"`
	Target  string          `json:"target,omitempty"`
	Key     string          `json:"key,omitempty"`
}

func message(body string) *Draft { return &Draft{ID: uuid7(), Type: "m.message", Body: body} }

// Post sends an event over HTTP and returns its seq.
func (c *Client) Post(ctx context.Context, token, room string, d *Draft) (int64, error) {
	raw, err := c.call(ctx, "POST", c.room(room)+"/events", token, d)
	if err != nil {
		return 0, err
	}
	seq, ok := scanInt(raw, `"seq":`)
	if !ok || seq < 1 {
		return 0, &codeError{"bad_answer", "no seq in the answer"}
	}
	return seq, nil
}

func (c *Client) Events(ctx context.Context, token, room, query string) ([]byte, error) {
	return c.call(ctx, "GET", c.room(room)+"/events?"+query, token, nil)
}

// LogSeqs reads the seqs of a page of the log, which is what fills a gap.
func (c *Client) LogSeqs(ctx context.Context, token, room string, after int64) (seqs []int64, err error) {
	raw, err := c.Events(ctx, token, room, fmt.Sprintf("view=log&after=%d&limit=200", after))
	if err != nil {
		return nil, err
	}
	var out struct {
		Events []struct{ Seq int64 }
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, &codeError{"bad_answer", err.Error()}
	}
	for _, e := range out.Events {
		seqs = append(seqs, e.Seq)
	}
	return seqs, nil
}

// Socket is a WebSocket that has said hello.
type Socket struct {
	ws    *websocket.Conn
	board string
}

func (c *Client) Dial(ctx context.Context, token string) (*Socket, error) {
	ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(c.base(), "http")+"/v1/ws",
		&websocket.DialOptions{HTTPClient: c.http})
	if err != nil {
		return nil, err
	}
	ws.SetReadLimit(1 << 20)
	s := &Socket{ws: ws, board: c.board}
	if err := s.Write(ctx, map[string]string{"op": "hello", "token": token}); err != nil {
		ws.CloseNow()
		return nil, err
	}
	raw, err := s.Read(ctx)
	if err == nil && opOf(raw) != "ready" {
		err = frameError(raw)
	}
	if err != nil {
		ws.CloseNow()
		return nil, err
	}
	return s, nil
}

func (s *Socket) Write(ctx context.Context, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return s.ws.Write(ctx, websocket.MessageText, raw)
}

func (s *Socket) Read(ctx context.Context) ([]byte, error) {
	_, raw, err := s.ws.Read(ctx)
	return raw, err
}

func (s *Socket) Close() { s.ws.CloseNow() }

type sendFrame struct {
	Op    string `json:"op"`
	Ref   int64  `json:"ref"`
	Board string `json:"board"`
	Room  string `json:"room"`
	Event *Draft `json:"event,omitempty"`
}

func (s *Socket) Send(ctx context.Context, ref int64, room string, d *Draft) error {
	return s.Write(ctx, sendFrame{Op: "send", Ref: ref, Board: s.board, Room: room, Event: d})
}

// Sub asks for a subscription. The answer comes among the other frames.
func (s *Socket) Sub(ctx context.Context, ref int64, room string) error {
	return s.Write(ctx, sendFrame{Op: "sub", Ref: ref, Board: s.board, Room: room})
}

func frameError(raw []byte) error {
	var f struct{ Op, Code, Message string }
	_ = json.Unmarshal(raw, &f)
	if f.Code == "" {
		f.Code = "bad_answer"
	}
	return &codeError{f.Code, f.Op + " " + f.Message}
}

// The frames of a fan-out are too many to decode in full: that would measure this
// program. These look for one field in the compact JSON that the server writes; the
// payloads the bench sends have none of these keys in them.

func opOf(raw []byte) string { s, _ := scanString(raw, `"op":"`); return s }

func scanString(raw []byte, key string) (string, bool) {
	_, rest, ok := bytes.Cut(raw, []byte(key))
	if !ok {
		return "", false
	}
	v, _, ok := bytes.Cut(rest, []byte(`"`))
	return string(v), ok
}

func scanInt(raw []byte, key string) (int64, bool) {
	i := bytes.Index(raw, []byte(key))
	if i < 0 {
		return 0, false
	}
	var n int64
	digits := 0
	for _, b := range raw[i+len(key):] {
		if b < '0' || b > '9' {
			break
		}
		n = n*10 + int64(b-'0')
		digits++
	}
	return n, digits > 0
}

func uuid7() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	t := uint64(time.Now().UnixMilli())
	for i := range 6 {
		b[i] = byte(t >> (40 - 8*i))
	}
	b[6] = b[6]&0x0f | 0x70
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b[:])
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}
