package api

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/search"
	"github.com/lesomnus/flux/msg/store"
)

// Searcher is what finds messages. The [store.Store] is one. Another engine would
// follow the logs on its own; nothing here tells it what is written.
type Searcher interface {
	Search(ctx context.Context, q store.SearchQuery) (*store.SearchPage, error)
}

func (s *Server) searchRoutes() {
	const board = "/v1/boards/{board}"
	s.mux.HandleFunc("GET "+board+"/search", s.onBoard(true, func(r *http.Request, q *request) (any, error) {
		return s.searchBoard(r, q, r.URL.Query().Get("room"))
	}))
	s.mux.HandleFunc("GET "+board+"/rooms/{room}/search", s.onBoard(true, func(r *http.Request, q *request) (any, error) {
		room := r.PathValue("room")
		if err := checkRoom(room); err != nil {
			return nil, err
		}
		return s.searchBoard(r, q, room)
	}))
}

var errNoSearch = refuse("forbidden", "the board has no search")

func (s *Server) searchBoard(r *http.Request, q *request, room string) (any, error) {
	if !q.board.Features.Search {
		return nil, errNoSearch
	}
	if room != "" {
		if err := checkRoom(room); err != nil {
			return nil, err
		}
	}
	if p := q.participant(); p == nil {
		if err := s.limitAddress(s.limits.searchers, s.Limits.Searches, r); err != nil {
			return nil, err
		}
	} else if wait, ok := s.limits.searches.Allow(participantKey{q.key.Tenant, q.key.Board, p.ID}, s.Limits.Searches); !ok {
		s.metrics.refused.Inc("search")
		return nil, limited("you are searching too fast", wait)
	}
	page, err := s.search(r.Context(), r, store.SearchQuery{
		Tenant: q.key.Tenant, Board: q.key.Board, Room: room, Cursor: r.URL.Query().Get("before"),
		Reader: store.ReaderOf(q.board, q.sess),
	})
	if err != nil {
		return nil, err
	}
	// Readers know what board they are on.
	type found struct {
		Room    string       `json:"room"`
		Event   *store.Event `json:"event"`
		Matches [][2]int     `json:"matches"`
	}
	es := make([]*store.Event, len(page.Results))
	for i, f := range page.Results {
		es[i] = f.Event
	}
	s.nameSenders(r.Context(), q.board, es...) // all with one query
	out := make([]found, len(page.Results))
	for i, f := range page.Results {
		s.link(r.Context(), q.board, f.Room, f.Event)
		out[i] = found{f.Room, f.Event, f.Matches}
	}
	return searched(out, page), nil
}

func searched(results any, p *store.SearchPage) any {
	out := map[string]any{"results": results, "complete": p.Complete}
	if p.Next != "" {
		out["next"] = p.Next
	}
	return out
}

// search reads the query and the limit of a call and looks for it.
func (s *Server) search(ctx context.Context, r *http.Request, sq store.SearchQuery) (*store.SearchPage, error) {
	var err error
	if sq.Limit, err = readLimit(r); err != nil {
		return nil, err
	}
	sq.Query, err = search.Parse(r.URL.Query().Get("q"))
	switch {
	case errors.Is(err, search.ErrTooLong):
		return nil, refuse("too_large", err.Error())
	case err != nil:
		return nil, refuse("invalid", err.Error())
	}
	start := time.Now()
	page, err := s.Search.Search(ctx, sq)
	s.metrics.searchTime.Observe(time.Since(start))
	switch {
	case ctx.Err() != nil:
		s.metrics.searches.Inc("left")
	case err != nil:
		s.metrics.searches.Inc(codeOf(err))
	case len(page.Results) == 0:
		s.metrics.searches.Inc("nothing")
	default:
		s.metrics.searches.Inc("found")
	}
	return page, err
}

// adminSearch is over the boards of the tenant that have search.
func (s *Server) adminSearch(ctx context.Context, c *staffCall) (any, error) {
	mq, err := c.matterQuery()
	if err != nil {
		return nil, err
	}
	if mq.Board != "" {
		b, err := s.boardOf(ctx, mq.Board, func(t string) bool { return t == c.tenant })
		if err != nil {
			return nil, err
		}
		if !b.Features.Search {
			return nil, errNoSearch
		}
		s.wantSearch(ctx, b)
	}
	who, err := s.staffReader(ctx, c.tenant)
	if err != nil {
		return nil, err
	}
	page, err := s.search(ctx, c.Request, store.SearchQuery{
		Tenant: c.tenant, Board: mq.Board, Room: mq.Room, Participant: mq.Participant, Cursor: mq.Cursor, Reader: who,
	})
	if err != nil {
		return nil, err
	}
	err = logLooksAt(ctx, s, c, page.Results, func(f store.Found) (string, string) { return f.Board, f.Room })
	if err != nil {
		return nil, err
	}
	for _, f := range page.Results {
		s.linkFiles(f.Board, false, f.Event)
		s.nameSendersOn(ctx, f.Board, f.Event)
	}
	return searched(page.Results, page), nil
}

// wantSearch has a board that turned search on indexed. Whatever asks for the board
// does it, since the directory does not tell what changed.
func (s *Server) wantSearch(ctx context.Context, b *directory.Board) {
	if !b.Features.Search {
		return
	}
	if err := s.Store.WantSearch(ctx, b.Tenant, b.ID); err != nil && ctx.Err() == nil {
		s.Log.Warn("board not made searchable", "board", b.ID, "error", err)
	}
}
