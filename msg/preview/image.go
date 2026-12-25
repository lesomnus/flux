package preview

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/ratelimit"
)

const (
	// maxImage is of an image that goes through here.
	maxImage = 5 << 20
	// maxImages is how many go through a process at once.
	maxImages = 32
	// imageFor is how long a browser or a CDN may keep one, in seconds.
	imageFor = 24 * 60 * 60
)

// shown are the types of images that go through. None of them can carry a script.
var shown = map[string]bool{
	"image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true, "image/avif": true,
}

// Reasons why there is no image.
var (
	ErrSignature = errors.New("preview: the link is not one of this server")
	ErrBusy      = errors.New("preview: too many images at once")
	ErrNoImage   = errors.New("preview: there is no image to show")
)

// images signs the URLs of images, so that nobody has flux get others.
type images struct {
	base  string
	keys  [][]byte
	slots chan struct{}
	hosts *ratelimit.Limiter[string]
	count *metrics.Counter
}

func newImages(c Config) *images {
	i := &images{
		base: strings.TrimRight(c.URL, "/"), slots: make(chan struct{}, maxImages), hosts: ratelimit.New[string](10_000),
		count: c.Metrics.Counter("flux_preview_images_total", "Images of previews asked for: shown, refused, busy or failed.", "result"),
	}
	for _, secret := range c.Secrets {
		h := hmac.New(sha256.New, secret)
		h.Write([]byte("flux preview images"))
		i.keys = append(i.keys, h.Sum(nil))
	}
	return i
}

func (i *images) url(board, image string) string {
	if i.base == "" || len(i.keys) == 0 {
		return ""
	}
	return i.base + "/v1/boards/" + board + "/preview-image?" + url.Values{"url": {image}, "sig": {signature(i.keys[0], board, image)}}.Encode()
}

// ImageURL is where a board has the image at another URL from, or empty.
func (s *Service) ImageURL(board, image string) string { return s.images.url(board, image) }

func signature(key []byte, board, image string) string {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(board + "\n" + image))
	return base64.RawURLEncoding.EncodeToString(h.Sum(nil)[:16])
}

func (i *images) signed(board, image, sig string) bool {
	for _, key := range i.keys {
		if hmac.Equal([]byte(sig), []byte(signature(key, board, image))) {
			return true
		}
	}
	return false
}

// ServeImage gets the image of a preview from where it is and passes it on. Nothing was
// written when it returns an error.
func (s *Service) ServeImage(w http.ResponseWriter, r *http.Request, board string) (err error) {
	q := r.URL.Query()
	image := q.Get("url")
	if !s.images.signed(board, image, q.Get("sig")) {
		s.images.count.Inc("refused")
		return ErrSignature
	}
	u, err := parseURL(image)
	if err != nil {
		return ErrNoImage
	}
	select {
	case s.images.slots <- struct{}{}:
		defer func() { <-s.images.slots }()
	default:
		s.images.count.Inc("busy")
		return ErrBusy
	}
	if _, ok := s.images.hosts.Allow(strings.ToLower(u.Hostname()), imageRate); !ok {
		s.images.count.Inc("busy")
		return ErrBusy
	}
	ctx, cancel := context.WithTimeout(r.Context(), imageTimeout)
	defer cancel()
	res, err := s.fetch.get(ctx, u, "image/avif,image/webp,image/png,image/jpeg,image/gif")
	if err != nil {
		s.images.count.Inc("failed")
		s.Log.Debug("image not shown", "error", err)
		return ErrNoImage
	}
	defer res.Body.Close()
	typ, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if res.StatusCode != http.StatusOK || !shown[typ] || res.ContentLength > maxImage {
		s.images.count.Inc("failed")
		return ErrNoImage
	}
	h := w.Header()
	h.Set("Content-Type", typ)
	h.Set("Cache-Control", "public, max-age="+strconv.Itoa(imageFor))
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	h.Set("Cross-Origin-Resource-Policy", "cross-origin")
	if res.ContentLength > 0 {
		h.Set("Content-Length", strconv.FormatInt(res.ContentLength, 10))
	}
	n, err := io.Copy(w, io.LimitReader(res.Body, maxImage+1))
	if err != nil || n > maxImage {
		s.images.count.Inc("failed")
		panic(http.ErrAbortHandler) // or half an image would be kept as if it were whole
	}
	s.images.count.Inc("shown")
	return nil
}
