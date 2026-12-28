// Package directory is how the message server learns what the control plane
// decides: tenants, boards and the keys operators sign user tokens with.
package directory

import (
	"context"
	"crypto"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/lesomnus/flux/msg/admin"
	"github.com/lesomnus/flux/msg/ratelimit"
)

var (
	// ErrNotFound says that the directory answered and there is no such thing.
	ErrNotFound = errors.New("directory: not found")
	// ErrUnavailable says that the directory could not answer. The caller must
	// not take it for a "no".
	ErrUnavailable = errors.New("directory: unavailable")
)

// Directory answers lookups by the ids a request carries. It is called for every
// request, so an implementation that asks over a network is expected to cache.
//
// What is returned is shared between callers and must not be modified. Errors
// match [ErrNotFound] or [ErrUnavailable].
type Directory interface {
	Board(ctx context.Context, id string) (*Board, error)
	Tenant(ctx context.Context, id string) (*Tenant, error)
	// Key finds an operator key by the `kid` of a token's header.
	Key(ctx context.Context, kid string) (*Key, error)
}

type Preset string

const (
	PresetComments Preset = "comments"
	PresetChat     Preset = "chat"
)

// Anonymity is the scope in which one seed is one participant.
type Anonymity string

const (
	AnonymityTenant  Anonymity = "tenant"
	AnonymityBoard   Anonymity = "board"
	AnonymitySession Anonymity = "session"
	AnonymityOff     Anonymity = "off"
)

// Access says who may do something in a room.
type Access string

const (
	AccessAnyone  Access = "anyone"
	AccessUsers   Access = "users"
	AccessWriters Access = "writers"
)

// AccessModerators is for [Board.Pin] alone, and not [Access.Valid] elsewhere.
const AccessModerators Access = "moderators"

func (a Access) Valid() bool {
	return a == AccessAnyone || a == AccessUsers || a == AccessWriters
}

type Tenant struct {
	ID string
	// Secret keys the HMAC that anonymous subjects are derived with. Changing it
	// makes every anonymous participant of the tenant somebody else.
	Secret []byte
	// NoWebhooks is of a tenant whose plan has none: none is added, and nothing is
	// delivered to those there are.
	NoWebhooks bool
}

// NoWebhooks tells the sender of webhooks whose are not to be delivered. A directory
// that does not answer withholds nothing.
func NoWebhooks(d Directory) func(ctx context.Context, tenant string) bool {
	return func(ctx context.Context, tenant string) bool {
		t, err := d.Tenant(ctx, tenant)
		return err == nil && t.NoWebhooks
	}
}

// RestrictedBilling restricts the boards of a tenant whose bill has long gone unpaid.
const RestrictedBilling = "billing"

type Board struct {
	ID         string
	Tenant     string
	Preset     Preset
	Anonymity  Anonymity
	PublicRead bool
	// UserIDs shows whoever reads the site's own ids of its users, the `sub` of their tokens.
	UserIDs bool
	Write   Access
	React   Access
	// Pin is who may pin, of those who may write: writers or moderators.
	Pin Access
	// Origins are the web origins that may use the board; empty means any.
	Origins    []string
	Retention  Retention
	Limits     Limits
	Features   Features
	Presence   Presence
	Moderation Moderation
	Files      Files
	// Access is that of rooms that do not say.
	Access        RoomAccess
	MemberRooms   MemberRooms
	Direct        Direct
	Notifications Notifications
	Guard         Guard
	Content       Content
	// Restricted is why nothing may be written for now, or empty. Reading, taking
	// back and all that staff do go on.
	Restricted string
}

// Retention bounds what a room keeps. Zero means no bound.
type Retention struct {
	MaxAge    time.Duration
	MaxEvents int64
	MaxBytes  int64
}

// Limits are how fast a board takes events, on each server. A rate nobody set is
// the default.
type Limits struct {
	// Participant is of what one participant sends to the board.
	Participant ratelimit.Rate `yaml:"participant"`
	// Room is of what everybody sends to one room.
	Room ratelimit.Rate `yaml:"room"`
}

var (
	DefaultParticipantRate = ratelimit.MustParse("120/m:20")
	DefaultRoomRate        = ratelimit.MustParse("6000/m:1000")
)

// ModerationMode is whose messages wait for staff. Those with a role never do.
type ModerationMode string

const (
	ModerateNone      ModerationMode = "none"
	ModerateAnonymous ModerationMode = "hold_anonymous"
	ModerateAll       ModerationMode = "hold_all"
	ModerateLinks     ModerationMode = "hold_links"
)

func (m ModerationMode) Valid() bool {
	return m == ModerateNone || m == ModerateAnonymous || m == ModerateAll || m == ModerateLinks
}

// ReportsOff has nobody report.
const ReportsOff Access = "off"

// Moderation is what is done about messages that staff might not want. The zero value
// lets everything through and everybody report.
type Moderation struct {
	Mode ModerationMode `yaml:"mode"`
	// Reports says who may report: anyone, users or [ReportsOff].
	Reports Access `yaml:"reports"`
	// HideAfter is how many reports hide a message until staff look; 0 is never.
	HideAfter int `yaml:"hide_after"`
	// MaxLinks is how many links a message may have; 0 is any number.
	MaxLinks int `yaml:"max_links"`
	// Repeat is of messages of one participant that are the same.
	Repeat ratelimit.Rate `yaml:"repeat"`
}

