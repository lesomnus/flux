package api

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/lesomnus/flux/msg/admin"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/files"
	"github.com/lesomnus/flux/msg/preview"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

const (
	minOptions = 2
	maxOptions = 20
	maxOption  = 200
	// minLife and maxLife are of a poll and of a message, in seconds.
	minLife = 10
	maxLife = 366 * 24 * 60 * 60

	maxEmojiBytes = 256 << 10
	maxEmojiSide  = 1024
	maxAvatar     = 2000
)

// clientPoll is a poll as a client asks for it.
type clientPoll struct {
	Options  []string `json:"options"`
	Multiple bool     `json:"multiple"`
	Named    bool     `json:"named"`
	Results  string   `json:"results"`
	ClosesIn int64    `json:"closes_in"`
}

func (s *Server) contentRoutes() {
	const board, room = "/v1/boards/{board}", "/v1/boards/{board}/rooms/{room}"
	s.mux.HandleFunc("GET "+room+"/events/{event}/poll", s.onRoom(true, s.getPoll))
	s.mux.HandleFunc("GET "+room+"/events/{event}/votes", s.onRoom(true, s.getVotes))
	s.mux.HandleFunc("GET "+board+"/emoji", s.listEmoji)
	// These two are what a page shows, and take no session.
	s.mux.HandleFunc("GET "+board+"/emoji/{emoji}", s.serveEmoji)
	s.mux.HandleFunc("GET "+board+"/preview-image", s.servePreviewImage)

	const (
		staffTenant = "/v1/admin/tenants/{tenant}/emoji"
		staffBoard  = "/v1/admin/boards/{board}"
		event       = staffBoard + "/rooms/{room}/events/{event}"
	)
	staff := func(pattern string, role admin.Role, h staffFunc) { s.mux.HandleFunc(pattern, s.staff(role, h)) }
	for path, of := range map[string]func(staffFunc) staffFunc{staffTenant: s.staffTenant, staffBoard + "/emoji": s.staffBoard} {
		staff("GET "+path, admin.RoleModerator, of(s.adminEmoji))
		staff("PUT "+path+"/{name}", admin.RoleModerator, of(s.adminPutEmoji))
		staff("DELETE "+path+"/{name}", admin.RoleModerator, of(s.adminDeleteEmoji))
	}
	staff("POST "+staffBoard+"/rooms/{room}/messages", admin.RoleAdmin, s.staffBoard(s.adminPost))
	staff("POST "+event+"/remove_previews", admin.RoleModerator, s.staffBoard(s.adminAbout(s.Store.RemovePreviews)))
	staff("POST "+event+"/close_poll", admin.RoleModerator, s.staffBoard(s.adminAbout(s.Store.ClosePollByStaff)))
}

// contentPolicy is what a session is told of what messages may have in them.
func contentPolicy(b *directory.Board, allowed func(directory.Access) bool) any {
	c := &b.Content
	out := map[string]any{
		"format": c.Format, "images": c.Images, "previews": c.Previews, "reactions": c.Reactions, "polls": nil,
	}
	if len(c.Reactions) == 0 {
		out["reactions"] = nil
	}
	if c.Polls != directory.PollsOff {
		out["polls"] = map[string]bool{"create": allowed(c.Polls), "vote": allowed(c.Vote)}
	}
	return out
}

// allowed is [session.Session.Allowed]. Without a participant it is about an anonymous
// one, which a reader is about to be, as nobody opens a session only to read.
func (q *request) allowed(a directory.Access) bool {
	if q.participant() == nil {
		return a == directory.AccessAnyone
	}
	return q.sess.Allowed(a)
}

