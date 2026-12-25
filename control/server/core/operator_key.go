package core

import (
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"

	"github.com/lesomnus/payday/pdid"

	app "github.com/lesomnus/flux/control"
)

// SecretPrefix begins a shared secret flux makes, for a scanner to know a leaked
// one by. It is part of the secret.
const SecretPrefix = "fxs_"

type coreOperatorKey struct {
	Core
	app.OperatorKeyServiceServer
}

func (s Core) OperatorKey() app.OperatorKeyServiceServer {
	return coreOperatorKey{s, s.Next().OperatorKey()}
}

func (s coreOperatorKey) Issue(ctx context.Context, req *app.OperatorKeyIssueRequest) (*app.OperatorKeyIssueResponse, error) {
	if err := labels(req.GetName(), ""); err != nil {
		return nil, err
	}
	tenant, err := s.tenant(ctx, req.GetTenant())
	if err != nil {
		return nil, err
	}

	add := app.OperatorKeyAddRequest_builder{Tenant: tenant, Name: req.GetName(), Alg: req.GetAlg()}.Build()
	secret := ""
	switch req.GetAlg() {
	case app.KeyAlg_KEY_ALG_EDDSA, app.KeyAlg_KEY_ALG_ES256, app.KeyAlg_KEY_ALG_RS256:
		k, err := publicKey(req.GetAlg(), req.GetPublicKey())
		if err != nil {
			return nil, err
		}
		add.SetPublicKey(k)

	case app.KeyAlg_KEY_ALG_HS256:
		if req.GetPublicKey() != "" {
			return nil, invalid("public_key: a shared secret has none, and flux makes the secret")
		}
		secret = SecretPrefix + base64.RawURLEncoding.EncodeToString(random(32))
		add.SetSecret([]byte(secret))

	default:
		return nil, invalid("alg: say EdDSA, ES256, RS256 or HS256")
	}

	v, err := s.OperatorKeyServiceServer.Add(ctx, add)
	if err != nil {
		return nil, err
	}
	kid, err := pdid.From(v.GetId())
	if err != nil {
		return nil, err
	}

	// The layers above clear a secret field of a row; this answer is the one
	// place the secret is told, and in a field of its own.
	v.SetSecret(nil)

	return app.OperatorKeyIssueResponse_builder{Key: v, Kid: new(kid.String()), Secret: new(secret)}.Build(), nil
}

func (s coreOperatorKey) Rename(ctx context.Context, req *app.OperatorKeyRenameRequest) (*app.OperatorKey, error) {
	if err := labels(req.GetName(), ""); err != nil {
		return nil, err
	}

	p := app.OperatorKeyPatchRequest_builder{Ref: req.GetRef(), Name: new(req.GetName())}.Build()
	if v := req.GetDateUpdated(); v != nil {
		p.SetDateUpdated(v)
	} else {
		p.SetDateUpdatedForce(true)
	}

	return s.OperatorKeyServiceServer.Patch(ctx, p)
}

// publicKey reads a key as PEM and writes it back, so that what is kept is one
// key and nothing beside it.
func publicKey(alg app.KeyAlg, text string) (string, error) {
	b, _ := pem.Decode([]byte(text))
	if b == nil {
		return "", invalid("public_key: not PEM")
	}
	if b.Type != "PUBLIC KEY" {
		return "", invalid("public_key: a PEM block %q, not \"PUBLIC KEY\"; never send a private key", b.Type)
	}
	k, err := x509.ParsePKIXPublicKey(b.Bytes)
	if err != nil {
		return "", invalid("public_key: %s", err)
	}

	ok, want := false, ""
	switch alg {
	case app.KeyAlg_KEY_ALG_EDDSA:
		_, ok = k.(ed25519.PublicKey)
		want = "an Ed25519 key"
	case app.KeyAlg_KEY_ALG_ES256:
		v, is := k.(*ecdsa.PublicKey)
		ok, want = is && v.Curve == elliptic.P256(), "an ECDSA key on P-256"
	case app.KeyAlg_KEY_ALG_RS256:
		v, is := k.(*rsa.PublicKey)
		ok, want = is && v.N.BitLen() >= 2048 && v.N.BitLen() <= 8192, "an RSA key of 2048 to 8192 bits"
	}
	if !ok {
		return "", invalid("public_key: the alg needs %s", want)
	}

	der, err := x509.MarshalPKIXPublicKey(k)
	if err != nil {
		return "", err
	}

	return string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})), nil
}

func random(n int) []byte {
	b := make([]byte, n)
	rand.Read(b) // never fails; see crypto/rand
	return b
}
