package preview

import (
	"context"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/lesomnus/flux/msg/webhook"
)

const (
	// UserAgent is what sites are told.
	UserAgent = "Mozilla/5.0 (compatible; flux-preview/1)"

	pageTimeout  = 5 * time.Second
	imageTimeout = 10 * time.Second
	// maxPage is how much of a page is read, unpacked.
	maxPage      = 512 << 10
	maxRedirects = 3
)

var errURL = errors.New("not a URL to look at")

// fetcher gets what visitors name, from the internet and from nowhere else.
type fetcher struct {
	client *http.Client
	// private is for tests: any address and any port.
	private bool
}

func newFetcher(private bool) *fetcher {
	f := &fetcher{private: private}
	f.client = &http.Client{
		// No proxy: the address that is looked at would be the proxy's. No cookies either.
		Transport: &http.Transport{
			DialContext: webhook.Dial(pageTimeout, private), TLSHandshakeTimeout: pageTimeout, ForceAttemptHTTP2: true,
			MaxIdleConns: 64, MaxIdleConnsPerHost: 2, MaxConnsPerHost: 8, IdleConnTimeout: 10 * time.Second,
			MaxResponseHeaderBytes: 64 << 10,
		},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			req.Header.Del("Referer")
			if len(via) > maxRedirects {
				return errors.New("too many redirects")
			}
			return f.check(req.URL)
		},
	}
	return f
}

// parseURL reads a link that somebody wrote.
func parseURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || len(raw) > maxURL || u.Hostname() == "" || u.User != nil || u.Scheme != "http" && u.Scheme != "https" {
		return nil, errURL
	}
	return u, nil
}

// check is asked of every URL before it is, those of redirects among them. The address
// behind the name is looked at by [webhook.Dial], when it is connected to.
func (f *fetcher) check(u *url.URL) error {
	if u.User != nil || u.Scheme != "http" && u.Scheme != "https" || u.Hostname() == "" {
		return errURL
	}
	// Other ports are other services, and no visitor is to find out which there are.
	if p := u.Port(); !f.private && p != "" && !(u.Scheme == "http" && p == "80") && !(u.Scheme == "https" && p == "443") {
		return errURL
	}
	return nil
}

func (f *fetcher) get(ctx context.Context, u *url.URL, accept string) (*http.Response, error) {
	if err := f.check(u); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", UserAgent)
	req.Header.Set("Accept", accept)
	return f.client.Do(req)
}

// page reads what a page says of itself. It is nil without an error when that is nothing.
func (f *fetcher) page(ctx context.Context, raw string) (*Preview, error) {
	u, err := parseURL(raw)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, pageTimeout)
	defer cancel()
	res, err := f.get(ctx, u, "text/html")
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	typ := res.Header.Get("Content-Type")
	if media, _, _ := mime.ParseMediaType(typ); res.StatusCode != http.StatusOK || !strings.EqualFold(media, "text/html") {
		return nil, nil
	}
	return parse(io.LimitReader(res.Body, maxPage), typ, res.Request.URL), nil
}
