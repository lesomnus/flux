// Package importer turns the comments of other systems into history of flux rooms, and
// sends it with the import of the admin API. docs/import.md is about using it.
package importer

import (
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
)

const (
	// maxBody is what a message holds, as in docs/protocol.md.
	maxBody = 16 << 10
	maxName = 255
)

// space makes the ids of events that had none that is a UUID. Changing it would have
// everything that was imported imported once more.
var space = uuid.MustParse("6d1f4b8e-1c58-5a0e-9a53-3f3f0f6f4c11")

// Page is what comments are below of at the source.
type Page struct {
	ID    string
	URL   string
	Title string
}

func (p Page) String() string { return cmp.Or(p.URL, p.ID, p.Title) }

type Author struct {
	// Key tells an author from others at the source. It is not sent when it is
	// derived from an e-mail address.
	Key   string
	Name  string
	Email string
}

type Reaction struct {
	Author Author
	Key    string
	TS     time.Time
}

// Comment is one of any source.
type Comment struct {
	Page       Page
	ID, Parent string
	Author     Author
	TS         time.Time
	Edited     time.Time
	Text       string
	Reactions  []Reaction
	// Gone says why it does not come along: deleted, spam and so on.
	Gone string
}

// Source is what was read of one.
type Source struct {
	// Name goes into the ids of what comes from it.
	Name     string
	Comments []Comment
	// Skipped are what no comment was made of, by the reason.
	Skipped map[string]int
}

func (s *Source) skip(reason string) {
	if s.Skipped == nil {
		s.Skipped = map[string]int{}
	}
	s.Skipped[reason]++
}

// Options are how a source becomes rooms.
type Options struct {
	Rooms Rooms
	// Users are the site's ids of users, by the key or the e-mail address of an author.
	Users map[string]string
}

type sender struct {
	Kind string `json:"kind"`
	ID   string `json:"id,omitempty"`
	User string `json:"user,omitempty"`
	Name string `json:"name,omitempty"`
}

type event struct {
	ID       string    `json:"id"`
	Type     string    `json:"type"`
	TS       time.Time `json:"ts"`
	Sender   sender    `json:"sender"`
	Body     string    `json:"body,omitempty"`
	Target   string    `json:"target,omitempty"`
	Thread   string    `json:"thread,omitempty"`
	ReplyTo  string    `json:"reply_to,omitempty"`
	Key      string    `json:"key,omitempty"`
	Redacted bool      `json:"redacted,omitempty"`

	depth int
}

// Room is what goes into one.
type Room struct {
	Name     string
	Pages    []Page
	Comments int
	Lines    [][]byte
}

// Report is what became of a source.
type Report struct {
	Rooms     int
	Comments  int
	Replies   int
	Reactions int
	// Markers are comments without their text, for the replies below them.
	Markers   int
	Truncated int
	Authors   int
	Users     int
	First     time.Time
	Last      time.Time
	Skipped   map[string]int
	// Unmapped are the pages that no room was found for, and why.
	Unmapped map[string]string
}

// Plan makes rooms of a source. It sends nothing.
func Plan(src *Source, o Options) ([]Room, *Report) {
	report := &Report{Skipped: maps.Clone(src.Skipped), Unmapped: map[string]string{}}
	if report.Skipped == nil {
		report.Skipped = map[string]int{}
	}
	type group struct {
		room     *Room
		pages    map[Page]bool
		comments []*Comment
	}
	groups := map[string]*group{}
	for i := range src.Comments {
		c := &src.Comments[i]
		name, err := o.Rooms.Name(c.Page)
		if err != nil {
			report.Unmapped[c.Page.String()] = err.Error()
			report.Skipped["of a page without a room"]++
			continue
		}
		g := groups[name]
		if g == nil {
			g = &group{room: &Room{Name: name}, pages: map[Page]bool{}}
			groups[name] = g
		}
		if !g.pages[c.Page] {
			g.pages[c.Page] = true
			g.room.Pages = append(g.room.Pages, c.Page)
		}
		g.comments = append(g.comments, c)
	}

	p := planner{source: src.Name, users: o.Users, report: report, authors: map[string]bool{}}
	var rooms []Room
	for _, name := range slices.Sorted(maps.Keys(groups)) {
		g := groups[name]
		p.room(g.room, g.comments)
		if len(g.room.Lines) > 0 {
			rooms = append(rooms, *g.room)
		}
	}
	report.Rooms, report.Authors = len(rooms), len(p.authors)
	for _, user := range p.authors {
		if user {
			report.Users++
		}
	}
	return rooms, report
}