// extra checks what few events have, and is nil when there is nothing of it.
func (e *clientEvent) extra() (*store.Extra, error) {
	switch e.Type {
	case store.TypeVote:
		if len(e.Options) == 0 || len(e.Options) > maxOptions {
			return nil, refuse("invalid", "a vote needs options, 20 at most")
		}
		options := slices.Clone(e.Options)
		slices.Sort(options)
		if options[0] < 0 || len(slices.Compact(slices.Clone(options))) != len(options) {
			return nil, refuse("invalid", "options has a number twice, or below 0")
		}
		return &store.Extra{Vote: &store.Vote{Options: options}}, nil
	case store.TypeMessage:
	default:
		return nil, nil
	}
	x := &store.Extra{Silent: e.Silent, NoPreviews: e.Previews != nil && !*e.Previews, ExpiresIn: e.ExpiresIn}
	if x.ExpiresIn != 0 && (x.ExpiresIn < minLife || x.ExpiresIn > maxLife) {
		return nil, refuse("invalid", "expires_in is from 10 seconds to 366 days")
	}
	if p := e.Poll; p != nil {
		if e.Body == nil || strings.TrimSpace(*e.Body) == "" {
			return nil, refuse("invalid", "the body of a poll is its question")
		}
		if len(p.Options) > maxOptions {
			return nil, refuse("too_large", "a poll has 20 options at most")
		}
		r := &store.Rules{Multiple: p.Multiple, Named: p.Named, Results: p.Results, ClosesIn: p.ClosesIn}
		for _, o := range p.Options {
			o = strings.TrimSpace(o)
			if o == "" || !utf8.ValidString(o) || strings.ContainsAny(o, "\x00\n\r") || slices.Contains(r.Options, o) {
				return nil, refuse("invalid", "an option is a line of text, and there once")
			}
			if len(o) > maxOption {
				return nil, refuse("too_large", "an option is over 200 bytes")
			}
			r.Options = append(r.Options, o)
		}
		switch r.Results {
		case "":
			r.Results = store.ResultsAlways
		case store.ResultsAlways, store.ResultsVoted, store.ResultsClosed:
		default:
			return nil, refuse("invalid", "results are always, voted or closed")
		}
		if len(r.Options) < minOptions {
			return nil, refuse("invalid", "a poll has 2 options at least")
		}
		if r.ClosesIn != 0 && (r.ClosesIn < minLife || r.ClosesIn > maxLife) {
			return nil, refuse("invalid", "closes_in is from 10 seconds to 366 days")
		}
		x.Poll = r
	}
	if *x == (store.Extra{}) {
		return nil, nil
	}
	return x, nil
}

// optionTexts is what a poll says beside its question, for whoever looks for words.
func optionTexts(d *store.Draft) string {
	if d.Extra == nil || d.Extra.Poll == nil {
		return ""
	}
	return "\n" + strings.Join(d.Extra.Poll.Options, "\n")
}

// mayContain refuses what the board does not take, whoever sends it.
func (s *Server) mayContain(ctx context.Context, q *request, d *store.Draft) error {
	c := &q.board.Content
	switch {
	case d.Type == store.TypeReaction:
		if len(c.Reactions) == 0 || slices.Contains(c.Reactions, *d.Key) {
			return nil
		}
		if name, ok := emojiOf(*d.Key); ok && slices.Contains(c.Reactions, directory.AnyCustomEmoji) {
			if has, err := s.Store.HasEmoji(ctx, q.key.Tenant, q.key.Board, name); err != nil || has {
				return err
			}
		}
		return refuseText("reaction_not_allowed", "the board does not take this reaction")
	case d.Type == store.TypeVote && !q.sess.Allowed(c.Vote):
		return refuse("forbidden", "the board takes no votes from you")
	case d.Extra != nil && d.Extra.Poll != nil && (c.Polls == directory.PollsOff || !q.sess.Allowed(c.Polls)):
		return refuse("forbidden", "the board takes no polls from you")
	}
	return nil
}

// emojiOf reads `:name:`.
func emojiOf(key string) (string, bool) {
	if len(key) < 2 || key[0] != ':' || key[len(key)-1] != ':' {
		return "", false
	}
	name := key[1 : len(key)-1]
	return name, directory.ValidEmoji(name)
}

func (s *Server) getPoll(_ http.ResponseWriter, r *http.Request, q *request) (any, error) {
	e, err := s.poll(r, q)
	if err != nil {
		return nil, err
	}
	return map[string]any{"poll": e.Poll, "my_vote": e.MyVote}, nil
}

func (s *Server) poll(r *http.Request, q *request) (*store.Event, error) {
	id, reader := r.PathValue("event"), ""
	if !uuidPattern.MatchString(id) {
		return nil, refuse("invalid", "not an event id")
	}
	if p := q.participant(); p != nil {
		reader = p.ID
	}
	mine, err := s.shadows(r.Context(), q)
	if err != nil {
		return nil, err
	}
	e, err := s.Store.PollOf(r.Context(), q.key, id, reader)
	for _, own := range mine {
		if err != nil && own.ID == id && own.Poll != nil {
			e, err = own, nil
		}
	}
	if err != nil {
		return nil, err
	}
	store.Overlay([]*store.Event{e}, mine, false, false, func(*store.Event) bool { return false })
	if e.Conceal(reader); e.Poll == nil || e.Seq < q.member.Floor {
		return nil, refuse("not_found", "no such poll in the room")
	}
	return e, nil
}

