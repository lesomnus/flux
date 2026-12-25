// Package session turns what a visitor brings, a seed or a token signed by the
// site, into a short-lived session token that the rest of the server trusts
// without looking anything up.
package session

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/lesomnus/flux/msg/directory"
)

const (
	// DefaultTTL is how long a session lives.
	DefaultTTL = time.Hour
	// Leeway is the clock difference allowed to the site that signs user tokens.
	Leeway = 30 * time.Second

	maxName    = 80
	maxSeed    = 256
	maxSubject = 255
	// maxRooms and maxRoomBytes are of the rooms in a user token. They go in the session
	// token, which goes in a header.
	maxRooms     = 50
	maxRoomBytes = 2048
	issuer       = "flux"
)

var (
	ErrInvalid         = errors.New("invalid request")
	ErrUnauthenticated = errors.New("unauthenticated")
	ErrForbidden       = errors.New("forbidden")
)

// Session is what a session token says.
type Session struct {
	Tenant string
	Board  string
	// Participant is nil for a session that only reads.
	Participant *Participant
	// CanWrite is whether the board's own policy let the participant write when the
	// session was opened. A room may override the policy, so it is not a gate.
	CanWrite bool
	// Rooms are member-only rooms that the site let the participant in for as long as
	// the session lives.
	Rooms     []string
	ExpiresAt time.Time
	// Proven says that the participant did what the board asks of anonymous ones before
	// they write, see [Issuer.Prove].
	Proven bool
}

// Allowed reports whether the participant of the session passes the policy.
func (s *Session) Allowed(a directory.Access) bool {
	return allowed(s.Participant, a)
}

func allowed(p *Participant, a directory.Access) bool {
	if p == nil {
		return false
	}
	switch a {
	case directory.AccessAnyone:
		return true
	case directory.AccessUsers:
		return p.Kind == KindUser
	case directory.AccessWriters:
		return p.HasRole(RoleWriter) || p.HasRole(RoleModerator)
	case directory.AccessModerators:
		return p.HasRole(RoleModerator)
	}
	return false
}

// Secret signs session tokens. Its id goes in the token so that a secret can be
// replaced while the tokens signed with the old one are still alive.
type Secret struct {
	ID  string
	Key []byte
}

// ParseSecrets reads "kid:secret,kid:secret,...".
func ParseSecrets(s string) ([]Secret, error) {
	var out []Secret
	for part := range strings.SplitSeq(s, ",") {
		if part = strings.TrimSpace(part); part == "" {
			continue
		}
		id, key, ok := strings.Cut(part, ":")
		if !ok || id == "" || len(key) < 32 {
			return nil, errors.New("session secrets: want kid:secret[,kid:secret...] with secrets of 32 bytes or more")
		}
		if slices.ContainsFunc(out, func(v Secret) bool { return v.ID == id }) {
			return nil, fmt.Errorf("session secrets: kid %q is there twice", id)
		}
		out = append(out, Secret{ID: id, Key: []byte(key)})
	}
	if len(out) == 0 {
		return nil, errors.New("session secrets: none given")
	}
	return out, nil
}

// Issuer opens sessions and verifies their tokens.
type Issuer struct {
	dir     directory.Directory
	secrets []Secret
	ttl     time.Duration

	mu       sync.RWMutex
	verified map[string]*Session // by token
}

// maxVerified is how many tokens are remembered. Past it all are forgotten at once.
const maxVerified = 10_000

// NewIssuer returns an [Issuer] that signs with the first secret and accepts all
// of them.
func NewIssuer(dir directory.Directory, secrets []Secret, ttl time.Duration) (*Issuer, error) {
	if len(secrets) == 0 {
		return nil, errors.New("session: no secret to sign with")
	}
	if ttl <= 0 {
		ttl = DefaultTTL
	}
	return &Issuer{dir: dir, secrets: secrets, ttl: ttl, verified: map[string]*Session{}}, nil
}

type OpenRequest struct {
	Board     string `json:"board"`
	Seed      string `json:"seed"`
	UserToken string `json:"user_token"`
	Name      string `json:"name"`
	// Session is the token that this one follows, so that what was proven stays.
	Session string `json:"session"`
}