func (m *Moderation) normalize() error {
	def(&m.Mode, ModerateNone)
	def(&m.Reports, AccessAnyone)
	switch {
	case !m.Mode.Valid():
		return fmt.Errorf("unknown moderation mode %q", m.Mode)
	case m.Reports != AccessAnyone && m.Reports != AccessUsers && m.Reports != ReportsOff:
		return fmt.Errorf("reports are by anyone, users or off, not %q", m.Reports)
	case m.HideAfter < 0 || m.MaxLinks < 0:
		return errors.New("negative hide_after or max_links")
	}
	return nil
}

// PresenceList is whether whoever reads a room is told who is in it.
type PresenceList string

const (
	PresenceListOff PresenceList = "off"
	// PresenceListOptional lets a participant stay out of the list.
	PresenceListOptional PresenceList = "optional"
	// PresenceListRequired lets nobody.
	PresenceListRequired PresenceList = "required"
)

// Given reports whether there is a list at all. The zero value has none.
func (l PresenceList) Given() bool {
	return l == PresenceListOptional || l == PresenceListRequired
}

// Presence is what is told of who is in a room, next to the count of [Features.Presence].
type Presence struct {
	List PresenceList `yaml:"list"`
}

type Features struct {
	Typing bool
	// Presence is the count of the sockets in a room. A board that gives the list has it
	// too, whatever was set.
	Presence bool
	// RoomList lets whoever reads the board list all of its rooms.
	RoomList bool
	// Search has the messages of the board indexed, for whoever reads it to search.
	Search bool
	// Files lets messages carry files, where the server has a place for them.
	Files bool
	// Notifications has participants told of what they miss.
	Notifications bool
}

// AllowsOrigin reports whether a page of the given origin may use the board. A
// request without an origin does not come from a page and is allowed.
func (b *Board) AllowsOrigin(origin string) bool {
	return origin == "" || len(b.Origins) == 0 || slices.Contains(b.Origins, strings.ToLower(origin))
}

// Key verifies the user tokens of one tenant.
type Key struct {
	ID     string
	Tenant string
	// Alg is the only algorithm accepted with the key: EdDSA, ES256, RS256 or HS256.
	Alg string
	// Public is what a signature is verified with: an [ed25519.PublicKey], an
	// [*ecdsa.PublicKey], an [*rsa.PublicKey], or the []byte shared secret of HS256.
	Public crypto.PublicKey
	// Boards are those that the key signs users in to.
	Boards admin.Boards
}

var idPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// Normalize fills the defaults in and checks the rest. Every implementation of
// [Directory] passes its boards through it.
func (b *Board) Normalize() error {
	if !idPattern.MatchString(b.ID) {
		return fmt.Errorf("board %q: id must match %s", b.ID, idPattern)
	}
	if b.Tenant == "" {
		return fmt.Errorf("board %q: no tenant", b.ID)
	}
	def(&b.Preset, PresetComments)
	def(&b.Anonymity, AnonymityBoard)
	def(&b.Write, AccessAnyone)
	def(&b.React, AccessAnyone)
	def(&b.Pin, AccessWriters)
	def(&b.Presence.List, PresenceListOff)

	switch b.Preset {
	case PresetComments, PresetChat:
	default:
		return fmt.Errorf("board %q: unknown preset %q", b.ID, b.Preset)
	}
	switch b.Anonymity {
	case AnonymityTenant, AnonymityBoard, AnonymitySession, AnonymityOff:
	default:
		return fmt.Errorf("board %q: unknown anonymity %q", b.ID, b.Anonymity)
	}
	if !b.Write.Valid() {
		return fmt.Errorf("board %q: unknown write %q", b.ID, b.Write)
	}
	if !b.React.Valid() {
		return fmt.Errorf("board %q: unknown react %q", b.ID, b.React)
	}
	if b.Pin != AccessWriters && b.Pin != AccessModerators {
		return fmt.Errorf("board %q: pin is for writers or moderators, not %q", b.ID, b.Pin)
	}
	if b.Presence.List != PresenceListOff && !b.Presence.List.Given() {
		return fmt.Errorf("board %q: presence.list is off, optional or required, not %q", b.ID, b.Presence.List)
	}
	if b.Presence.List.Given() {
		b.Features.Presence = true
	}
	origins := make([]string, len(b.Origins))
	for i, o := range b.Origins {
		u, err := url.Parse(o)
		if err != nil || u.Scheme == "" || u.Host == "" || u.Path != "" {
			return fmt.Errorf("board %q: origin %q is not scheme://host[:port]", b.ID, o)
		}
		origins[i] = strings.ToLower(o)
	}
	b.Origins = origins
	if b.Retention.MaxAge < 0 || b.Retention.MaxEvents < 0 || b.Retention.MaxBytes < 0 {
		return fmt.Errorf("board %q: negative retention", b.ID)
	}
	if err := b.Moderation.normalize(); err != nil {
		return fmt.Errorf("board %q: %w", b.ID, err)
	}
	if err := b.Files.normalize(); err != nil {
		return fmt.Errorf("board %q: %w", b.ID, err)
	}
	if err := b.Guard.Normalize(); err != nil {
		return fmt.Errorf("board %q: guard: %w", b.ID, err)
	}
	if err := b.normalizePrivate(); err != nil {
		return fmt.Errorf("board %q: %w", b.ID, err)
	}
	if err := b.Content.normalize(); err != nil {
		return fmt.Errorf("board %q: %w", b.ID, err)
	}
	if err := b.Notifications.normalize(); err != nil {
		return fmt.Errorf("board %q: %w", b.ID, err)
	}
	if b.Limits.Participant.IsZero() {
		b.Limits.Participant = DefaultParticipantRate
	}
	if b.Limits.Room.IsZero() {
		b.Limits.Room = DefaultRoomRate
	}
	return nil
}

func def[T ~string](v *T, d T) {
	if *v == "" {
		*v = d
	}
}
