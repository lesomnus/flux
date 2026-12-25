// Package preview looks at the pages that messages link to, and says what they are.
//
// Which pages is up to whoever may write a message, so nothing here trusts a URL or what
// comes from one. What is to be looked at waits in a table, which the processes of a
// deployment empty together.
package preview

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"strings"
	"sync"
	"time"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/metrics"
	"github.com/lesomnus/flux/msg/ratelimit"
	"github.com/lesomnus/flux/msg/store"
)

const (
	// maxBusy is how many messages a process looks at at once.
	maxBusy = 16
	poll    = time.Second
	// jobTimeout is well under the time after which others take a job.
	jobTimeout = time.Minute

	// foundFor is how long a page is not asked again, and nothingFor one that had nothing
	// to show, or did not answer.
	foundFor   = 24 * time.Hour
	nothingFor = time.Hour
)

var (
	// hostRate is how fast a process asks one host for pages, and imageRate for images.
	hostRate  = ratelimit.MustParse("60/m:5")
	imageRate = ratelimit.MustParse("20/s:40")
)

type Config struct {
	Store     *store.Store
	Directory directory.Directory
	Log       *slog.Logger
	// Metrics is where it is counted what came of it. Nil counts nothing.
	Metrics *metrics.Registry
	// URL is where browsers reach flux for images: https://files.example.com. Without it
	// boards that have them come through flux have none.
	URL string
	// Secrets sign the URLs of images, the first of them, and all are good.
	Secrets [][]byte
	// Private lets pages be at any address and port. It is for tests.
	Private bool
}

// Service looks at links while [Service.Run] does. A nil one does nothing.
type Service struct {
	Config
	fetch  *fetcher
	hosts  *ratelimit.Limiter[string]
	images *images
	nudge  chan struct{}
	slots  chan struct{}
	pages  *metrics.Counter
	full   *metrics.Counter
}

func New(c Config) *Service {
	if c.Log == nil {
		c.Log = slog.Default()
	}
	s := &Service{
		Config: c, fetch: newFetcher(c.Private), hosts: ratelimit.New[string](10_000),
		nudge: make(chan struct{}, 1), slots: make(chan struct{}, maxBusy),
		pages: c.Metrics.Counter("flux_preview_pages_total", "Links looked at: found, nothing, failed, remembered, blocked by the words of the board, or delayed for the sake of the host.", "result"),
		full:  c.Metrics.Counter("flux_preview_dropped_total", "Messages whose links are not looked at, as too many of the board wait."),
	}
	s.images = newImages(c)
	c.Metrics.Gauge("flux_preview_backlog", "Messages of the whole deployment whose links are yet to be looked at.", func() float64 {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		n, err := c.Store.PreviewBacklog(ctx)
		if err != nil {
			return math.NaN()
		}
		return float64(n)
	})
	return s
}

// Notify has the links looked at of an event that was just stored, if the board wants
// that. What cannot be written down is logged and lost.
func (s *Service) Notify(ctx context.Context, b *directory.Board, k store.RoomKey, e *store.Event) {
	if s == nil || b.Content.Previews == 0 {
		return
	}
	id := e.ID
	switch {
	case e.Type == store.TypeEdit && e.Target != nil:
		id = *e.Target // what it linked to before may be gone from it
	case e.Type != store.TypeMessage || !e.WantsPreviews() || e.Body == nil || len(Links(*e.Body, b.Content.Format, 1)) == 0:
		return
	}
	ok, err := s.Store.QueuePreview(ctx, k, id)
	if err != nil {
		s.Log.Warn("links not looked at", "error", err)
		return
	}
	if !ok {
		s.full.Inc()
		return
	}
	s.wake()
}

func (s *Service) wake() {
	select {
	case s.nudge <- struct{}{}:
	default:
	}
}

// Run looks at links until ctx ends.
func (s *Service) Run(ctx context.Context) {
	t := time.NewTicker(poll)
	defer t.Stop()
	var wg sync.WaitGroup
	defer wg.Wait()
	for down := false; ; {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-s.nudge:
		}
		free := cap(s.slots) - len(s.slots) // nobody else takes one
		if free == 0 {
			continue
		}
		jobs, err := s.Store.PreviewJobs(ctx, free)
		if err != nil {
			if !down && ctx.Err() == nil {
				s.Log.Warn("links not looked at", "error", err)
			}
			down = true
			continue
		}
		down = false
		for _, j := range jobs {
			s.slots <- struct{}{}
			wg.Go(func() {
				defer s.wake()
				defer func() { <-s.slots }()
				ctx, cancel := context.WithTimeout(ctx, jobTimeout)
				defer cancel()
				if err := s.work(ctx, j); err != nil && ctx.Err() == nil {
					s.Log.Warn("links not looked at", "error", err)
				}
			})
		}
	}
}