// Open makes a session on a board. Errors match one of this package's, or those of
// [directory] when the board or its tenant could not be looked up.
func (i *Issuer) Open(ctx context.Context, b *directory.Board, req OpenRequest) (string, *Session, error) {
	var (
		p     *Participant
		rooms []string
		err   error
	)
	if req.UserToken != "" {
		p, rooms, err = i.user(ctx, b, req.UserToken)
	} else {
		p, err = i.anon(ctx, b, req)
	}
	if err != nil {
		return "", nil, err
	}

	s := &Session{
		Tenant:      b.Tenant,
		Board:       b.ID,
		Participant: p,
		CanWrite:    allowed(p, b.Write),
		Rooms:       rooms,
		ExpiresAt:   time.Now().Add(i.ttl).UTC().Truncate(time.Second),
	}
	s.Proven = i.provenBefore(req.Session, s)
	token, err := i.sign(s)
	return token, s, err
}

func (i *Issuer) anon(ctx context.Context, b *directory.Board, req OpenRequest) (*Participant, error) {
	if len(req.Seed) > maxSeed {
		return nil, fmt.Errorf("%w: seed is longer than %d bytes", ErrInvalid, maxSeed)
	}
	t, err := i.dir.Tenant(ctx, b.Tenant)
	if err != nil {
		return nil, fmt.Errorf("tenant of board: %w", err)
	}
	subject := anonSubject(t, b, req.Seed)
	if subject == "" {
		return nil, nil
	}
	id := ParticipantID(b.Tenant, KindAnon, subject)
	return &Participant{
		ID: id, Kind: KindAnon, Subject: subject, Roles: []string{},
		Name: displayName(req.Name, KindAnon, id),
	}, nil
}

type userClaims struct {
	jwt.RegisteredClaims
	Name  string   `json:"name"`
	Roles []string `json:"roles"`
	Board string   `json:"board"`
	Rooms []string `json:"rooms"`
}

// user verifies a token signed by the site, and returns the rooms that it lets the user in
// as well. The tenant is that of the key.
func (i *Issuer) user(ctx context.Context, b *directory.Board, token string) (*Participant, []string, error) {
	var (
		claims userClaims
		key    *directory.Key
		dirErr error
	)
	_, err := jwt.NewParser(
		jwt.WithExpirationRequired(),
		jwt.WithLeeway(Leeway),
		jwt.WithValidMethods([]string{"EdDSA", "ES256", "RS256", "HS256"}),
	).ParseWithClaims(token, &claims, func(t *jwt.Token) (any, error) {
		kid, _ := t.Header["kid"].(string)
		if key, dirErr = i.dir.Key(ctx, kid); dirErr != nil {
			return nil, dirErr
		}
		if t.Method.Alg() != key.Alg {
			return nil, errors.New("the algorithm is not the key's")
		}
		return key.Public, nil
	})
	if dirErr != nil && !errors.Is(dirErr, directory.ErrNotFound) {
		return nil, nil, dirErr
	}
	if err != nil {
		return nil, nil, fmt.Errorf("%w: user_token: %v", ErrUnauthenticated, err)
	}
	if key.Tenant != b.Tenant {
		return nil, nil, fmt.Errorf("%w: user_token is signed for another tenant", ErrForbidden)
	}
	// Only who has the key gets as far as to be told.
	if !key.Covers(b.ID) {
		return nil, nil, fmt.Errorf("%w: user_token: its key is not for this board", ErrUnauthenticated)
	}
	if claims.Board != "" && claims.Board != b.ID {
		return nil, nil, fmt.Errorf("%w: user_token is for another board", ErrForbidden)
	}
	if claims.Subject == "" || len(claims.Subject) > maxSubject || strings.ContainsRune(claims.Subject, 0) {
		return nil, nil, fmt.Errorf("%w: user_token: sub must be 1..%d bytes", ErrUnauthenticated, maxSubject)
	}

	roles := []string{}
	for _, r := range []string{RoleWriter, RoleModerator} {
		if slices.Contains(claims.Roles, r) {
			roles = append(roles, r)
		}
	}
	if err := checkRooms(claims.Rooms); err != nil {
		return nil, nil, err
	}
	id := ParticipantID(b.Tenant, KindUser, claims.Subject)
	return &Participant{
		ID: id, Kind: KindUser, Subject: claims.Subject, Roles: roles,
		Name: displayName(claims.Name, KindUser, id),
	}, claims.Rooms, nil
}

