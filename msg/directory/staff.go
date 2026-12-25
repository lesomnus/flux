package directory

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"

	"go.yaml.in/yaml/v3"

	"github.com/lesomnus/flux/msg/admin"
)

// minToken is the least length of a token written out. Nothing slows down whoever
// guesses, so it has to be hopeless.
const minToken = 32

// staffDoc is a static credential of the administration API. The file has either
// the token, or its digest, or the name of a file with the token.
type staffDoc struct {
	Name        string     `yaml:"name"`
	Role        admin.Role `yaml:"role"`
	Token       string     `yaml:"token"`
	TokenSHA256 string     `yaml:"token_sha256"`
	TokenFile   string     `yaml:"token_file"`
	Boards      yaml.Node  `yaml:"boards"` // [readBoards]
}

type staffTokens map[[sha256.Size]byte]*admin.Caller

func (m staffTokens) add(d staffDoc, c *admin.Caller) error {
	c.ID = d.Name
	if !idPattern.MatchString(d.Name) {
		return fmt.Errorf("staff %q: name must match %s", d.Name, idPattern)
	}
	var sum [sha256.Size]byte
	switch {
	case d.Token != "" && d.TokenSHA256 != "":
		return fmt.Errorf("staff %q: give token or token_sha256, not both", d.Name)
	case d.TokenSHA256 != "":
		raw, err := hex.DecodeString(d.TokenSHA256)
		if err != nil || len(raw) != len(sum) {
			return fmt.Errorf("staff %q: token_sha256 is not 64 hex digits", d.Name)
		}
		copy(sum[:], raw)
	case len(d.Token) >= minToken:
		sum = sha256.Sum256([]byte(d.Token))
	default:
		return fmt.Errorf("staff %q: needs a token of %d bytes or more", d.Name, minToken)
	}
	for _, other := range m {
		if other.String() == c.String() && other.Tenant == c.Tenant {
			return fmt.Errorf("staff %q: listed twice", d.Name)
		}
	}
	if m[sum] != nil {
		return fmt.Errorf("staff %q: the token is another's too", d.Name)
	}
	c.Name = d.Name
	m[sum] = c
	return nil
}

func (m staffTokens) addTenant(tenant string, ds []staffDoc) error {
	for _, d := range ds {
		if !d.Role.Valid() {
			return fmt.Errorf("staff %q: role is admin or moderator", d.Name)
		}
		boards, err := readBoards(d.Boards)
		if err != nil {
			return fmt.Errorf("tenant %q: staff %q: %w", tenant, d.Name, err)
		}
		if err := m.add(d, &admin.Caller{Tenant: tenant, Role: d.Role, Boards: boards}); err != nil {
			return fmt.Errorf("tenant %q: %w", tenant, err)
		}
	}
	return nil
}

func (m staffTokens) addOperators(ds []staffDoc) error {
	for _, d := range ds {
		if d.Role != "" {
			return fmt.Errorf("operator %q: an operator has no role", d.Name)
		}
		if !d.Boards.IsZero() {
			return fmt.Errorf("operator %q: an operator has no boards", d.Name)
		}
		if err := m.add(d, &admin.Caller{Operator: true}); err != nil {
			return fmt.Errorf("operators: %w", err)
		}
	}
	return nil
}

// Authenticate makes the file an [admin.Authenticator] of the tokens in it. What is
// looked up is a digest, so how long it takes tells nothing about the tokens.
func (f *File) Authenticate(_ context.Context, token string) (*admin.Caller, error) {
	if c := f.cur.Load().staff[sha256.Sum256([]byte(token))]; c != nil {
		return c, nil
	}
	return nil, admin.ErrUnauthenticated
}
