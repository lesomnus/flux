package importer

import (
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
)

type disqusRef struct {
	ID string `xml:"http://disqus.com/disqus-internals id,attr"`
}

type disqusThread struct {
	disqusRef
	Identifier string `xml:"id"`
	Link       string `xml:"link"`
	Title      string `xml:"title"`
}

type disqusPost struct {
	disqusRef
	Message   string    `xml:"message"`
	CreatedAt string    `xml:"createdAt"`
	Deleted   bool      `xml:"isDeleted"`
	Spam      bool      `xml:"isSpam"`
	Thread    disqusRef `xml:"thread"`
	Parent    disqusRef `xml:"parent"`
	Author    struct {
		Name     string `xml:"name"`
		Username string `xml:"username"`
		Email    string `xml:"email"`
	} `xml:"author"`
}

// Disqus reads the XML that Community > Export of its admin sends.
func Disqus(r io.Reader) (*Source, error) {
	src := &Source{Name: "disqus"}
	threads := map[string]Page{}
	d := xml.NewDecoder(xmlText{r})
	root := false
	for {
		t, err := d.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("the export of Disqus: %w", err)
		}
		e, ok := t.(xml.StartElement)
		if !ok {
			continue
		}
		if !root {
			if e.Name.Local != "disqus" {
				return nil, fmt.Errorf("no export of Disqus: it starts with <%s>", e.Name.Local)
			}
			root = true
			continue
		}
		switch e.Name.Local {
		case "thread":
			var v disqusThread
			if err := d.DecodeElement(&v, &e); err != nil {
				return nil, fmt.Errorf("a thread of Disqus: %w", err)
			}
			page := Page{ID: strings.TrimSpace(v.Identifier), URL: strings.TrimSpace(v.Link), Title: strings.TrimSpace(v.Title)}
			if page.ID == "" && page.URL == "" {
				page.ID = v.ID
			}
			threads[v.ID] = page
		case "post":
			var v disqusPost
			if err := d.DecodeElement(&v, &e); err != nil {
				return nil, fmt.Errorf("a post of Disqus: %w", err)
			}
			page, ok := threads[v.Thread.ID]
			if !ok {
				src.skip("of a thread that the export does not have")
				continue
			}
			c := Comment{
				Page: page, ID: v.ID, Parent: v.Parent.ID, Text: Text(v.Message), TS: disqusTime(v.CreatedAt),
				Author: Author{Key: v.Author.Username, Name: v.Author.Name, Email: v.Author.Email},
			}
			switch {
			case v.Deleted:
				c.Gone = "deleted"
			case v.Spam:
				c.Gone = "spam"
			}
			src.Comments = append(src.Comments, c)
		default:
			if err := d.Skip(); err != nil {
				return nil, fmt.Errorf("the export of Disqus: %w", err)
			}
		}
	}
	if !root {
		return nil, errors.New("no export of Disqus: it is empty")
	}
	return src, nil
}

// disqusTime reads a time in UTC. Their exports have a Z, and their documentation has none.
func disqusTime(s string) time.Time {
	t, _ := time.Parse("2006-01-02T15:04:05Z07:00", strings.TrimSuffix(strings.TrimSpace(s), "Z")+"Z")
	return t
}
