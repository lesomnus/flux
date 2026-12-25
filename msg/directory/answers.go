package directory

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/sha256"
	"errors"
	"log/slog"
	"time"
)

// Answers is where a [Remote] keeps what it was told, for one that starts while the control
// plane is away. The store is one. A name that is not there is a nil and no error.
type Answers interface {
	KeepAnswer(ctx context.Context, name string, sealed []byte) error
	Answer(ctx context.Context, name string) (sealed []byte, at time.Time, err error)
	DropAnswer(ctx context.Context, name string) error
}

// answersTimeout is of a call to [Answers].
const answersTimeout = 2 * time.Second

// sealer encrypts answers, since tenants' secrets are in them. The first key encrypts, and
// all of them decrypt.
type sealer struct {
	answers Answers
	keys    []cipher.AEAD
	log     *slog.Logger
}

func newSealer(a Answers, secrets [][]byte, log *slog.Logger) (*sealer, error) {
	if len(secrets) == 0 {
		return nil, errors.New("directory: no secret to keep answers with")
	}
	s := &sealer{answers: a, log: log}
	for _, secret := range secrets {
		key, err := hkdf.Key(sha256.New, secret, nil, "flux directory answers", 32)
		if err != nil {
			return nil, err
		}
		block, err := aes.NewCipher(key)
		if err != nil {
			return nil, err
		}
		aead, err := cipher.NewGCMWithRandomNonce(block)
		if err != nil {
			return nil, err
		}
		s.keys = append(s.keys, aead)
	}
	return s, nil
}

// keptOf is what is kept of one kind of thing.
type keptOf struct {
	*sealer
	kind string
}

func (s *sealer) of(kind string) *keptOf { return &keptOf{s, kind} }

func (k *keptOf) try(id string, f func(ctx context.Context, name string) error) {
	ctx, cancel := context.WithTimeout(context.Background(), answersTimeout)
	defer cancel()
	if err := f(ctx, k.kind+"/"+id); err != nil {
		k.log.Warn("what the control plane said is not kept, or not found", "kind", k.kind, "id", id, "error", err)
	}
}

// keep authenticates the name with the answer, so that none passes for another.
func (k *keptOf) keep(id string, answer []byte) {
	k.try(id, func(ctx context.Context, name string) error {
		return k.answers.KeepAnswer(ctx, name, k.keys[0].Seal(nil, nil, answer, []byte(name)))
	})
}

func (k *keptOf) drop(id string) { k.try(id, k.answers.DropAnswer) }

// find is nil when there is no answer that can be read.
func (k *keptOf) find(id string) (answer []byte, at time.Time) {
	k.try(id, func(ctx context.Context, name string) error {
		sealed, then, err := k.answers.Answer(ctx, name)
		if err != nil || sealed == nil {
			return err
		}
		for _, key := range k.keys {
			if answer, err = key.Open(nil, nil, sealed, []byte(name)); err == nil {
				at = then
				return nil
			}
		}
		return err
	})
	return answer, at
}
