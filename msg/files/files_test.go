package files

import (
	"bytes"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

// The example of "Authenticating Requests: Using Query Parameters" in the documentation
// of S3.
func TestPresign(t *testing.T) {
	s, err := NewS3(S3Config{
		URL: "https://examplebucket.s3.amazonaws.com", AccessKey: "AKIAIOSFODNN7EXAMPLE",
		SecretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
	})
	if err != nil {
		t.Fatal(err)
	}
	at := time.Date(2013, 5, 24, 0, 0, 0, 0, time.UTC)
	got := s.presign("GET", s.inside, "test.txt", at, 24*time.Hour, nil, nil)
	const want = "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256" +
		"&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z" +
		"&X-Amz-Expires=86400&X-Amz-SignedHeaders=host" +
		"&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"
	if got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	for _, c := range []S3Config{{URL: "https://b"}, {URL: "ftp://b", AccessKey: "a", SecretKey: "s"}, {AccessKey: "a", SecretKey: "s"}} {
		if _, err := NewS3(c); err == nil {
			t.Errorf("%+v is accepted", c)
		}
	}
}

func TestLinks(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	make := func(secrets ...string) *Service {
		c := Config{URL: "https://files.example/x/", TTL: time.Hour}
		for _, s := range secrets {
			c.Secrets = append(c.Secrets, []byte(s))
		}
		s, err := New(c)
		if err != nil {
			t.Fatal(err)
		}
		s.now = func() time.Time { return now }
		return s
	}
	s := make("one")
	if got := s.URL("b", "id", "a b?.png", Public); got != "https://files.example/x/v1/boards/b/files/id/a%20b%3F.png" {
		t.Error(got)
	}
	query := func(link string) url.Values {
		u, err := url.Parse(link)
		if err != nil {
			t.Fatal(err)
		}
		return u.Query()
	}
	q := query(s.URL("b", "id", "x", Signed))
	if got := s.Verify("b", "id", q); got != Signed {
		t.Errorf("%q", got)
	}
	// Another secret comes first now, and the old one is still good.
	if make("two", "one").Verify("b", "id", q) != Signed || make("two").Verify("b", "id", q) != Public {
		t.Error("secrets are not rotated")
	}
	for name, got := range map[string]Link{
		"another board": s.Verify("c", "id", q),
		"another file":  s.Verify("b", "ie", q),
		"nothing":       s.Verify("b", "id", nil),
	} {
		if got != Public {
			t.Errorf("%s: %q", name, got)
		}
	}
	q.Set("for", "held")
	if s.Verify("b", "id", q) != Public {
		t.Error("a link was made into another")
	}
	q = query(s.URL("b", "id", "x", Held))
	if s.Verify("b", "id", q) != Held {
		t.Error("held")
	}
	// It lives half an hour at least and an hour at most, and is the same meanwhile.
	first := s.URL("b", "id", "x", Signed)
	q, start := query(first), now
	for d := time.Duration(0); d <= time.Hour; d += time.Minute {
		now = start.Add(d)
		ok := s.Verify("b", "id", q) == Signed
		if d < 30*time.Minute && !ok || d == time.Hour && ok {
			t.Errorf("after %v: %v", d, ok)
		}
	}
	if q := query(s.UploadURL("b", "id", now.Add(time.Minute))); s.Verify("b", "id", q) != Upload {
		t.Error("upload")
	}
}

func TestTreat(t *testing.T) {
	for typ, served := range map[string]string{
		"image/png": "image/png", "video/mp4": "video/mp4",
		"image/svg+xml": "", "text/html": "", "application/xhtml+xml": "", "application/pdf": "", "text/plain": "", "text/xml": "",
	} {
		disposition := "inline"
		if served == "" {
			served, disposition = "application/octet-stream", "attachment"
		}
		got := Treat("x", typ, false)
		if got.Type != served || !strings.HasPrefix(got.Disposition, disposition+";") || !strings.HasPrefix(got.CacheControl, "private") {
			t.Errorf("%s: %+v", typ, got)
		}
	}
	got := Treat("고양이 \"1\".png", "image/png", true)
	if got.Disposition != `inline; filename="___ _1_.png"; filename*=UTF-8''%EA%B3%A0%EC%96%91%EC%9D%B4%20%221%22.png` ||
		!strings.HasPrefix(got.CacheControl, "public") {
		t.Error(got)
	}
}

func TestClean(t *testing.T) {
	for in, want := range map[string]string{
		"cat.png": "cat.png", `C:\me\cat.png`: "cat.png", "../../etc/passwd": "passwd", "": "file", "..": "file", "/": "file",
		"a\r\nb\x00.png": "ab.png", "gnp.\u202egpj.exe": "gnp.gpj.exe", " 고양이.png ": "고양이.png",
	} {
		if got, err := CleanName(in); err != nil || got != want {
			t.Errorf("%q: %q %v", in, got, err)
		}
	}
	for _, in := range []string{"\xff", strings.Repeat("x", 256)} {
		if got, err := CleanName(in); err == nil {
			t.Errorf("%q is accepted as %q", in, got)
		}
	}
	for in, want := range map[string]string{"": "application/octet-stream", "Image/PNG": "image/png", "text/html; charset=utf-8": "text/html"} {
		if got, err := CleanType(in); err != nil || got != want {
			t.Errorf("%q: %q %v", in, got, err)
		}
	}
	for _, in := range []string{"png", "a b/c", "image/", "image/png\r\nX: y"} {
		if got, err := CleanType(in); err == nil {
			t.Errorf("%q is accepted as %q", in, got)
		}
	}
}

func TestShape(t *testing.T) {
	var b bytes.Buffer
	png.Encode(&b, image.NewGray(image.Rect(0, 0, 30, 20)))
	// The head of a WebP of 3 by 2 pixels, in its lossless form.
	webp := []byte("RIFF\x1a\x00\x00\x00WEBPVP8L\x0d\x00\x00\x00\x2f\x02\x40\x00\x00\x00\x00\x00\x00")
	for _, tt := range []struct {
		in   []byte
		w, h int
	}{{b.Bytes(), 30, 20}, {b.Bytes()[:40], 30, 20}, {webp, 3, 2}, {[]byte("<svg/>"), 0, 0}, {nil, 0, 0}} {
		if w, h := Shape(bytes.NewReader(tt.in)); w != tt.w || h != tt.h {
			t.Errorf("%.10q: %d x %d", tt.in, w, h)
		}
	}
}

func TestDir(t *testing.T) {
	d, err := NewDir(t.TempDir() + "/deep/er")
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	if err := d.Check(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := d.Size(ctx, "b/1"); err != ErrNotFound {
		t.Error(err)
	}
	for _, body := range []string{"1234", "123456"} {
		if _, _, err := d.Put(ctx, "b/1", strings.NewReader(body), 5); err != ErrSize {
			t.Errorf("%s: %v", body, err)
		}
	}
	if _, err := d.Size(ctx, "b/1"); err != ErrNotFound {
		t.Error("half a file is there")
	}
	if _, _, err := d.Put(ctx, "b/1", strings.NewReader("12345"), 5); err != nil {
		t.Fatal(err)
	}
	if n, err := d.Size(ctx, "b/1"); n != 5 || err != nil {
		t.Error(n, err)
	}
	left, _ := os.ReadDir(d.at(temporary))
	if len(left) > 0 {
		t.Error("uploads left behind")
	}
	for range 2 {
		if err := d.Delete(ctx, "b/1"); err != nil {
			t.Error(err)
		}
	}
	if err := d.Serve(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil), "b/1", Treatment{}); err != ErrNotFound {
		t.Error(err)
	}
}

func TestS3(t *testing.T) {
	at := os.Getenv("FLUX_TEST_S3_URL")
	if at == "" {
		t.Skip("FLUX_TEST_S3_URL is not set; run scripts/test.sh")
	}
	c := S3Config{URL: at, AccessKey: "flux", SecretKey: "flux-secret-key"}
	s, err := NewS3(c)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	if err := s.Check(ctx); err != nil {
		t.Fatal(err)
	}
	for name, bad := range map[string]S3Config{
		"NoSuchBucket":          {URL: at + "-not", AccessKey: "flux", SecretKey: "flux-secret-key"},
		"SignatureDoesNotMatch": {URL: at, AccessKey: "flux", SecretKey: "x"},
	} {
		b, _ := NewS3(bad)
		if err := b.Check(ctx); err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("want %s, got %v", name, err)
		}
	}

	put := func(link, typ, body string) int {
		t.Helper()
		req, _ := http.NewRequest("PUT", link, strings.NewReader(body))
		req.Header.Set("Content-Type", typ)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res.StatusCode
	}
	key := Key("b", uuid.NewString())
	link := s.Upload(key, "image/png", 5, time.Minute)
	for _, body := range []string{"123456", "1234", ""} {
		if got := put(link, "image/png", body); got < 400 {
			t.Errorf("%q: %d", body, got)
		}
	}
	if got := put(link, "text/html", "12345"); got != 403 {
		t.Errorf("another type: %d", got)
	}
	if got := put(strings.Replace(link, "/b/", "/c/", 1), "image/png", "12345"); got != 403 {
		t.Errorf("another key: %d", got)
	}
	if _, err := s.Size(ctx, key); err != ErrNotFound {
		t.Errorf("something is there: %v", err)
	}
	if got := put(link, "image/png", "12345"); got != 200 {
		t.Fatalf("%d", got)
	}
	if n, err := s.Size(ctx, key); n != 5 || err != nil {
		t.Error(n, err)
	}
	short := s.Upload(key, "image/png", 5, time.Second)
	time.Sleep(2100 * time.Millisecond)
	if got := put(short, "image/png", "12345"); got != 403 {
		t.Errorf("an old link: %d", got)
	}

	w := httptest.NewRecorder()
	how := Treat(`a "고".html`, "text/html", false)
	if err := s.Serve(w, httptest.NewRequest("GET", "/", nil), key, how); err != nil || w.Code != 302 {
		t.Fatal(w.Code, err)
	}
	res, err := http.Get(w.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if string(body) != "12345" || res.Header.Get("Content-Type") != "application/octet-stream" ||
		res.Header.Get("Content-Disposition") != how.Disposition || res.Header.Get("Cache-Control") != how.CacheControl {
		t.Errorf("%d %s %v", res.StatusCode, body, res.Header)
	}

	for range 2 {
		if err := s.Delete(ctx, key); err != nil {
			t.Error(err)
		}
	}
	if _, err := s.Size(ctx, key); err != ErrNotFound {
		t.Error(err)
	}
}

// What fails is logged, and a signed URL is good for whoever reads the log.
func TestErrorsHaveNoSignedURL(t *testing.T) {
	s, err := NewS3(S3Config{URL: "http://127.0.0.1:1/bucket", AccessKey: "a", SecretKey: "s"})
	if err != nil {
		t.Fatal(err)
	}
	_, size := s.Size(t.Context(), "b/id")
	for _, err := range []error{s.Check(t.Context()), size, s.Delete(t.Context(), "b/id")} {
		if err == nil || strings.Contains(err.Error(), "X-Amz") {
			t.Error(err)
		}
	}
}