// checkRooms does not cut a list that is too long: a site would not learn which rooms its
// users are missing.
func checkRooms(rooms []string) error {
	n := 0
	for _, r := range rooms {
		n += len(r)
	}
	if len(rooms) > maxRooms || n > maxRoomBytes {
		return fmt.Errorf("%w: user_token: rooms are %d at most, of %d bytes together", ErrInvalid, maxRooms, maxRoomBytes)
	}
	return nil
}

type sessionClaims struct {
	jwt.RegisteredClaims
	Tenant   string   `json:"tid"`
	Board    string   `json:"bid"`
	PID      string   `json:"pid,omitempty"`
	Rooms    []string `json:"rms,omitempty"`
	Kind     Kind     `json:"knd,omitempty"`
	Name     string   `json:"nam,omitempty"`
	Roles    []string `json:"rol,omitempty"`
	CanWrite bool     `json:"cw,omitempty"`
	Proven   bool     `json:"prv,omitempty"`
}

func (i *Issuer) sign(s *Session) (string, error) {
	c := sessionClaims{
		RegisteredClaims: jwt.RegisteredClaims{Issuer: issuer, ExpiresAt: jwt.NewNumericDate(s.ExpiresAt)},
		Tenant:           s.Tenant,
		Board:            s.Board,
		CanWrite:         s.CanWrite,
		Proven:           s.Proven,
		Rooms:            s.Rooms,
	}
	if p := s.Participant; p != nil {
		c.Subject, c.PID, c.Kind, c.Name, c.Roles = p.Subject, p.ID, p.Kind, p.Name, p.Roles
	}
	t := jwt.NewWithClaims(jwt.SigningMethodHS256, c)
	t.Header["kid"] = i.secrets[0].ID
	return t.SignedString(i.secrets[0].Key)
}

// Verify reads a session token. Every failure matches [ErrUnauthenticated]. The session
// is shared by all who ask with the token, and not to be changed.
//
// A good token stays good until it expires, so its signature is checked once. What
// somebody may do is not in it: bans and the settings of the board are looked at on
// every call, by who asks.
func (i *Issuer) Verify(token string) (*Session, error) {
	i.mu.RLock()
	s := i.verified[token]
	i.mu.RUnlock()
	if s != nil {
		if !time.Now().Before(s.ExpiresAt) {
			return nil, fmt.Errorf("%w: session token: it is expired", ErrUnauthenticated)
		}
		return s, nil
	}
	s, err := i.verify(token)
	if err != nil {
		return nil, err
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	if len(i.verified) >= maxVerified {
		clear(i.verified)
	}
	i.verified[strings.Clone(token)] = s // it may be a part of a request
	return s, nil
}

func (i *Issuer) verify(token string) (*Session, error) {
	var c sessionClaims
	_, err := jwt.NewParser(
		jwt.WithExpirationRequired(),
		jwt.WithIssuer(issuer),
		jwt.WithValidMethods([]string{"HS256"}),
	).ParseWithClaims(token, &c, func(t *jwt.Token) (any, error) {
		for _, s := range i.secrets {
			if t.Header["kid"] == s.ID {
				return s.Key, nil
			}
		}
		return nil, errors.New("unknown kid")
	})
	if err != nil {
		return nil, fmt.Errorf("%w: session token: %v", ErrUnauthenticated, err)
	}
	s := &Session{Tenant: c.Tenant, Board: c.Board, CanWrite: c.CanWrite, Proven: c.Proven, Rooms: c.Rooms, ExpiresAt: c.ExpiresAt.UTC()}
	if c.PID != "" {
		if c.Roles == nil {
			c.Roles = []string{}
		}
		s.Participant = &Participant{ID: c.PID, Kind: c.Kind, Name: c.Name, Roles: c.Roles, Subject: c.Subject}
	}
	return s, nil
}
