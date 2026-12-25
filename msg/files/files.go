// Package files keeps the bytes that messages carry, in an object store or in a
// directory, and makes the links to them. What is known of a file is in msg/store.
package files

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"mime"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	// DefaultTTL is how long a link to a file of a private board lives at most.
	DefaultTTL = time.Hour
	// MaxName is of a file's name in bytes.
	MaxName = 255
	// cacheFor is how long a browser or a CDN may keep the bytes of a file, which never
	// change. A file that was removed may be served from there for as long.
	cacheFor = time.Hour
)

// ErrNotFound is for a file whose bytes are not there.
var ErrNotFound = errors.New("files: not found")

// Backend is where the bytes are. Keys are of letters, digits, `-`, `_` and `/`.
type Backend interface {
	// Check finds out whether it works, before anybody needs it.
	Check(ctx context.Context) error
	// Size is of what was uploaded, or [ErrNotFound].
	Size(ctx context.Context, key string) (int64, error)
	// Delete is content when there is nothing.
	Delete(ctx context.Context, key string) error
	// Serve answers a download, or a redirection to one. The headers that say how the
	// file is to be treated are in how, for a backend that answers from elsewhere, and
	// set on w already.
	Serve(w http.ResponseWriter, r *http.Request, key string, how Treatment) error
}

// Direct is a [Backend] that browsers upload to on their own. The others get the bytes
// through flux and are a [Receiver].
type Direct interface {
	// Upload makes a URL to PUT exactly size bytes to, with exactly the type.
	Upload(key, typ string, size int64, life time.Duration) string
}

// Service is a [Backend] and the links to what is in it.
type Service struct {
	Backend
	base string
	ttl  time.Duration
	keys [][]byte
	now  func() time.Time
}

type Config struct {
	Backend Backend
	// URL is where browsers reach flux for files: https://files.example.com
	URL string
	// TTL is how long a link that expires lives at most, and half of it at least.
	TTL time.Duration
	// Secrets sign the links, the first of them, and all are good.
	Secrets [][]byte
}

func New(c Config) (*Service, error) {
	u, err := url.Parse(c.URL)
	if err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Host == "" || u.RawQuery != "" {
		return nil, fmt.Errorf("files: %q is not an http or https URL", c.URL)
	}
	if c.TTL <= 0 {
		c.TTL = DefaultTTL
	}
	if len(c.Secrets) == 0 {
		return nil, errors.New("files: no secret to sign links with")
	}
	s := &Service{Backend: c.Backend, base: strings.TrimRight(c.URL, "/"), ttl: c.TTL, now: time.Now}
	for _, secret := range c.Secrets {
		// Not the key of session tokens itself.
		h := hmac.New(sha256.New, secret)
		h.Write([]byte("flux file links"))
		s.keys = append(s.keys, h.Sum(nil))
	}
	return s, nil
}

// Key is where the bytes of a file are.
func Key(board, id string) string { return board + "/" + id }

// Link says what a link lets its holder do.
type Link string

const (
	// Public is for a board that anybody reads. It has no signature and does not expire.
	Public Link = ""
	// Signed lets its holder have a file of a private board until it expires.
	Signed Link = "get"
	// Held is Signed for a file of a message that waits for staff.
	Held Link = "held"
	// Upload lets its holder send the bytes.
	Upload Link = "put"
)

func (s *Service) path(board, id string) string {
	return s.base + "/v1/boards/" + board + "/files/" + id
}

// URL links to a file. One that expires is the same for everybody for a while, so that
// a browser finds the file in its cache.
func (s *Service) URL(board, id, name string, how Link) string {
	u := s.path(board, id) + "/" + url.PathEscape(name)
	if how == Public {
		return u
	}
	half := s.ttl / 2
	return u + s.sign(board, id, how, s.now().Truncate(half).Add(2*half))
}

// UploadURL is where flux itself takes the bytes in.
func (s *Service) UploadURL(board, id string, until time.Time) string {
	return s.path(board, id) + s.sign(board, id, Upload, until)
}

