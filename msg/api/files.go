package api

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/files"
	"github.com/lesomnus/flux/msg/moderation"
	"github.com/lesomnus/flux/msg/ratelimit"
	"github.com/lesomnus/flux/msg/store"
)

// fileRate is of the uploads that one participant asks for on a board.
var fileRate = ratelimit.MustParse("300/h:40")

// maxShape is of a side of an image, in pixels.
const maxShape = 100_000

// downloadTimeout is for a file that comes from here and not from a bucket.
const downloadTimeout = time.Hour

// clientFile names an upload in a message. The rest of what a client may say is known.
type clientFile struct {
	ID string `json:"id"`
}

func (s *Server) fileRoutes() {
	const (
		room = "/v1/boards/{board}/rooms/{room}"
		file = "/v1/boards/{board}/files/{file}"
	)
	s.mux.HandleFunc("POST "+room+"/files", s.onRoom(false, s.postFile))
	s.mux.HandleFunc("GET "+room+"/files/{file}", s.onRoom(true, s.getFile))
	// These two are what links lead to, and take no session.
	s.mux.HandleFunc("PUT "+file, s.takeFile)
	s.mux.HandleFunc("GET "+file+"/{name}", s.serveFile)
}

func (s *Server) onRoom(read bool, h func(http.ResponseWriter, *http.Request, *request) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q, err := s.open(w, r, read)
		var out any
		if err == nil {
			out, err = h(w, r, q)
		}
		if err != nil {
			s.fail(w, r, err)
			return
		}
		reply(w, out)
	}
}

// takesFiles reports whether messages of the board may carry files.
func (s *Server) takesFiles(b *directory.Board) bool { return s.Files != nil && b.Features.Files }

// filePolicy is what a session is told it may attach, or nil.
func (s *Server) filePolicy(b *directory.Board, allowed func(directory.Access) bool) any {
	if !s.takesFiles(b) || !allowed(b.Files.Upload) {
		return nil
	}
	return map[string]any{"max_bytes": b.Files.MaxBytes, "max_count": b.Files.MaxCount, "types": b.Files.Types}
}

func (s *Server) mayAttach(q *request) error {
	if !s.takesFiles(q.board) {
		return refuse("forbidden", "the board takes no files")
	}
	if !q.sess.Allowed(q.board.Files.Upload) {
		return refuse("forbidden", "the board takes no files from you")
	}
	return nil
}

func (s *Server) postFile(w http.ResponseWriter, r *http.Request, q *request) (any, error) {
	var body struct {
		Name   string `json:"name"`
		Size   int64  `json:"size"`
		Type   string `json:"type"`
		Width  int    `json:"width"`
		Height int    `json:"height"`
	}
	if err := decode(w, r, maxSessionRequest, &body); err != nil {
		return nil, err
	}
	if q.participant() == nil {
		return nil, refuse("forbidden", "the session only reads")
	}
	ctx, cancel := context.WithTimeout(r.Context(), opTimeout)
	defer cancel()
	q, err := s.admit(ctx, q)
	if err != nil {
		return nil, err
	}
	room, err := s.Store.RoomPolicy(ctx, q.key)
	if err != nil {
		return nil, err
	}
	if write, _ := policy(q.board, &room); room.Closed || q.member.Blocked || !q.sess.Allowed(write) {
		return nil, refuse("forbidden", "the policy of the room does not allow it")
	}
	if err := refuseRestricted(q.board, store.TypeMessage); err != nil {
		return nil, err
	}
	g, err := s.guardOf(ctx, q.board)
	if err == nil {
		err = s.proven(q, g)
	}
	if err != nil {
		return nil, err
	}
	if err := s.mayAttach(q); err != nil {
		return nil, err
	}

	f := store.File{Size: body.Size}
	if f.Name, err = files.CleanName(body.Name); err != nil {
		return nil, refuse("invalid", err.Error())
	}
	if f.Type, err = files.CleanType(body.Type); err != nil {
		return nil, refuse("invalid", err.Error())
	}
	switch rules := &q.board.Files; {
	case !rules.Takes(f.Type):
		return nil, refuseText("file_type", "the board takes no files of the type "+f.Type)
	case f.Size <= 0:
		return nil, refuse("invalid", "size is the number of bytes, and not 0")
	case f.Size > rules.MaxBytes:
		return nil, refuse("too_large", "the file is over what the board takes")
	}
	if shaped(body.Width, body.Height) {
		f.Width, f.Height = body.Width, body.Height
	}
	if wait, ok := s.limits.files.Allow(participantKey{q.key.Tenant, q.key.Board, q.participant().ID}, fileRate); !ok {
		s.metrics.refused.Inc("files")
		return nil, limited("you are uploading too much", wait)
	}
	if f, err = s.Store.NewFile(ctx, q.key, q.participant(), f); err != nil {
		return nil, err
	}

	until := time.Now().UTC().Add(store.FileUpload)
	typ, link := files.ServedType(f.Type), ""
	if to, ok := s.Files.Backend.(files.Direct); ok {
		link = to.Upload(files.Key(q.board.ID, f.ID), typ, f.Size, store.FileUpload)
	} else {
		link = s.Files.UploadURL(q.board.ID, f.ID, until)
	}
	return map[string]any{"file": f, "upload": map[string]any{
		"method": http.MethodPut, "url": link, "headers": map[string]string{"Content-Type": typ},
		"expires_at": until, "expires_in": secondsLeft(until),
	}}, nil
}

