package main

import (
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"testing"
	"time"
)

func TestTheExamplesAreWarnedAbout(t *testing.T) {
	c := &config{}
	if got := c.careless(); len(got) != 0 {
		t.Error(got)
	}
	c.sessionSecrets, c.directory.token = "dev:only-for-development-0123456789abcdef", "development-directory-token-0000000"
	c.directory.file, c.webhooksInside, c.files.s3.SecretKey = "../../deploy/directory.example.yaml", true, "only-for-development"
	if got := c.careless(); len(got) != 5 {
		t.Error(got)
	}
}

// One that the server does not know by its looks is one that nobody is told of.
func TestTheExamplesAreKnown(t *testing.T) {
	secret := regexp.MustCompile(`(?m)(?:FLUX_SESSION_SECRETS|FLUX_DIRECTORY_TOKEN|FLUX_FILES_S3_SECRET_KEY|\bsecret|\btoken): *(\S+)`)
	n := 0
	for _, glob := range []string{"../../deploy/*.yaml"} {
		names, _ := filepath.Glob(glob)
		for _, name := range names {
			raw, err := os.ReadFile(name)
			if err != nil {
				t.Fatal(err)
			}
			for _, m := range secret.FindAllStringSubmatch(string(raw), -1) {
				if n++; !example(m[1]) {
					t.Errorf("%s: %s", name, m[0])
				}
			}
		}
	}
	if n < 8 {
		t.Errorf("found %d", n)
	}
}

// Whoever asked and never read held a goroutine and the answer for good.
func TestAClientThatDoesNotRead(t *testing.T) {
	done := make(chan error, 1)
	s := newServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, err := w.Write(make([]byte, 64<<20))
		done <- err
	}), nil)
	s.WriteTimeout /= 600
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go s.Serve(l)
	defer s.Close()
	c, err := net.Dial("tcp", l.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	io.WriteString(c, "GET / HTTP/1.1\r\nHost: x\r\n\r\n")
	select {
	case err := <-done:
		if err == nil {
			t.Error("all of it went out")
		}
	case <-time.After(10 * time.Second):
		t.Error("it still waits")
	}
}
