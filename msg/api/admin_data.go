package api

import (
	"bufio"
	"context"
	"io"
	"net/http"
	"time"

	"github.com/lesomnus/flux/msg/store"
)

const (
	// eraseTime and purgeTime are how long one call works before it answers that there is
	// more to do. They stay under what proxies wait.
	eraseTime = 20 * time.Second
	purgeTime = 40 * time.Second
	// lineTimeout is how long a client may take no more of an export.
	lineTimeout = time.Minute
)

// answered is what a [staffFunc] returns that wrote its answer itself.
var answered any = new(struct{ _ byte })

// lineWriter sends the lines of an export, and lets go of a client that stopped
// reading. The status goes out with the first of them.
type lineWriter struct {
	w       http.ResponseWriter
	rc      *http.ResponseController
	started bool
}

func (l *lineWriter) Write(p []byte) (int, error) {
	if !l.started {
		l.started = true
		l.w.Header().Set("Content-Type", "application/x-ndjson")
		l.w.Header().Set("X-Content-Type-Options", "nosniff")
		l.w.WriteHeader(http.StatusOK)
	}
	_ = l.rc.SetWriteDeadline(time.Now().Add(lineTimeout))
	return l.w.Write(p)
}

// stream answers with what write writes, however long it takes.
func (s *Server) stream(c *staffCall, write func(ctx context.Context, w io.Writer) error) (any, error) {
	l := &lineWriter{w: c.w, rc: http.NewResponseController(c.w)}
	// The deadline for reading the request would end the context of a long answer.
	_ = l.rc.SetReadDeadline(time.Time{})
	// For what is still in a buffer. The next request on the connection gets its own.
	defer func() { _ = l.rc.SetWriteDeadline(time.Now().Add(lineTimeout)) }()

	b := bufio.NewWriterSize(l, 32<<10)
	// The context of the request and not of the call, which has a timeout and outlives
	// the client.
	err := write(c.Context(), b)
	if err == nil {
		err = b.Flush()
	}
	if err == nil {
		return answered, nil
	}
	if !l.started {
		return nil, err
	}
	// It is too late for another status. The client misses the last line.
	s.Log.Warn("export broke off", "error", err)
	return answered, nil
}

// roomLinks makes the links to files as readers of a room get them.
func (s *Server) roomLinks(ctx context.Context) func(store.RoomKey, *store.Event) {
	return func(k store.RoomKey, e *store.Event) {
		if len(e.Files) > 0 {
			s.linkFiles(k.Board, s.isPublic(ctx, k), e)
		}
	}
}

func (s *Server) exportLinks(ctx context.Context, tenant string) store.LinkFiles {
	link := s.roomLinks(ctx)
	return func(board, room string, e *store.Event) {
		link(store.RoomKey{Tenant: tenant, Board: board, Room: room}, e)
	}
}

func (s *Server) adminExportParticipant(ctx context.Context, c *staffCall) (any, error) {
	who, err := c.person()
	if err != nil {
		return nil, err
	}
	if err := s.Store.LogStaff(ctx, c.tenant, store.StaffAction{Actor: c.caller.String(), Action: "export", Participant: who}); err != nil {
		return nil, err
	}
	return s.stream(c, func(ctx context.Context, w io.Writer) error {
		return s.Store.ExportParticipant(ctx, c.tenant, who, w, s.exportLinks(ctx, c.tenant))
	})
}

func (s *Server) adminExport(ctx context.Context, c *staffCall) (any, error) {
	if err := s.Store.LogStaff(ctx, c.tenant, store.StaffAction{Actor: c.caller.String(), Action: "export"}); err != nil {
		return nil, err
	}
	return s.stream(c, func(ctx context.Context, w io.Writer) error {
		return s.Store.ExportTenant(ctx, c.tenant, w, s.exportLinks(ctx, c.tenant))
	})
}

func (s *Server) adminErase(ctx context.Context, c *staffCall) (any, error) {
	who, err := c.person()
	if err != nil {
		return nil, err
	}
	// Before it is done: the log has to have it when the rest fails.
	if err := s.Store.LogStaff(ctx, c.tenant, store.StaffAction{Actor: c.caller.String(), Action: "erase", Participant: who}); err != nil {
		return nil, err
	}
	// Longer than other calls, by as much as one more batch may take.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), eraseTime+opTimeout)
	defer cancel()
	events, done, err := s.Store.Erase(ctx, c.tenant, who, time.Now().Add(eraseTime))
	if err != nil {
		return nil, err
	}
	s.hub.tellControl(ctx, signal{Kind: signalErased, Tenant: c.tenant, Participant: who}, nil)
	return map[string]any{"participant_id": who, "done": done, "events": events}, nil
}

// adminPurge does not ask the directory for the tenant, which may be gone from there.
func (s *Server) adminPurge(ctx context.Context, c *staffCall) (any, error) {
	tenant := c.PathValue("tenant")
	var body struct {
		Tenant string `json:"tenant"`
	}
	if err := c.decode(&body); err != nil {
		return nil, err
	}
	if tenant == "" || body.Tenant != tenant {
		return nil, refuse("invalid", "to remove everything of a tenant, give its id as tenant in the body as well")
	}
	// The staff log goes too, so this is all there is to tell of it.
	s.Log.Warn("purging a tenant", "tenant", tenant, "by", c.caller.String())
	out, err := s.Store.PurgeTenant(ctx, tenant, time.Now().Add(purgeTime))
	s.hub.tellControl(ctx, signal{Kind: signalErased, Tenant: tenant}, nil)
	if err != nil {
		return nil, err
	}
	s.Log.Warn("purged a tenant", "tenant", tenant, "rooms", out.Rooms, "events", out.Events, "done", out.Done)
	return struct {
		Tenant string `json:"tenant"`
		store.Purged
	}{tenant, out}, nil
}