func (s *Service) sign(board, id string, how Link, until time.Time) string {
	exp := strconv.FormatInt(until.Unix(), 10)
	return "?" + url.Values{"for": {string(how)}, "exp": {exp}, "sig": {signature(s.keys[0], board, id, how, exp)}}.Encode()
}

func signature(key []byte, board, id string, how Link, exp string) string {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(string(how) + "\n" + board + "\n" + id + "\n" + exp))
	return base64.RawURLEncoding.EncodeToString(h.Sum(nil)[:16])
}

// Verify finds what the query of a link is good for: Public when it says nothing, or
// nothing that is true any more.
func (s *Service) Verify(board, id string, q url.Values) Link {
	how, exp, sig := Link(q.Get("for")), q.Get("exp"), q.Get("sig")
	at, err := strconv.ParseInt(exp, 10, 64)
	if err != nil || how != Signed && how != Held && how != Upload || !s.now().Before(time.Unix(at, 0)) {
		return Public
	}
	for _, key := range s.keys {
		if hmac.Equal([]byte(sig), []byte(signature(key, board, id, how, exp))) {
			return how
		}
	}
	return Public
}

// Treatment is what a browser is told to do with a file.
type Treatment struct {
	Type         string
	Disposition  string
	CacheControl string
}

// inline are the types that a browser may show. None of them can carry a script.
var inline = map[string]bool{
	"image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true, "image/avif": true,
	"audio/mpeg": true, "audio/mp4": true, "audio/aac": true, "audio/ogg": true, "audio/webm": true,
	"audio/wav": true, "audio/x-wav": true, "audio/flac": true,
	"video/mp4": true, "video/webm": true, "video/ogg": true, "video/quicktime": true,
}

// ServedType is the type a file is stored and served as. Whatever a browser might run
// is only bytes.
func ServedType(typ string) string {
	if inline[typ] {
		return typ
	}
	return "application/octet-stream"
}

// Treat decides how a file is served. A public one may be cached by anybody.
func Treat(name, typ string, public bool) Treatment {
	t := Treatment{Type: ServedType(typ), Disposition: "attachment", CacheControl: "private"}
	if inline[typ] {
		t.Disposition = "inline"
	}
	// The plain name is for what does not know the other one.
	t.Disposition += `; filename="` + asciiName(name) + `"; filename*=UTF-8''` + escape(name)
	if public {
		t.CacheControl = "public"
	}
	t.CacheControl += ", max-age=" + strconv.Itoa(int(cacheFor/time.Second))
	return t
}

// Header sets what a file is answered with.
func (t Treatment) Header(h http.Header) {
	h.Set("Content-Type", t.Type)
	h.Set("Content-Disposition", t.Disposition)
	h.Set("Cache-Control", t.CacheControl)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	h.Set("Cross-Origin-Resource-Policy", "cross-origin")
}

func asciiName(name string) string {
	return strings.Map(func(r rune) rune {
		if r < ' ' || r > '~' || r == '"' || r == '\\' || r == '%' {
			return '_'
		}
		return r
	}, name)
}

// CleanName makes a name of a file out of what a client says: its last path segment,
// without what cannot be seen or turns the text around.
func CleanName(name string) (string, error) {
	if !utf8.ValidString(name) {
		return "", errors.New("name is not UTF-8")
	}
	name = path.Base(strings.ReplaceAll(name, `\`, "/"))
	name = strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Bidi_Control, r) || r == '\u2028' || r == '\u2029' {
			return -1
		}
		return r
	}, name))
	if name == "" || name == "." || name == ".." || name == "/" {
		name = "file"
	}
	if len(name) > MaxName {
		return "", errors.New("name is over 255 bytes")
	}
	return name, nil
}

// CleanType is a media type without its parameters.
func CleanType(typ string) (string, error) {
	if typ == "" {
		return "application/octet-stream", nil
	}
	t, _, err := mime.ParseMediaType(typ)
	if err != nil || !strings.Contains(t, "/") || len(t) > 100 {
		return "", errors.New("type is not a media type")
	}
	return t, nil
}