func (s *Server) getVotes(_ http.ResponseWriter, r *http.Request, q *request) (any, error) {
	limit, err := readLimit(r)
	if err != nil {
		return nil, err
	}
	e, err := s.poll(r, q)
	if err != nil {
		return nil, err
	}
	if !e.Poll.Named || e.Poll.Votes == nil {
		return nil, refuse("forbidden", "the poll does not say who voted, or not yet")
	}
	rows, next, err := s.Store.Votes(r.Context(), q.key, e.ID, r.URL.Query().Get("cursor"), limit)
	if rows == nil {
		rows = []store.ListedVote{}
	}
	who := make([]*store.Sender, len(rows))
	for i := range rows {
		who[i] = &rows[i].Participant
	}
	s.nameUsers(r.Context(), q.board, who...)
	return page("votes", rows, next, err)
}

// linkEmoji gives emoji their URLs on a board.
func (s *Server) linkEmoji(board string, es []store.Emoji) {
	for i := range es {
		if s.Files != nil && board != "" {
			es[i].URL = s.Files.EmojiURL(board, es[i].ID)
		}
	}
}

func (s *Server) listEmoji(w http.ResponseWriter, r *http.Request) {
	es, err := func() ([]store.Emoji, error) {
		q, err := s.openBoard(w, r, true)
		if err != nil {
			return nil, err
		}
		es, err := s.Store.Emoji(r.Context(), q.key.Tenant, q.key.Board)
		s.linkEmoji(q.board.ID, es)
		for i := range es {
			es[i].CreatedBy = "" // for staff to know
		}
		return es, err
	}()
	if err != nil {
		s.fail(w, r, err)
		return
	}
	reply(w, map[string]any{"emoji": es})
}

func (s *Server) serveEmoji(w http.ResponseWriter, r *http.Request) {
	err := func() error {
		b, err := s.board(r.Context(), r.PathValue("board"), r.Header.Get("Origin"))
		allowOrigin(w, r, b)
		if err != nil {
			return err
		}
		id := r.PathValue("emoji")
		if s.Files == nil || !uuidPattern.MatchString(id) {
			return refuse("not_found", "no such emoji")
		}
		e, of, err := s.Store.EmojiByID(r.Context(), b.Tenant, b.ID, id)
		if err != nil {
			return err
		}
		how := files.Treat(e.Name, e.Type, true)
		how.Header(w.Header())
		if err := s.Files.Serve(w, r, files.Key(store.EmojiStore(of), id), how); errors.Is(err, files.ErrNotFound) {
			return refuse("not_found", "no such emoji")
		} else if err != nil {
			return err
		}
		return nil
	}()
	if err != nil {
		w.Header().Del("Content-Disposition")
		s.fail(w, r, err)
	}
}

func (s *Server) servePreviewImage(w http.ResponseWriter, r *http.Request) {
	err := func() error {
		b, err := s.board(r.Context(), r.PathValue("board"), r.Header.Get("Origin"))
		allowOrigin(w, r, b)
		if err != nil {
			return err
		}
		if s.Previews == nil || b.Content.Previews == 0 || b.Content.PreviewImages != directory.ImagesProxied {
			return refuse("not_found", "no such image")
		}
		switch err := s.Previews.ServeImage(w, r, b); {
		case errors.Is(err, preview.ErrSignature):
			return refuse("forbidden", "the link is not a good one")
		case errors.Is(err, preview.ErrBusy):
			return &apiError{Code: "unavailable", Message: "try again later", RetryAfter: 2}
		case errors.Is(err, preview.ErrNoImage):
			return refuse("not_found", "no such image")
		default:
			return err
		}
	}()
	if err != nil {
		s.fail(w, r, err)
	}
}

// ofBoard is the board that a call about emoji names, empty for one about the tenant's.
func (c *staffCall) ofBoard() string {
	if c.board == nil {
		return ""
	}
	return c.board.ID
}

func (s *Server) adminEmoji(ctx context.Context, c *staffCall) (any, error) {
	es, err := s.Store.Emoji(ctx, c.tenant, c.ofBoard())
	s.linkEmoji(c.ofBoard(), es)
	return page("emoji", es, "", err)
}

func (s *Server) adminPutEmoji(ctx context.Context, c *staffCall) (any, error) {
	e := store.Emoji{Name: c.PathValue("name")}
	if !directory.ValidEmoji(e.Name) {
		return nil, refuse("invalid", "a name is 2 to 32 of a-z, 0-9 and _")
	}
	if s.Files == nil {
		return nil, refuse("forbidden", "the server has no place for files")
	}
	raw, err := io.ReadAll(http.MaxBytesReader(c.w, c.Body, maxEmojiBytes))
	if err != nil {
		return nil, err
	}
	// By what is in it, and not by what the caller says.
	e.Type, e.Size = http.DetectContentType(raw), int64(len(raw))
	e.Width, e.Height = files.Shape(bytes.NewReader(raw))
	switch {
	case !slices.Contains([]string{"image/png", "image/jpeg", "image/gif", "image/webp"}, e.Type) || e.Width == 0:
		return nil, refuseText("file_type", "an emoji is a PNG, JPEG, GIF or WebP")
	case e.Width > maxEmojiSide || e.Height > maxEmojiSide:
		return nil, refuse("too_large", "an emoji is 1024 pixels wide and high at most")
	}
	e, err = s.Store.PutEmoji(ctx, c.tenant, c.ofBoard(), e, c.caller.String(), func(id string) error {
		return s.Files.Store(ctx, files.Key(store.EmojiStore(c.ofBoard()), id), e.Type, raw)
	})
	if err != nil {
		return nil, err
	}
	es := []store.Emoji{e}
	s.linkEmoji(c.ofBoard(), es)
	return es[0], nil
}