// work is for one message. One that ends with an error is tried again when others may
// take it.
func (s *Service) work(ctx context.Context, j store.PreviewJob) error {
	b, err := s.Directory.Board(ctx, j.Key.Board)
	if err != nil && !errors.Is(err, directory.ErrNotFound) {
		return err
	}
	if err != nil || b.Tenant != j.Key.Tenant || b.Content.Previews == 0 {
		return s.Store.FinishPreview(ctx, j) // the board is gone, or changed its mind
	}
	e, err := s.Store.PreviewSubject(ctx, j)
	if err != nil {
		return err
	}
	if e == nil {
		return s.Store.FinishPreview(ctx, j)
	}
	found := []*Preview{}
	if e.Body != nil {
		for _, link := range Links(*e.Body, b.Content.Format, b.Content.Previews) {
			p, wait, err := s.look(ctx, b, link)
			if err != nil {
				return err
			}
			if wait > 0 {
				s.pages.Inc("delayed")
				return s.Store.DelayPreview(ctx, j, wait)
			}
			if p != nil {
				found = append(found, p)
			}
		}
	}
	raw, err := json.Marshal(found)
	if err != nil {
		return err
	}
	if len(found) > 0 && !bytes.Equal(raw, e.Previews) || len(found) == 0 && e.Previews != nil {
		if err := s.Store.PutPreviews(ctx, j, raw); err != nil {
			return err
		}
	}
	return s.Store.FinishPreview(ctx, j)
}

// look finds what is behind a link, from memory if somebody of the tenant linked there
// lately. It returns how long to wait when the host was asked too often.
func (s *Service) look(ctx context.Context, b *directory.Board, link string) (*Preview, time.Duration, error) {
	u, err := parseURL(link)
	if err != nil {
		return nil, 0, nil
	}
	u.Fragment = ""
	hash := sha256.Sum256([]byte(u.String()))
	raw, known, err := s.Store.PreviewPage(ctx, b.Tenant, hash[:])
	if err != nil {
		return nil, 0, err
	}
	var p *Preview
	if known {
		s.pages.Inc("remembered")
		if raw != nil {
			if err := json.Unmarshal(raw, &p); err != nil {
				return nil, 0, err
			}
		}
	} else {
		if wait, ok := s.hosts.Allow(strings.ToLower(u.Hostname()), hostRate); !ok {
			return nil, max(wait, time.Second), nil
		}
		result, life := "found", foundFor
		p, err = s.fetch.page(ctx, u.String())
		if ctx.Err() != nil {
			return nil, 0, ctx.Err()
		}
		if err != nil {
			result, life = "failed", nothingFor
			s.Log.Debug("page not looked at", "error", err)
		} else if p == nil {
			result, life = "nothing", nothingFor
		}
		s.pages.Inc(result)
		raw = nil
		if p != nil {
			if raw, err = json.Marshal(p); err != nil {
				return nil, 0, err
			}
		}
		if err := s.Store.PutPreviewPage(ctx, b.Tenant, hash[:], raw, life); err != nil {
			return nil, 0, err
		}
	}
	if p == nil {
		return nil, 0, nil
	}
	// What a page says is not what somebody wrote, and is not kept for staff to look at.
	list, err := s.Store.Blocklist(ctx, b.Tenant, b.ID)
	if err != nil {
		return nil, 0, err
	}
	if text := p.Title + "\n" + p.Description + "\n" + p.SiteName; list != nil {
		if action, masked := list.Check(text); action != "" || masked != text {
			s.pages.Inc("blocked")
			return nil, 0, nil
		}
	}
	p.URL = link
	if p.Image != nil {
		switch b.Content.PreviewImages {
		case directory.ImagesNone:
			p.Image = nil
		case directory.ImagesProxied:
			if p.Image.URL = s.images.url(b.ID, p.Image.URL); p.Image.URL == "" {
				p.Image = nil
			}
		}
	}
	return p, 0, nil
}
