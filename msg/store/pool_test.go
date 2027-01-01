package store

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

func TestPoolSize(t *testing.T) {
	for url, want := range map[string]int32{
		"postgres://u:p@h/d":                  poolSize,
		"postgres://u:p@h/d?pool_max_conns=7": 7,
		"host=h user=u pool_max_conns=7":      7,
	} {
		c, err := poolConfig(url)
		if err != nil {
			t.Fatal(err)
		}
		if c.MaxConns != want {
			t.Errorf("%s: %d connections, want %d", url, c.MaxConns, want)
		}
	}
}

// A CA that is replaced in its file is the one of the next connection.
func TestCAReadAgain(t *testing.T) {
	first, second := testCA(t, "first"), testCA(t, "second")
	file := filepath.Join(t.TempDir(), "ca.crt")
	write := func(ca *x509.Certificate) {
		t.Helper()
		b := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: ca.Raw})
		if err := os.WriteFile(file, b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(first)
	c, err := poolConfig("postgres://u:p@db.example/d?sslmode=verify-full&sslrootcert=" + file)
	if err != nil {
		t.Fatal(err)
	}
	// As the pool does before it connects.
	next := func() *pgx.ConnConfig {
		t.Helper()
		cc := c.ConnConfig.Copy()
		if err := c.BeforeConnect(context.Background(), cc); err != nil {
			t.Fatal(err)
		}
		return cc
	}
	trusts := func(cc *pgx.ConnConfig, ca *x509.Certificate) bool {
		_, err := ca.Verify(x509.VerifyOptions{Roots: cc.TLSConfig.RootCAs})
		return err == nil
	}
	check := func(when string, trusted, not *x509.Certificate) {
		t.Helper()
		cc := next()
		if cc.TLSConfig.ServerName != "db.example" {
			t.Errorf("%s: the name to verify is %q", when, cc.TLSConfig.ServerName)
		}
		if !trusts(cc, trusted) || trusts(cc, not) {
			t.Errorf("%s: trusts %q: %v, %q: %v", when,
				trusted.Subject.CommonName, trusts(cc, trusted), not.Subject.CommonName, trusts(cc, not))
		}
	}
	check("at the start", first, second)
	write(second)
	check("after the file changed", second, first)

	// What cannot be read leaves the CA of the start.
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	check("without the file", first, second)
}

func testCA(t *testing.T, name string) *x509.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: name},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	ca, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return ca
}