func shaped(width, height int) bool {
	return width > 0 && height > 0 && width <= maxShape && height <= maxShape
}

// attach finds the files that a message is to carry and looks whether they were
// uploaded.
func (s *Server) attach(ctx context.Context, q *request, ev *clientEvent, d *store.Draft) error {
	if d.Type != store.TypeMessage || len(ev.Files) == 0 {
		return nil
	}
	if err := s.mayAttach(q); err != nil {
		return err
	}
	if len(ev.Files) > q.board.Files.MaxCount {
		return refuse("too_large", "the message has too many files")
	}
	var ids []string
	for _, f := range ev.Files {
		if !uuidPattern.MatchString(f.ID) || slices.Contains(ids, f.ID) {
			return refuse("invalid", "files has something that is no id, or the same twice")
		}
		ids = append(ids, f.ID)
	}
	found, err := s.Store.FilesFor(ctx, q.key, q.participant(), d.ID, ids)
	if err != nil {
		return err
	}
	errs := make([]error, len(found))
	var wg sync.WaitGroup
	for i, f := range found {
		d.Files = append(d.Files, f.File)
		if f.Event != nil {
			continue // the message was sent before
		}
		wg.Go(func() {
			size, err := s.Files.Size(ctx, files.Key(q.board.ID, f.ID))
			if errors.Is(err, files.ErrNotFound) || err == nil && size != f.Size {
				err = refuseText("not_uploaded", "the file "+f.ID+" was not uploaded")
			}
			errs[i] = err
		})
	}
	wg.Wait()
	return errors.Join(errs...)
}

func fileNames(fs []store.File) string {
	names := make([]string, len(fs))
	for i, f := range fs {
		names[i] = f.Name
	}
	return strings.Join(names, "\n")
}

// link gives the files of events their URLs, and their senders what the board shows of
// them. It comes after [store.Event.Conceal]: who still sees the files of a message that is
// held may have them.
func (s *Server) link(ctx context.Context, b *directory.Board, room string, es ...*store.Event) {
	s.nameSenders(ctx, b, es...)
	if s.Files == nil || !slices.ContainsFunc(es, func(e *store.Event) bool { return e != nil && len(e.Files) > 0 }) {
		return
	}
	s.linkFiles(b.ID, b.PublicRead && s.isPublic(ctx, store.RoomKey{Tenant: b.Tenant, Board: b.ID, Room: room}), es...)
}

// linkFiles is [Server.link] for when only the name of the board is known. Links that
// are signed are good on every board.
func (s *Server) linkFiles(board string, public bool, es ...*store.Event) {
	if s.Files == nil {
		return
	}
	for _, e := range es {
		if e == nil {
			continue
		}
		how := files.Signed
		if e.Held || e.Shadow {
			how = files.Held
		} else if public {
			how = files.Public
		}
		for i := range e.Files {
			f := &e.Files[i]
			f.URL = s.Files.URL(board, f.ID, f.Name, how)
		}
	}
}