type planner struct {
	source  string
	users   map[string]string
	report  *Report
	authors map[string]bool // whether they are users
}

func (p *planner) id(parts ...string) string {
	return uuid.NewSHA1(space, []byte(p.source+"\x00"+strings.Join(parts, "\x00"))).String()
}

func (p *planner) sender(a Author) sender {
	name := cut(strings.Join(strings.Fields(a.Name), " "), maxName)
	key := a.Key
	if key == "" {
		// The same name with another address is somebody else.
		sum := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(a.Email)) + "\x00" + a.Name))
		key = "~" + hex.EncodeToString(sum[:])
	}
	user := ""
	for _, k := range []string{a.Key, strings.ToLower(strings.TrimSpace(a.Email))} {
		if k != "" && user == "" {
			user = p.users[k]
		}
	}
	p.authors[key] = user != ""
	if user != "" {
		return sender{Kind: "user", User: user, Name: name}
	}
	id := p.source + ":" + key
	if len(id) > maxName {
		sum := sha256.Sum256([]byte(id))
		id = hex.EncodeToString(sum[:])
	}
	return sender{Kind: "anon", ID: id, Name: name}
}

// node is a comment in the tree of its room.
type node struct {
	*Comment
	parent *node
	id     string
	kept   bool // or something below it is
	marker bool
	ts     time.Time
	depth  int
	done   bool
}

func (p *planner) room(room *Room, comments []*Comment) {
	type at struct{ page, id string }
	pageOf := func(c *Comment) string { return cmp.Or(c.Page.ID, c.Page.URL) }
	nodes := make([]*node, 0, len(comments))
	byID := map[at]*node{}
	for _, c := range comments {
		k := at{pageOf(c), c.ID}
		if c.ID == "" || byID[k] != nil {
			p.report.Skipped["without an id of its own"]++
			continue
		}
		n := &node{Comment: c, id: p.id(pageOf(c), c.ID)}
		byID[k] = n
		nodes = append(nodes, n)
	}
	for _, n := range nodes {
		n.parent = byID[at{pageOf(n.Comment), n.Parent}]
	}
	for _, n := range nodes {
		// A circle is no tree: what closes one is taken for a comment of its own.
		seen := map[*node]bool{}
		for a := n; a != nil; a = a.parent {
			seen[a] = true
			if a.parent != nil && seen[a.parent] {
				a.parent = nil
			}
		}
		switch {
		case n.Gone != "":
		case strings.TrimSpace(n.Text) == "":
			n.Gone = "empty"
		case n.TS.Before(time.Unix(0, 0)) || n.TS.After(time.Now()):
			n.Gone = "without a time that can be"
		}
	}
	for _, n := range nodes {
		if n.Gone == "" {
			for a := n; a != nil && !a.kept; a = a.parent {
				a.kept = true
			}
		}
	}
	for _, n := range nodes {
		if n.Gone != "" {
			p.report.Skipped[n.Gone]++
			n.marker = n.kept
		}
	}

	var events []*event
	for _, n := range nodes {
		if n.kept {
			place(n)
			events = append(events, p.events(n)...)
			room.Comments++
		}
	}
	// What is about another comes after it, though the times may be the same.
	slices.SortStableFunc(events, func(a, b *event) int {
		return cmp.Or(a.TS.Compare(b.TS), cmp.Compare(a.depth, b.depth))
	})
	for _, e := range events {
		raw, err := json.Marshal(map[string]any{"kind": "event", "event": e})
		if err != nil {
			panic(err) // it has nothing that cannot be written
		}
		room.Lines = append(room.Lines, raw)
	}
}

