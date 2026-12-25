package preview

import (
	"io"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
	"golang.org/x/net/html/charset"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/webhook"
)

const (
	maxURL         = 2000
	maxTitle       = 300
	maxDescription = 500
	maxSiteName    = 100
	// maxMetas is how many tags of a page are looked at.
	maxMetas = 500
)

// Preview is what a page says of itself.
type Preview struct {
	// URL is the link as it is in the message.
	URL         string `json:"url"`
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
	SiteName    string `json:"site_name,omitempty"`
	Image       *Image `json:"image,omitempty"`
}

// Image is not looked at: its size is what the page says.
type Image struct {
	URL    string `json:"url"`
	Width  int    `json:"width,omitempty"`
	Height int    `json:"height,omitempty"`
}

var (
	link    = regexp.MustCompile(`(?i)https?://[^\s<>"` + "`" + `]+`)
	unshown = regexp.MustCompile("(?s)```.*?(?:```|$)|`[^`\n]*`|\\|\\|.+?\\|\\|")
)

// Links finds the first max links of a text that have a scheme, each once. Those in code
// and in spoilers are not meant to be opened.
func Links(body string, format directory.Format, max int) []string {
	if format == directory.FormatMarkdown {
		body = unshown.ReplaceAllString(body, " ")
	}
	var out []string
	seen := map[string]bool{}
	for _, raw := range link.FindAllString(body, 10*max) {
		raw = trimLink(raw, format)
		u, err := parseURL(raw)
		if err != nil {
			continue
		}
		u.Fragment = ""
		if key := u.String(); !seen[key] {
			seen[key] = true
			if out = append(out, raw); len(out) == max {
				break
			}
		}
	}
	return out
}

// trimLink takes off what belongs to the sentence and not to the link.
func trimLink(raw string, format directory.Format) string {
	if i := strings.Index(raw, "]("); i > 0 && format == directory.FormatMarkdown { // [https://a](https://a)
		raw = raw[:i]
	}
	for raw != "" {
		last := raw[len(raw)-1]
		switch {
		case strings.IndexByte(".,;:!?'*_~|", last) >= 0:
		case last == ')' && strings.Count(raw, ")") > strings.Count(raw, "("):
		case last == ']' && strings.Count(raw, "]") > strings.Count(raw, "["):
		default:
			return raw
		}
		raw = raw[:len(raw)-1]
	}
	return raw
}

// parse reads a page up to its body.
func parse(r io.Reader, contentType string, at *url.URL) *Preview {
	utf8, err := charset.NewReader(r, contentType)
	if err != nil {
		return nil
	}
	var (
		z     = html.NewTokenizer(utf8)
		said  = map[string]string{}
		title string
		metas int
	)
	z.SetMaxBuf(maxPage)
scan:
	for {
		switch z.Next() {
		case html.ErrorToken:
			break scan // the end, or as far as it is read
		case html.EndTagToken:
			if name, _ := z.TagName(); atom.Lookup(name) == atom.Head {
				break scan
			}
		case html.StartTagToken, html.SelfClosingTagToken:
			name, more := z.TagName()
			switch atom.Lookup(name) {
			case atom.Body:
				break scan
			case atom.Title:
				if title == "" && z.Next() == html.TextToken {
					title = string(z.Text())
				}
			case atom.Meta:
				if metas++; metas > maxMetas {
					break scan
				}
				var key, content string
				for more {
					var k, v []byte
					k, v, more = z.TagAttr()
					switch string(k) {
					case "property", "name":
						if key == "" || strings.HasPrefix(string(v), "og:") {
							key = strings.ToLower(strings.TrimSpace(string(v)))
						}
					case "content":
						content = string(v)
					}
				}
				if _, ok := said[key]; !ok && content != "" {
					said[key] = content
				}
			}
		}
	}
	first := func(max int, vs ...string) string {
		for _, v := range vs {
			if v = clean(v, max); v != "" {
				return v
			}
		}
		return ""
	}
	p := &Preview{
		Title:       first(maxTitle, said["og:title"], said["twitter:title"], html.UnescapeString(title)),
		Description: first(maxDescription, said["og:description"], said["twitter:description"], said["description"]),
		SiteName:    first(maxSiteName, said["og:site_name"]),
	}
	if p.Title == "" {
		return nil
	}
	for _, raw := range []string{said["og:image:secure_url"], said["og:image"], said["og:image:url"], said["twitter:image"], said["twitter:image:src"]} {
		if u := imageURL(at, raw); u != "" {
			p.Image = &Image{URL: u}
			w, h := pixels(said["og:image:width"]), pixels(said["og:image:height"])
			if w > 0 && h > 0 {
				p.Image.Width, p.Image.Height = w, h
			}
			break
		}
	}
	return p
}

// imageURL is empty for what a page of others should not load.
func imageURL(at *url.URL, raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > maxURL {
		return ""
	}
	u, err := at.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || !webhook.PublicHost(u.Hostname()) {
		return ""
	}
	if s := u.String(); len(s) <= maxURL {
		return s
	}
	return ""
}

func pixels(s string) int {
	n, err := strconv.Atoi(strings.TrimSpace(s))
	if err != nil || n < 0 || n > 100_000 {
		return 0
	}
	return n
}

// clean makes one line of a text, without what cannot be seen or turns it around.
func clean(s string, max int) string {
	s = strings.Join(strings.Fields(strings.Map(func(r rune) rune {
		switch {
		case r == unicode.ReplacementChar || unicode.Is(unicode.Bidi_Control, r):
			return -1
		case unicode.IsControl(r):
			return ' '
		}
		return r
	}, strings.ToValidUTF8(s, ""))), " ")
	if rs := []rune(s); len(rs) > max {
		return strings.TrimSpace(string(rs[:max-1])) + "…"
	}
	return s
}
