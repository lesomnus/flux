// Package pushtest stands in for a push service and the browsers behind it.
package pushtest

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

var b64 = base64.RawURLEncoding

// Browser has the keys of one subscription.
type Browser struct {
	Endpoint string
	Key      *ecdh.PrivateKey
	Auth     []byte
}

// JSON is what PushSubscription.toJSON gives.
func (b *Browser) JSON() map[string]any {
	return map[string]any{
		"endpoint": b.Endpoint, "expirationTime": nil,
		"keys": map[string]any{
			"p256dh": b64.EncodeToString(b.Key.PublicKey().Bytes()), "auth": b64.EncodeToString(b.Auth),
		},
	}
}

func mac(key []byte, parts ...[]byte) []byte {
	h := hmac.New(sha256.New, key)
	for _, p := range parts {
		h.Write(p)
	}
	return h.Sum(nil)
}

// Open reads the body of a push message as a browser does. It is written from RFC 8188
// and RFC 8291 and shares nothing with what makes them.
func (b *Browser) Open(body []byte) ([]byte, error) {
	if len(body) < 21 {
		return nil, errors.New("no header")
	}
	salt, size, n := body[:16], binary.BigEndian.Uint32(body[16:20]), int(body[20])
	if n != 65 || len(body) < 21+n {
		return nil, errors.New("the key id is no key")
	}
	server, sealed := body[21:21+n], body[21+n:]
	if len(sealed) > int(size) || len(body) > 4096 {
		return nil, errors.New("more than one record")
	}
	public, err := ecdh.P256().NewPublicKey(server)
	if err != nil {
		return nil, err
	}
	shared, err := b.Key.ECDH(public)
	if err != nil {
		return nil, err
	}
	one := []byte{1}
	ikm := mac(mac(b.Auth, shared), []byte("WebPush: info\x00"), b.Key.PublicKey().Bytes(), server, one)
	prk := mac(salt, ikm)
	key := mac(prk, []byte("Content-Encoding: aes128gcm\x00"), one)[:16]
	nonce := mac(prk, []byte("Content-Encoding: nonce\x00"), one)[:12]
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	plain, err := aead.Open(nil, nonce, sealed, nil)
	if err != nil {
		return nil, err
	}
	plain = []byte(strings.TrimRight(string(plain), "\x00"))
	if len(plain) == 0 || plain[len(plain)-1] != 2 {
		return nil, errors.New("not the last record")
	}
	return plain[:len(plain)-1], nil
}

// Message is one that arrived.
type Message struct {
	Browser *Browser
	Header  http.Header
	// Key is the server's, as the Authorization names it.
	Key  string
	Data map[string]any
}

// Service is a push service that is strict about what it takes.
type Service struct {
	*httptest.Server

	mu       sync.Mutex
	browsers map[string]*Browser // by path
	answers  map[string][]int
	got      []Message
	wrong    []string
	attempts int
}

func New() *Service {
	s := &Service{browsers: map[string]*Browser{}, answers: map[string][]int{}}
	s.Server = httptest.NewServer(http.HandlerFunc(s.serve))
	return s
}

// Browser subscribes a new one.
func (s *Service) Browser() *Browser {
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		panic(err)
	}
	b := &Browser{Key: key, Auth: make([]byte, 16)}
	_, _ = rand.Read(b.Auth)
	path := "/push/" + rand.Text()
	b.Endpoint = s.URL + path
	s.mu.Lock()
	defer s.mu.Unlock()
	s.browsers[path] = b
	return b
}

// Answer has the next messages for a browser answered with these, and not taken.
func (s *Service) Answer(b *Browser, codes ...int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	path := strings.TrimPrefix(b.Endpoint, s.URL)
	s.answers[path] = append(s.answers[path], codes...)
}

// Got is what arrived so far, and what was wrong with what did not.
func (s *Service) Got() ([]Message, []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Message(nil), s.got...), append([]string(nil), s.wrong...)
}

func (s *Service) Attempts() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.attempts
}

func (s *Service) serve(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.attempts++
	if codes := s.answers[r.URL.Path]; len(codes) > 0 {
		s.answers[r.URL.Path] = codes[1:]
		w.WriteHeader(codes[0])
		return
	}
	b := s.browsers[r.URL.Path]
	if b == nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	m := Message{Browser: b, Header: r.Header.Clone()}
	err := func() (err error) {
		if r.Method != http.MethodPost || r.Header.Get("TTL") == "" || r.Header.Get("Content-Encoding") != "aes128gcm" || len(r.Header.Get("Topic")) > 32 {
			return fmt.Errorf("odd request %s %v", r.Method, r.Header)
		}
		if m.Key, err = verify(r.Header.Get("Authorization"), s.URL); err != nil {
			return err
		}
		plain, err := b.Open(body)
		if err != nil {
			return err
		}
		return json.Unmarshal(plain, &m.Data)
	}()
	if err != nil {
		s.wrong = append(s.wrong, err.Error())
		w.WriteHeader(http.StatusForbidden)
		return
	}
	s.got = append(s.got, m)
	w.WriteHeader(http.StatusCreated)
}

// verify reads an Authorization of RFC 8292.
func verify(header, origin string) (key string, err error) {
	rest, ok := strings.CutPrefix(header, "vapid t=")
	token, key, ok2 := strings.Cut(rest, ", k=")
	raw, err := b64.DecodeString(key)
	if !ok || !ok2 || err != nil || len(raw) != 65 || raw[0] != 4 {
		return "", fmt.Errorf("odd authorization %q", header)
	}
	public := &ecdsa.PublicKey{Curve: elliptic.P256(), X: new(big.Int).SetBytes(raw[1:33]), Y: new(big.Int).SetBytes(raw[33:])}
	claims := jwt.MapClaims{}
	if _, err := jwt.ParseWithClaims(token, claims, func(*jwt.Token) (any, error) { return public, nil },
		jwt.WithValidMethods([]string{"ES256"}), jwt.WithAudience(origin), jwt.WithExpirationRequired()); err != nil {
		return "", err
	}
	end, err := claims.GetExpirationTime()
	if err != nil || time.Until(end.Time) > 24*time.Hour {
		return "", errors.New("the token lives too long")
	}
	if sub, _ := claims.GetSubject(); !strings.HasPrefix(sub, "mailto:") && !strings.HasPrefix(sub, "https:") {
		return "", errors.New("no contact")
	}
	return key, nil
}