func (s *Server) adminDeleteEmoji(ctx context.Context, c *staffCall) (any, error) {
	return nil, s.Store.DeleteEmoji(ctx, c.tenant, c.ofBoard(), c.PathValue("name"), c.caller.String())
}

func (s *Server) adminAbout(do func(ctx context.Context, k store.RoomKey, target, actor string) (*store.Event, error)) staffFunc {
	return func(ctx context.Context, c *staffCall) (any, error) {
		k, err := c.room()
		if err != nil {
			return nil, err
		}
		target := c.PathValue("event")
		if !uuidPattern.MatchString(target) {
			return nil, refuse("invalid", "not an event id")
		}
		e, err := do(ctx, k, target, c.caller.String())
		if err != nil {
			return nil, err
		}
		return map[string]any{"event": e}, nil
	}
}

var senderID = regexp.MustCompile(`^[a-z0-9_-]{1,32}$`)

// adminPost writes a message under a name that the site's backend chooses. Policies,
// rates and moderation are for visitors.
func (s *Server) adminPost(ctx context.Context, c *staffCall) (any, error) {
	k, err := c.room()
	if err != nil {
		return nil, err
	}
	var body struct {
		clientEvent
		As struct {
			ID     string `json:"id"`
			Name   string `json:"name"`
			Avatar string `json:"avatar"`
		} `json:"as"`
	}
	if err := decode(c.w, c.Request, maxEventRequest, &body); err != nil {
		return nil, err
	}
	from := &session.Participant{ID: "system", Kind: session.KindSystem, Name: session.CleanName(body.As.Name)}
	if body.As.ID != "" {
		if !senderID.MatchString(body.As.ID) {
			return nil, refuse("invalid", "as.id is 1 to 32 of a-z, 0-9, _ and -")
		}
		from.ID += ":" + body.As.ID
	}
	if from.Name == "" {
		from.Name = "system"
	}
	if a := body.As.Avatar; a != "" {
		if u, err := url.Parse(a); err != nil || u.Scheme != "https" || u.Host == "" || len(a) > maxAvatar {
			return nil, refuse("invalid", "as.avatar is an https URL of 2000 bytes at most")
		}
	}
	ev := &body.clientEvent
	if ev.Type == "" {
		ev.Type = store.TypeMessage
	}
	if ev.Type != store.TypeMessage || len(ev.Files) > 0 {
		return nil, refuse("invalid", "only messages are posted, and without files")
	}
	d, err := ev.draft()
	if err != nil {
		return nil, err
	}
	if d.Mentions, err = ev.mentions(&request{board: c.board, key: k, sess: &session.Session{Participant: from}}); err != nil {
		return nil, err
	}
	if body.As.Avatar != "" {
		if d.Extra == nil {
			d.Extra = &store.Extra{}
		}
		d.Extra.Avatar = body.As.Avatar
	}
	if strings.HasPrefix(k.Room, ownNames) {
		// None of these comes to be by writing to it: it would be open.
		if _, err := s.Store.RoomInfo(ctx, k); err != nil {
			return nil, err
		}
	}
	d.Staff = &store.StaffAction{Actor: c.caller.String(), Action: "post", Board: k.Board, Room: k.Room, Event: d.ID}
	e, dup, err := s.Store.Append(ctx, k, from, d)
	if err != nil {
		return nil, err
	}
	if !dup {
		s.metrics.posted.Inc()
		s.notify(ctx, k, e)
	}
	return map[string]any{"event": e, "duplicate": dup}, nil
}

// staysBehind reports whether an import passes over an event. Whose the votes of a secret
// poll are is not in an export, so no poll goes on elsewhere, and links are looked at anew.
func staysBehind(l *importedLine) bool {
	switch l.Event.Type {
	case store.TypeVote, store.TypePollClose, store.TypePreview:
		return true
	case store.TypeRedaction:
		return len(l.Event.Options) > 0 // of a vote
	}
	return false
}

// pollText is what an import makes of a poll.
func pollText(question string, options []string) string {
	text := question + "\n\n- " + strings.Join(options, "\n- ")
	if len(text) > maxBody {
		return question
	}
	return text
}
