package importer

import (
	"html"
	"io"
	"regexp"
	"strings"
)

var (
	comment = regexp.MustCompile(`(?s)<!--.*?-->`)
	unread  = regexp.MustCompile(`(?is)<(script|style)\b.*?</(script|style)\s*>`)
	tag     = regexp.MustCompile(`(?s)</?([a-zA-Z][a-zA-Z0-9]*)((?:[^>"']|"[^"]*"|'[^']*')*)>`)
	href    = regexp.MustCompile(`(?is)\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))`)
	alt     = regexp.MustCompile(`(?is)\balt\s*=\s*(?:"([^"]*)"|'([^']*)')`)
	blanks  = regexp.MustCompile(`[ \t]+\n`)
	spaces  = regexp.MustCompile(`[ \t\r\n]+`)
	gaps    = regexp.MustCompile(`\n{3,}`)
)

// Text is what HTML of a comment says, since a message of flux has no HTML. It is
// shown as text or small markup wherever it goes, so what this misses is ugly, and never dangerous.
func Text(s string) string {
	s = unread.ReplaceAllString(comment.ReplaceAllString(s, ""), "")
	var (
		out     []byte
		at, pre int
		link    string // of the <a> that is open, and where its text starts
		from    int
	)
	text := func(t string) {
		if pre == 0 {
			t = spaces.ReplaceAllString(t, " ")
			if len(out) == 0 || out[len(out)-1] == '\n' {
				t = strings.TrimLeft(t, " ")
			}
		}
		out = append(out, html.UnescapeString(t)...)
	}
	for _, m := range tag.FindAllStringSubmatchIndex(s, -1) {
		text(s[at:m[0]])
		at = m[1]
		name, attrs, closing := strings.ToLower(s[m[2]:m[3]]), s[m[4]:m[5]], s[m[0]+1] == '/'
		switch name {
		case "br", "tr":
			out = append(out, '\n')
		case "p", "div", "blockquote", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "table":
			out = append(out, "\n\n"...)
		case "li":
			if !closing {
				out = append(out, "\n- "...)
			}
		case "pre":
			out = append(out, "\n\n"...)
			if closing {
				pre = max(pre-1, 0)
			} else {
				pre++
			}
		case "img":
			if u := first(href, attrs); u != "" {
				out = append(out, strings.TrimSpace(first(alt, attrs)+" "+u)...)
			}
		case "a":
			if !closing {
				link, from = first(href, attrs), len(out)
				break
			}
			said := strings.TrimSpace(string(out[from:]))
			if strings.HasPrefix(link, "http") && !strings.Contains(said, link) {
				// The text of a long link is often the start of it.
				if short := strings.TrimRight(said, ".…"); strings.Contains(link, short) {
					out = append(out[:from], link...)
				} else {
					out = append(out, " ("+link+")"...)
				}
			}
			link, from = "", len(out)
		}
	}
	text(s[at:])
	t := blanks.ReplaceAllString(string(out), "\n")
	return strings.TrimSpace(gaps.ReplaceAllString(t, "\n\n"))
}

func first(re *regexp.Regexp, s string) string {
	for i, v := range re.FindStringSubmatch(s) {
		if i > 0 && v != "" {
			return html.UnescapeString(v)
		}
	}
	return ""
}

// xmlText takes out the control characters that exports have in them, and XML may not.
type xmlText struct{ r io.Reader }

func (x xmlText) Read(p []byte) (int, error) {
	n, err := x.r.Read(p)
	for i, c := range p[:n] {
		if c < 0x20 && c != '\t' && c != '\n' && c != '\r' {
			p[i] = ' '
		}
	}
	return n, err
}
