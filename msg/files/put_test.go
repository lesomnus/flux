package files

import (
	"os"
	"testing"
)

func TestStore(t *testing.T) {
	dir, err := NewDir(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	backends := map[string]Backend{"dir": dir}
	if at := os.Getenv("FLUX_TEST_S3_URL"); at != "" {
		s3, err := NewS3(S3Config{URL: at, AccessKey: "flux", SecretKey: "flux-secret-key"})
		if err != nil {
			t.Fatal(err)
		}
		backends["s3"] = s3
	}
	for name, b := range backends {
		t.Run(name, func(t *testing.T) {
			if err := b.Check(t.Context()); err != nil {
				t.Fatal(err)
			}
			s, err := New(Config{Backend: b, URL: "http://x.example", Secrets: [][]byte{[]byte("s")}})
			if err != nil {
				t.Fatal(err)
			}
			key := Key("emoji", "0198c0de-0000-7000-8000-000000000001")
			if err := s.Store(t.Context(), key, "image/png", []byte("bytes")); err != nil {
				t.Fatal(err)
			}
			if size, err := b.Size(t.Context(), key); err != nil || size != 5 {
				t.Error(size, err)
			}
		})
	}
}
