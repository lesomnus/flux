package importer

import (
	"bufio"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
)

// Plain unpacks what is packed with gzip, and passes on what is not.
func Plain(r io.Reader) (io.Reader, error) {
	b := bufio.NewReaderSize(r, 64<<10)
	if head, _ := b.Peek(2); len(head) == 2 && head[0] == 0x1f && head[1] == 0x8b {
		return gzip.NewReader(b)
	}
	if head, _ := b.Peek(3); string(head) == "\ufeff" {
		_, _ = b.Discard(3)
	}
	return b, nil
}

// Remark42 reads a backup of its own format, `remark42 backup`: a line about the backup,
// then a line for each comment.
func Remark42(r io.Reader) (*Source, error) {
	src := &Source{Name: "remark42"}
	d := json.NewDecoder(r)
	var meta struct {
		Users json.RawMessage `json:"users"`
		Posts json.RawMessage `json:"posts"`
	}
	if err := d.Decode(&meta); err != nil || meta.Users == nil && meta.Posts == nil {
		return nil, errors.New("no backup of Remark42: its first line has no users and posts")
	}
	for n := 2; ; n++ {
		var v struct {
			ID      string `json:"id"`
			Parent  string `json:"pid"`
			Text    string `json:"text"`
			Orig    string `json:"orig"`
			Title   string `json:"title"`
			Deleted bool   `json:"delete"`
			Pending bool   `json:"pendingApproval"`
			User    struct {
				ID   string `json:"id"`
				Name string `json:"name"`
			} `json:"user"`
			Locator struct {
				URL string `json:"url"`
			} `json:"locator"`
			Time time.Time `json:"time"`
			Edit *struct {
				Time time.Time `json:"time"`
			} `json:"edit"`
		}
		if err := d.Decode(&v); errors.Is(err, io.EOF) {
			return src, nil
		} else if err != nil {
			return nil, fmt.Errorf("comment %d of Remark42: %w", n-1, err)
		}
		c := Comment{
			// The title is of the time of the comment, and one page may have had several.
			Page: Page{URL: v.Locator.URL}, ID: v.ID, Parent: v.Parent, TS: v.Time,
			Author: Author{Key: v.User.ID, Name: v.User.Name}, Text: v.Orig, // as it was typed
		}
		if c.Text == "" {
			c.Text = Text(v.Text)
		}
		if v.Edit != nil {
			c.Edited = v.Edit.Time
		}
		switch {
		case v.Deleted:
			c.Gone = "deleted"
		case v.Pending:
			c.Gone = "waiting for approval"
		}
		src.Comments = append(src.Comments, c)
	}
}

// Commento reads the export of Commento and of Commento++.
func Commento(r io.Reader) (*Source, error) {
	src := &Source{Name: "commento"}
	var v struct {
		Comments []struct {
			Hex       string    `json:"commentHex"`
			Domain    string    `json:"domain"`
			Path      string    `json:"url"`
			Commenter string    `json:"commenterHex"`
			Markdown  string    `json:"markdown"`
			Parent    string    `json:"parentHex"`
			State     string    `json:"state"`
			Created   time.Time `json:"creationDate"`
			Deleted   bool      `json:"deleted"`
		} `json:"comments"`
		Commenters []struct {
			Hex   string `json:"commenterHex"`
			Name  string `json:"name"`
			Email string `json:"email"`
		} `json:"commenters"`
	}
	if err := json.NewDecoder(r).Decode(&v); err != nil {
		return nil, fmt.Errorf("the export of Commento: %w", err)
	}
	if v.Comments == nil || v.Commenters == nil {
		return nil, errors.New("no export of Commento: it has no comments and commenters")
	}
	people := map[string]Author{}
	for _, p := range v.Commenters {
		people[p.Hex] = Author{Key: p.Hex, Name: p.Name, Email: p.Email}
	}
	for _, e := range v.Comments {
		c := Comment{
			Page: Page{URL: "https://" + e.Domain + "/" + strings.TrimLeft(e.Path, "/")}, ID: e.Hex,
			Author: people[e.Commenter], Text: e.Markdown, TS: e.Created,
		}
		if e.Parent != "root" {
			c.Parent = e.Parent
		}
		if c.Author.Key == "" {
			c.Author = Author{Key: "anonymous", Name: "Anonymous"}
		}
		switch {
		// Their export has the text of a deleted one, and nothing that says it is.
		case e.Deleted, e.Markdown == "[deleted]" && e.Commenter == "anonymous":
			c.Gone = "deleted"
		case e.State == "flagged":
			c.Gone = "spam"
		case e.State != "" && e.State != "approved":
			c.Gone = "waiting for approval"
		}
		src.Comments = append(src.Comments, c)
	}
	return src, nil
}