// getFile answers a file of the room with a new link.
func (s *Server) getFile(_ http.ResponseWriter, r *http.Request, q *request) (any, error) {
	id := r.PathValue("file")
	if !uuidPattern.MatchString(id) {
		return nil, refuse("invalid", "not a file id")
	}
	f, err := s.Store.RoomFile(r.Context(), q.key, id)
	if err != nil {
		return nil, err
	}
	if f.Seq != 0 && f.Seq < q.member.Floor { // it has none when it is in no log
		return nil, refuse("not_found", "no such file")
	}
	if p := q.participant(); f.Hidden && (p == nil || p.ID != f.Sender) {
		return nil, refuse("not_found", "no such file")
	}
	e := &store.Event{Held: f.Hidden, Files: []store.File{f.File}}
	s.link(r.Context(), q.board, q.key.Room, e)
	return map[string]any{"file": e.Files[0]}, nil
}

// linked is what a link to a file starts with: the board, and what the link is for.
func (s *Server) linked(w http.ResponseWriter, r *http.Request) (*directory.Board, string, files.Link, error) {
	b, err := s.board(r.Context(), r.PathValue("board"), r.Header.Get("Origin"))
	allowOrigin(w, r, b)
	if err != nil {
		return nil, "", "", err
	}
	id := r.PathValue("file")
	if s.Files == nil || !uuidPattern.MatchString(id) {
		return nil, "", "", refuse("not_found", "no such file")
	}
	return b, id, s.Files.Verify(b.ID, id, r.URL.Query()), nil
}

// takeFile stores the bytes of a file, where there is no object store to send them to.
func (s *Server) takeFile(w http.ResponseWriter, r *http.Request) {
	if err := s.receive(w, r); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) receive(w http.ResponseWriter, r *http.Request) error {
	b, id, how, err := s.linked(w, r)
	if err != nil {
		return err
	}
	to, ok := s.Files.Backend.(files.Receiver)
	if !ok {
		return refuse("not_found", "files are not uploaded here")
	}
	if how != files.Upload {
		return refuse("forbidden", "the link is not for an upload, or has expired")
	}
	f, err := s.Store.File(r.Context(), b.Tenant, b.ID, id)
	if err != nil {
		return err
	}
	if f.Event != nil {
		return refuse("already", "a message has the file")
	}
	if r.ContentLength > f.Size {
		return refuse("too_large", "the file is larger than was asked for")
	}
	// Other requests are over sooner than a large file takes.
	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(store.FileUpload))
	width, height, err := to.Put(r.Context(), files.Key(b.ID, id), r.Body, f.Size)
	if errors.Is(err, files.ErrSize) {
		return refuse("invalid", "the file does not have the size that was asked for")
	}
	if err != nil {
		return err
	}
	// A photo that is to be turned is the other way round for who uploads it.
	turned := width == f.Height && height == f.Width
	if !shaped(width, height) || turned || width == f.Width && height == f.Height {
		return nil
	}
	return s.Store.SetFileShape(r.Context(), b.Tenant, b.ID, id, width, height)
}

func (s *Server) serveFile(w http.ResponseWriter, r *http.Request) {
	if err := s.download(w, r); err != nil {
		for _, name := range []string{"Content-Disposition", "Content-Security-Policy"} {
			w.Header().Del(name)
		}
		s.fail(w, r, err)
	}
}

func (s *Server) download(w http.ResponseWriter, r *http.Request) error {
	b, id, how, err := s.linked(w, r)
	if err != nil {
		return err
	}
	if how != files.Signed && how != files.Held && !b.PublicRead {
		return refuse("forbidden", "the link has expired")
	}
	f, err := s.Store.File(r.Context(), b.Tenant, b.ID, id)
	if err != nil {
		return err
	}
	public := s.isPublic(r.Context(), store.RoomKey{Tenant: b.Tenant, Board: b.ID, Room: f.Room})
	if how != files.Signed && how != files.Held && !public {
		return refuse("forbidden", "the link has expired")
	}
	if f.Event == nil || f.Hidden && how != files.Held {
		return refuse("not_found", "no such file")
	}
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(downloadTimeout))
	t := files.Treat(f.Name, f.Type, public && !f.Hidden)
	t.Header(w.Header())
	err = s.Files.Serve(w, r, files.Key(b.ID, id), t)
	if errors.Is(err, files.ErrNotFound) {
		return refuse("not_found", "no such file")
	}
	return err
}

// checkFileNames has the blocklist look at the names of what a message carries.
func checkFileNames(list *moderation.Blocklist, fs []store.File) moderation.Action {
	if len(fs) == 0 {
		return ""
	}
	action, masked := list.Check(fileNames(fs))
	if action == "" && masked != fileNames(fs) {
		return moderation.Hold // a name cannot be masked
	}
	return action
}
