package importer

import (
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
)

type wpItem struct {
	Title    string `xml:"title"`
	Link     string `xml:"link"`
	ID       string `xml:"post_id"`
	Comments []struct {
		ID       string `xml:"comment_id"`
		Parent   string `xml:"comment_parent"`
		Type     string `xml:"comment_type"`
		Approved string `xml:"comment_approved"`
		Author   string `xml:"comment_author"`
		Email    string `xml:"comment_author_email"`
		UserID   string `xml:"comment_user_id"`
		GMT      string `xml:"comment_date_gmt"`
		Local    string `xml:"comment_date"`
		Content  string `xml:"comment_content"`
	} `xml:"comment"`
}

// WordPress reads the WXR that Tools > Export writes.
func WordPress(r io.Reader) (*Source, error) {
	src := &Source{Name: "wordpress"}
	d := xml.NewDecoder(xmlText{r})
	root := false
	for {
		t, err := d.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("the export of WordPress: %w", err)
		}
		e, ok := t.(xml.StartElement)
		if !ok {
			continue
		}
		if !root {
			if e.Name.Local != "rss" {
				return nil, fmt.Errorf("no export of WordPress: it starts with <%s>", e.Name.Local)
			}
			root = true
		}
		if e.Name.Local != "item" {
			continue
		}
		var item wpItem
		if err := d.DecodeElement(&item, &e); err != nil {
			return nil, fmt.Errorf("a post of WordPress: %w", err)
		}
		page := Page{ID: strings.TrimSpace(item.ID), URL: strings.TrimSpace(item.Link), Title: strings.TrimSpace(item.Title)}
		for _, v := range item.Comments {
			if v.Type != "" && v.Type != "comment" {
				src.skip("a pingback, a trackback or something of a plugin")
				continue
			}
			c := Comment{
				Page: page, ID: v.ID, TS: wpTimeOf(v.GMT, v.Local), Text: Text(paragraphs(v.Content)),
				Author: Author{Name: v.Author, Email: v.Email},
			}
			if v.Parent != "0" {
				c.Parent = v.Parent
			}
			if v.UserID != "" && v.UserID != "0" {
				c.Author.Key = v.UserID
			}
			switch v.Approved {
			case "1":
			case "0":
				c.Gone = "waiting for approval"
			case "spam":
				c.Gone = "spam"
			default:
				c.Gone = "deleted"
			}
			src.Comments = append(src.Comments, c)
		}
	}
	if !root {
		return nil, errors.New("no export of WordPress: it is empty")
	}
	return src, nil
}

func wpTimeOf(gmt, local string) time.Time {
	for _, s := range []string{gmt, local} {
		if t, err := time.Parse(time.DateTime, strings.TrimSpace(s)); err == nil && t.Year() > 1 {
			return t
		}
	}
	return time.Time{}
}

// paragraphs keeps the line breaks of a comment, which WordPress makes tags of when it
// shows it.
func paragraphs(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(s, "\r\n", "\n"), "\n", "<br>")
}
