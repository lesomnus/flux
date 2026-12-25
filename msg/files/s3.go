package files

import (
	"cmp"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	s3Timeout = 5 * time.Second
	// s3Window is how long redirections to the store are the same, and may be cached.
	// They are good for three times as long, so one from a cache is good for a while.
	s3Window = 5 * time.Minute
)

type S3Config struct {
	// URL is of the bucket as flux reaches it, with the bucket in the host or in the
	// path: https://bucket.s3.eu-central-1.amazonaws.com, http://minio:9000/bucket
	URL string
	// PublicURL is of the bucket as browsers reach it. Empty is URL.
	PublicURL string
	Region    string
	AccessKey string
	SecretKey string
}

// S3 is a bucket of an S3-compatible object store. Every call to it, of flux and of
// browsers, is a URL signed with AWS Signature Version 4, which is all that is needed
// of an SDK.
type S3 struct {
	inside, outside *url.URL
	region          string
	access, secret  string
	client          *http.Client
	now             func() time.Time
}

func NewS3(c S3Config) (*S3, error) {
	s := &S3{
		region: cmp.Or(c.Region, "us-east-1"), access: c.AccessKey, secret: c.SecretKey,
		client: &http.Client{Timeout: s3Timeout}, now: time.Now,
	}
	if c.AccessKey == "" || c.SecretKey == "" {
		return nil, errors.New("files: S3 needs an access key and a secret key")
	}
	for _, p := range []struct {
		to   **url.URL
		from string
	}{{&s.inside, c.URL}, {&s.outside, cmp.Or(c.PublicURL, c.URL)}} {
		u, err := url.Parse(p.from)
		if err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Host == "" || u.RawQuery != "" {
			return nil, fmt.Errorf("files: %q is not the URL of a bucket", p.from)
		}
		// A client leaves the usual port out of the Host that is signed.
		if port := u.Port(); u.Scheme == "http" && port == "80" || u.Scheme == "https" && port == "443" {
			u.Host = strings.TrimSuffix(u.Host, ":"+port)
		}
		u.Path = strings.TrimRight(u.Path, "/")
		*p.to = u
	}
	return s, nil
}

// presign makes a URL for one request. The headers have to be sent as they are here.
func (s *S3) presign(method string, bucket *url.URL, key string, at time.Time, life time.Duration, headers, query map[string]string) string {
	at = at.UTC()
	day, stamp := at.Format("20060102"), at.Format("20060102T150405Z")
	scope := day + "/" + s.region + "/s3/aws4_request"

	signed := map[string]string{"host": bucket.Host}
	for k, v := range headers {
		signed[strings.ToLower(k)] = v
	}
	names := slices.Sorted(maps.Keys(signed))
	var canonical strings.Builder
	for _, name := range names {
		canonical.WriteString(name + ":" + signed[name] + "\n")
	}

	params := map[string]string{
		"X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": s.access + "/" + scope, "X-Amz-Date": stamp,
		"X-Amz-Expires": strconv.Itoa(int(life / time.Second)), "X-Amz-SignedHeaders": strings.Join(names, ";"),
	}
	maps.Copy(params, query)
	var pairs []string
	for _, k := range slices.Sorted(maps.Keys(params)) {
		pairs = append(pairs, escape(k)+"="+escape(params[k]))
	}
	segments := strings.Split(bucket.Path+"/"+key, "/")
	for i := range segments {
		segments[i] = escape(segments[i])
	}
	where, rawQuery := strings.Join(segments, "/"), strings.Join(pairs, "&")

	request := strings.Join([]string{method, where, rawQuery, canonical.String(), strings.Join(names, ";"), "UNSIGNED-PAYLOAD"}, "\n")
	sum := sha256.Sum256([]byte(request))
	mac := []byte("AWS4" + s.secret)
	for _, part := range []string{day, s.region, "s3", "aws4_request", "AWS4-HMAC-SHA256\n" + stamp + "\n" + scope + "\n" + hex.EncodeToString(sum[:])} {
		h := hmac.New(sha256.New, mac)
		h.Write([]byte(part))
		mac = h.Sum(nil)
	}
	return bucket.Scheme + "://" + bucket.Host + where + "?" + rawQuery + "&X-Amz-Signature=" + hex.EncodeToString(mac)
}

// escape is the encoding that signatures are made over: all but unreserved characters.
func escape(s string) string {
	var b strings.Builder
	for i := range len(s) {
		c := s[i]
		if c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.IndexByte("-._~", c) >= 0 {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

// Upload signs the length as well, so the store takes no other.
func (s *S3) Upload(key, typ string, size int64, life time.Duration) string {
	return s.presign(http.MethodPut, s.outside, key, s.now(), life,
		map[string]string{"Content-Type": typ, "Content-Length": strconv.FormatInt(size, 10)}, nil)
}

func (s *S3) call(ctx context.Context, method, key string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, s.presign(method, s.inside, key, s.now(), time.Minute, nil, nil), nil)
	if err != nil {
		return nil, err
	}
	res, err := s.client.Do(req)
	// Such an error has the URL in it, which is signed, and ends up in the log.
	if e := (*url.Error)(nil); errors.As(err, &e) {
		return nil, fmt.Errorf("files: %s %s: %w", method, key, e.Err)
	}
	return res, err
}

// refusal reads what the store says is wrong.
func refusal(res *http.Response) (code string, err error) {
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 16<<10))
	var e struct {
		Code    string `xml:"Code"`
		Message string `xml:"Message"`
	}
	_ = xml.Unmarshal(raw, &e)
	return e.Code, fmt.Errorf("files: the object store answered %d %s %s", res.StatusCode, e.Code, e.Message)
}

// Check asks for something that is not there, which takes the bucket, the key and the
// permission to list, without which a missing file cannot be told from a forbidden one.
func (s *S3) Check(ctx context.Context) error {
	res, err := s.call(ctx, http.MethodGet, "flux-check")
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if code, err := refusal(res); code != "NoSuchKey" {
		return err
	}
	return nil
}

func (s *S3) Size(ctx context.Context, key string) (int64, error) {
	res, err := s.call(ctx, http.MethodHead, key)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK:
		return res.ContentLength, nil
	case http.StatusNotFound:
		return 0, ErrNotFound
	}
	_, err = refusal(res)
	return 0, err
}

func (s *S3) Delete(ctx context.Context, key string) error {
	res, err := s.call(ctx, http.MethodDelete, key)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode/100 == 2 || res.StatusCode == http.StatusNotFound {
		return nil
	}
	_, err = refusal(res)
	return err
}

// Serve sends the browser to the store, which answers with the headers that the URL has.
func (s *S3) Serve(w http.ResponseWriter, r *http.Request, key string, how Treatment) error {
	to := s.presign(http.MethodGet, s.outside, key, s.now().Truncate(s3Window), 3*s3Window, nil, map[string]string{
		"response-content-type": how.Type, "response-content-disposition": how.Disposition,
		"response-cache-control": how.CacheControl,
	})
	h := w.Header()
	h.Del("Content-Disposition")
	h.Del("Content-Type")
	who, _, _ := strings.Cut(how.CacheControl, ",")
	h.Set("Cache-Control", who+", max-age="+strconv.Itoa(int(s3Window/time.Second)))
	h.Set("Location", to)
	w.WriteHeader(http.StatusFound)
	return nil
}
