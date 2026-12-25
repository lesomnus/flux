package session

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base32"
	"encoding/hex"
	"strings"
	"unicode"

	"github.com/lesomnus/flux/msg/directory"
)

// Kind says how a participant is known.
type Kind string

const (
	KindAnon Kind = "anon"
	KindUser Kind = "user"
	// KindStaff is the sender of what staff do over the administration API. It is
	// not a participant.
	KindStaff Kind = "staff"
	// KindSystem is the sender of what the site's backend says over the administration
	// API, under a name of its own choosing. It is not a participant either.
	KindSystem Kind = "system"
)

const (
	RoleWriter    = "writer"
	RoleModerator = "moderator"
)

// Participant is somebody who can write.
type Participant struct {
	ID    string   `json:"id"`
	Kind  Kind     `json:"kind"`
	Name  string   `json:"name"`
	Roles []string `json:"roles"`
	// User is Subject where a participant is told of itself, on boards that show it.
	User string `json:"user,omitempty"`

	// Subject is what the id is derived from: the user id of the site for
	// [KindUser], and an opaque digest for [KindAnon].
	Subject string `json:"-"`
}

func (p *Participant) HasRole(role string) bool {
	for _, r := range p.Roles {
		if r == role {
			return true
		}
	}
	return false
}

var idEncoding = base32.NewEncoding("abcdefghijklmnopqrstuvwxyz234567").WithPadding(base32.NoPadding)

// ParticipantID derives the public id of a participant.
func ParticipantID(tenant string, kind Kind, subject string) string {
	h := sha256.New()
	h.Write([]byte(tenant + "\x00" + string(kind) + "\x00" + subject))
	return "p_" + idEncoding.EncodeToString(h.Sum(nil)[:16])
}

// anonSubject derives the subject of an anonymous participant, or returns an
// empty string when the board lets the visitor only read.
func anonSubject(t *directory.Tenant, b *directory.Board, seed string) string {
	scope := ""
	switch b.Anonymity {
	case directory.AnonymityTenant:
	case directory.AnonymityBoard:
		scope = b.ID
	case directory.AnonymitySession:
		scope, seed = rand.Text(), ""
	default:
		return ""
	}
	if seed == "" && b.Anonymity != directory.AnonymitySession {
		return ""
	}
	h := hmac.New(sha256.New, t.Secret)
	h.Write([]byte(scope + "\x00" + seed))
	return hex.EncodeToString(h.Sum(nil))
}

// visible reports whether there is something to see of a character. The four letters
// are fillers of Hangul, and the symbol is the empty pattern of Braille.
func visible(r rune) bool {
	switch r {
	case '\u115f', '\u1160', '\u3164', '\uffa0', '\u2800':
		return false
	}
	return unicode.IsGraphic(r) && !unicode.IsSpace(r) && !unicode.Is(unicode.Mn, r)
}

// CleanName is a name as others may see it, empty when there is nothing to see in it.
func CleanName(name string) string {
	name = strings.Map(func(r rune) rune {
		// Those that turn the direction would do so to what a page has after the name.
		if unicode.IsControl(r) || r == unicode.ReplacementChar || unicode.Is(unicode.Bidi_Control, r) ||
			r == '\u2028' || r == '\u2029' {
			return -1
		}
		return r
	}, name)
	name = strings.TrimSpace(name)
	if !strings.ContainsFunc(name, visible) {
		name = ""
	}
	if rs := []rune(name); len(rs) > maxName {
		name = strings.TrimSpace(string(rs[:maxName]))
	}
	return name
}

// displayName cleans a name up, or makes one from the participant's id. The made
// one has no words in it, so it reads the same in every language.
func displayName(name string, kind Kind, id string) string {
	if name = CleanName(name); name != "" {
		return name
	}
	sum := sha256.Sum256([]byte(id))
	return string(kind) + "-" + hex.EncodeToString(sum[:2])
}
