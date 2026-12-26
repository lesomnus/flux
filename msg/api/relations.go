package api

import (
	"net/http"

	"github.com/lesomnus/flux/msg/store"
)

// getRelations lists the events that relate to one. They are shown as in the log of the room.
func (s *Server) getRelations(_ http.ResponseWriter, r *http.Request, q *request) (any, error) {
	limit, err := readLimit(r)
	if err != nil {
		return nil, err
	}
	v := r.URL.Query()
	rq := store.RelationsQuery{
		Target: r.PathValue("event"), Type: v.Get("type"), Key: v.Get("key"),
		Cursor: v.Get("cursor"), Limit: limit, Floor: q.member.Floor,
	}
	switch {
	case !uuidPattern.MatchString(rq.Target):
		return nil, refuse("invalid", "not an event id")
	case rq.Type != "" && !store.Relates(rq.Type):
		return nil, refuse("invalid", rq.Type+" is not listed here")
	case rq.Key != "" && rq.Type != "" && rq.Type != store.TypeReaction:
		return nil, refuse("invalid", "only m.reaction has a key")
	}
	if rq.Own, err = s.shadows(r.Context(), q); err != nil {
		return nil, err
	}
	es, next, err := s.Store.Relations(r.Context(), q.key, rq)
	if err != nil {
		return nil, err
	}
	s.show(r.Context(), q, es)
	for _, e := range es {
		e.HideMine()
	}
	return page("events", es, next, nil)
}