// place gives a node a time that is not before that of what it is below.
func place(n *node) {
	if n.done {
		return
	}
	n.done, n.ts = true, n.TS.UTC().Truncate(time.Millisecond)
	if n.ts.Before(time.Unix(0, 0)) || n.ts.After(time.Now()) {
		n.ts = time.Unix(0, 0).UTC() // of a marker, which has none; what is below it is later
	}
	if n.parent != nil {
		place(n.parent)
		n.depth = n.parent.depth + 1
		if n.ts.Before(n.parent.ts) {
			n.ts = n.parent.ts
		}
	}
}

func (p *planner) events(n *node) []*event {
	e := &event{ID: n.id, Type: "m.message", TS: n.ts, depth: n.depth}
	if n.parent != nil {
		top := n.parent
		for top.parent != nil {
			top = top.parent
		}
		e.Thread = top.id
		if top != n.parent {
			e.ReplyTo = n.parent.id
		}
	}
	if n.marker {
		e.Redacted, e.Sender = true, sender{Kind: "anon", ID: "erased"}
		p.report.Markers++
		return []*event{e}
	}
	e.Sender = p.sender(n.Author)
	e.Body = clean(n.Text)
	if len(e.Body) > maxBody {
		e.Body = cut(e.Body, maxBody-len("…")) + "…"
		p.report.Truncated++
	}
	p.report.Comments++
	if n.parent != nil {
		p.report.Replies++
	}
	if p.report.First.IsZero() || n.ts.Before(p.report.First) {
		p.report.First = n.ts
	}
	if n.ts.After(p.report.Last) {
		p.report.Last = n.ts
	}

	out := []*event{e}
	seen := map[string]bool{}
	for _, r := range n.Reactions {
		from := p.sender(r.Author)
		if k := from.ID + "\x00" + from.User + "\x00" + r.Key; r.Key == "" || seen[k] {
			continue
		} else {
			seen[k] = true
		}
		p.report.Reactions++
		out = append(out, &event{
			ID: p.id("reaction", n.id, from.ID, from.User, r.Key), Type: "m.reaction", TS: within(r.TS, n.ts),
			Sender: from, Target: n.id, Key: r.Key, depth: n.depth + 1,
		})
	}
	if n.Edited.After(n.TS) {
		// What it said before is not known, only that there was an edit.
		out = append(out, &event{
			ID: p.id("edit", n.id), Type: "m.edit", TS: within(n.Edited, n.ts),
			Sender: e.Sender, Target: n.id, Body: e.Body, depth: n.depth + 1,
		})
	}
	return out
}

func within(t, after time.Time) time.Time {
	t = t.UTC().Truncate(time.Millisecond)
	if t.Before(after) || t.After(time.Now()) {
		return after
	}
	return t
}

// clean takes out what PostgreSQL has no place for.
func clean(s string) string {
	return strings.TrimSpace(strings.ReplaceAll(strings.ToValidUTF8(s, "�"), "\x00", ""))
}

// cut takes at most n bytes, whole characters.
func cut(s string, n int) string {
	s = clean(s)
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// String is a summary for people.
func (r *Report) String() string {
	var b strings.Builder
	fmt.Fprintf(&b, "%d comments (%d of them replies) and %d reactions in %d rooms\n", r.Comments, r.Replies, r.Reactions, r.Rooms)
	if r.Comments > 0 {
		fmt.Fprintf(&b, "from %s to %s\n", r.First.Format(time.DateOnly), r.Last.Format(time.DateOnly))
	}
	fmt.Fprintf(&b, "%d authors, %d of them users of the site\n", r.Authors, r.Users)
	if r.Markers > 0 {
		fmt.Fprintf(&b, "%d are kept without text and author, for the replies below them\n", r.Markers)
	}
	if r.Truncated > 0 {
		fmt.Fprintf(&b, "%d are cut to 16 KiB\n", r.Truncated)
	}
	for _, reason := range slices.Sorted(maps.Keys(r.Skipped)) {
		fmt.Fprintf(&b, "left out: %d %s\n", r.Skipped[reason], reason)
	}
	for i, page := range slices.Sorted(maps.Keys(r.Unmapped)) {
		if i == 50 {
			fmt.Fprintf(&b, "no room for %d more pages\n", len(r.Unmapped)-i)
			break
		}
		fmt.Fprintf(&b, "no room for %q: %s\n", page, r.Unmapped[page])
	}
	return b.String()
}
