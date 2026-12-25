package directory

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"slices"
	"strings"
)

// JWK is the part of a JSON Web Key that describes a public key.
type JWK struct {
	Kty string `yaml:"kty" json:"kty"`
	Crv string `yaml:"crv" json:"crv,omitempty"`
	X   string `yaml:"x" json:"x,omitempty"`
	Y   string `yaml:"y" json:"y,omitempty"`
	N   string `yaml:"n" json:"n,omitempty"`
	E   string `yaml:"e" json:"e,omitempty"`
}

// ParsePEM reads a public key in SubjectPublicKeyInfo form ("PUBLIC KEY").
func ParsePEM(s string) (crypto.PublicKey, error) {
	block, _ := pem.Decode([]byte(s))
	if block == nil {
		return nil, errors.New("no PEM block")
	}
	return x509.ParsePKIXPublicKey(block.Bytes)
}

func (k *JWK) Public() (crypto.PublicKey, error) {
	field := func(name, v string) ([]byte, error) {
		b, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(v, "="))
		if err != nil || len(b) == 0 {
			return nil, fmt.Errorf("jwk: bad %q", name)
		}
		return b, nil
	}
	switch {
	case k.Kty == "OKP" && k.Crv == "Ed25519":
		x, err := field("x", k.X)
		if err != nil {
			return nil, err
		}
		return ed25519.PublicKey(x), nil
	case k.Kty == "EC" && k.Crv == "P-256":
		x, err := field("x", k.X)
		if err != nil {
			return nil, err
		}
		y, err := field("y", k.Y)
		if err != nil {
			return nil, err
		}
		if len(x) != 32 || len(y) != 32 {
			return nil, errors.New("jwk: P-256 coordinates must be 32 bytes")
		}
		return ecdsa.ParseUncompressedPublicKey(elliptic.P256(), append(append([]byte{4}, x...), y...))
	case k.Kty == "RSA":
		n, err := field("n", k.N)
		if err != nil {
			return nil, err
		}
		e, err := field("e", k.E)
		if err != nil {
			return nil, err
		}
		if len(e) > 4 {
			return nil, errors.New("jwk: exponent too large")
		}
		return &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(new(big.Int).SetBytes(e).Int64())}, nil
	}
	return nil, fmt.Errorf("jwk: unsupported key %s %s", k.Kty, k.Crv)
}

var keyBoard = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}\*?$`)

// Covers reports whether the key may sign users in to the board, which is of its tenant.
func (k *Key) Covers(board string) bool {
	return len(k.Boards) == 0 || slices.ContainsFunc(k.Boards, func(v string) bool {
		prefix, all := strings.CutSuffix(v, "*")
		return v == board || all && strings.HasPrefix(board, prefix)
	})
}

// Validate checks that the key's material is what its algorithm needs, so that a
// public key can never be used as a shared secret or the other way around.
func (k *Key) Validate() error {
	ok := false
	switch pub := k.Public.(type) {
	case ed25519.PublicKey:
		ok = k.Alg == "EdDSA" && len(pub) == ed25519.PublicKeySize
	case *ecdsa.PublicKey:
		ok = k.Alg == "ES256" && pub.Curve == elliptic.P256()
	case *rsa.PublicKey:
		ok = k.Alg == "RS256" && pub.N.BitLen() >= 2048
	case []byte:
		ok = k.Alg == "HS256" && len(pub) >= 32
	}
	if k.ID == "" || k.Tenant == "" {
		return errors.New("key without a kid or a tenant")
	}
	for _, b := range k.Boards {
		if !keyBoard.MatchString(b) {
			return fmt.Errorf("key %q: boards: %q is neither the id of a board nor the beginning of one and a `*`", k.ID, b)
		}
	}
	if !ok {
		return fmt.Errorf("key %q: the key does not fit %q (Ed25519, P-256, RSA of 2048 bits or more, or a secret of 32 bytes or more)", k.ID, k.Alg)
	}
	return nil
}
