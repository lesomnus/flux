package push

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"net/url"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const (
	// recordSize is what every push service takes of a body. A message is one record.
	recordSize = 4096
	// maxPlain is what is left for the payload: the head of 86 bytes, the tag of 16 and the
	// byte that ends the padding are in the body as well.
	maxPlain = recordSize - 86 - 16 - 1
	saltSize = 16
	authSize = 16
	// tokenLife is of what a push service is shown. 24 hours is the most there may be.
	tokenLife = 12 * time.Hour
)

var b64 = base64.RawURLEncoding

// encrypt makes the body of a push message, which only the browser with these keys can
// read: RFC 8291, in the encoding of RFC 8188.
func encrypt(plain, p256dh, auth []byte) ([]byte, error) {
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	salt := make([]byte, saltSize)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	return seal(plain, p256dh, auth, key, salt)
}

// seal is [encrypt] with a given key and salt, neither of which may be used twice.
func seal(plain, p256dh, auth []byte, key *ecdh.PrivateKey, salt []byte) ([]byte, error) {
	if len(plain) > maxPlain {
		return nil, errors.New("push: the payload is too large")
	}
	browser, err := ecdh.P256().NewPublicKey(p256dh)
	if err != nil {
		return nil, err
	}
	shared, err := key.ECDH(browser)
	if err != nil {
		return nil, err
	}
	own := key.PublicKey().Bytes()
	aead, nonce, err := contentKey(shared, auth, p256dh, own, salt)
	if err != nil {
		return nil, err
	}
	// salt, record size, length of the key id, key id
	out := make([]byte, 0, recordSize)
	out = append(out, salt...)
	out = binary.BigEndian.AppendUint32(out, recordSize)
	out = append(out, byte(len(own)))
	out = append(out, own...)
	// 2 ends the last record, and there is no padding: the length tells how long a name or
	// a text is, and no more.
	return aead.Seal(out, nonce, append(append([]byte(nil), plain...), 2), nil), nil
}

// contentKey derives what a record is sealed with.
func contentKey(shared, auth, browser, server, salt []byte) (cipher.AEAD, []byte, error) {
	info := "WebPush: info\x00" + string(browser) + string(server)
	ikm, err := hkdf.Key(sha256.New, shared, auth, info, 32)
	if err != nil {
		return nil, nil, err
	}
	cek, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, nil, err
	}
	nonce, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, nil, err
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, nil, err
	}
	aead, err := cipher.NewGCM(block)
	return aead, nonce, err
}

// newVAPIDKey makes the private key of a tenant.
func newVAPIDKey() ([]byte, error) {
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	return key.Bytes(), nil
}

// vapidPublic is the applicationServerKey for a private key.
func vapidPublic(private []byte) (string, error) {
	key, err := ecdh.P256().NewPrivateKey(private)
	if err != nil {
		return "", err
	}
	return b64.EncodeToString(key.PublicKey().Bytes()), nil
}

// vapid makes the Authorization of a push message: RFC 8292.
func vapid(endpoint, contact string, private []byte, now time.Time) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil {
		return "", err
	}
	key, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), private)
	if err != nil {
		return "", err
	}
	public, err := vapidPublic(private)
	if err != nil {
		return "", err
	}
	token, err := jwt.NewWithClaims(jwt.SigningMethodES256, jwt.MapClaims{
		"aud": u.Scheme + "://" + u.Host, "exp": now.Add(tokenLife).Unix(), "sub": contact,
	}).SignedString(key)
	if err != nil {
		return "", err
	}
	return "vapid t=" + token + ", k=" + public, nil
}

// decodeKey reads a key of a subscription, of so many bytes, with or without padding.
func decodeKey(s string, size int) ([]byte, error) {
	b, err := b64.DecodeString(strings.TrimRight(s, "="))
	if err == nil && len(b) != size {
		err = errors.New("a key of another length")
	}
	return b, err
}
