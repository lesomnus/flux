// Package markup reads the markup of markdown boards as far as it takes to say a message
// in plain words, where flux itself shows one: in notifications.
//
// It is toText of sdk/packages/content in Go, mark by mark, since what is taken for a
// spoiler there must be one here. testdata/text.json has texts that both are held to.
package markup

import (
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	// Spoiler stands where somebody hid something.
	Spoiler = "▒▒▒"
	// Mention stands for a participant, whose name is not known here.
	Mention = "@…"

	maxLength = 64 << 10
	maxDepth  = 4
	maxURL    = 2000
)

// Text is a message without its marks. It is not HTML.
func Text(body string) string {
	if len(body) > maxLength {
		body = body[:maxLength]
	}
	body = strings.ToValidUTF8(body, "")
	body = strings.ReplaceAll(strings.ReplaceAll(body, "\r\n", "\n"), "\r", "\n")
	return strings.Join(blocks(strings.Split(body, "\n"), 0), "\n\n")
}

var (
	fence    = regexp.MustCompile("^ {0,3}```([\\w+#.-]{0,32})[ \t]*$")
	fenceEnd = regexp.MustCompile("^ {0,3}```[ \t]*$")
	quote    = regexp.MustCompile(`^ {0,3}> ?`)
	item     = regexp.MustCompile(`^ {0,3}(?:[-*+]|(\d{1,3})[.)])[ \t]+`)
	goesOn   = regexp.MustCompile(`^(?: {2}|\t)[ \t]*\S`)
)

// listItem is what begins an item: the length of its mark, and its number or "".
func listItem(line string) (mark int, number string, ok bool) {
	m := item.FindStringSubmatch(line)
	if m == nil || trimSpace(line[len(m[0]):]) == "" {
		return 0, "", false
	}
	if r, _ := utf8.DecodeRuneInString(line[len(m[0]):]); isSpace(r) {
		return 0, "", false
	}
	return len(m[0]), m[1], true
}

func blocks(lines []string, depth int) []string {
	var out, words []string
	flush := func() {
		if len(words) == 0 {
			return
		}
		out = append(out, inline(strings.Join(words, "\n")))
		words = nil
	}
	for i := 0; i < len(lines); {
		line := lines[i]
		if trimSpace(line) == "" {
			flush()
			i++
			continue
		}
		if fence.MatchString(line) {
			flush()
			i++
			start := i
			for i < len(lines) && !fenceEnd.MatchString(lines[i]) {
				i++
			}
			out = append(out, strings.Join(lines[start:i], "\n"))
			i++
			continue
		}
		if depth < maxDepth && quote.MatchString(line) {
			flush()
			var inner []string
			for ; i < len(lines) && quote.MatchString(lines[i]); i++ {
				inner = append(inner, lines[i][len(quote.FindString(lines[i])):])
			}
			out = append(out, indent(blocks(inner, depth+1), "> ", "> "))
			continue
		}
		if mark, number, ok := listItem(line); ok && depth < maxDepth && (len(words) == 0 || number == "" || number == "1") {
			flush()
			ordered := number != ""
			first, _ := strconv.Atoi(number)
			var items []string
			for ok {
				inner, common := []string{lines[i][mark:]}, 0
				for i++; i < len(lines); i++ {
					next := lines[i]
					spaces := len(next) - len(strings.TrimLeft(next, " \t"))
					if spaces == len(next) {
						if i+1 >= len(lines) || !goesOn.MatchString(lines[i+1]) {
							break
						}
						inner = append(inner, "")
						continue
					}
					if spaces < 2 && next[0] != '\t' {
						break
					}
					if common == 0 {
						common = spaces
					}
					inner = append(inner, next[min(common, spaces):])
				}
				head := "- "
				if ordered {
					head = strconv.Itoa(first+len(items)) + ". "
				}
				items = append(items, indent(blocks(inner, depth+1), head, "  "))
				after := i
				if i < len(lines) && trimSpace(lines[i]) == "" {
					after++
				}
				if ok = after < len(lines); ok {
					mark, number, ok = listItem(lines[after])
					ok = ok && (number != "") == ordered
				}
				if ok {
					i = after
				}
			}
			out = append(out, strings.Join(items, "\n"))
			continue
		}
		words = append(words, line)
		i++
	}
	flush()
	return out
}

func indent(blocks []string, first, rest string) string {
	return first + strings.ReplaceAll(strings.Join(blocks, "\n"), "\n", "\n"+rest)
}

var (
	mention  = regexp.MustCompile(`^<@[A-Za-z0-9_:-]{1,64}>`)
	codeSpan = regexp.MustCompile("^(?:```([^`\n]+)```|`([^`\n]+)`)")
)

// open is a mark that nothing closed yet, and the text after it.
type open struct {
	mark string
	link bool
	text strings.Builder
	any  bool // whether something came after it, be it without a text
}

// inline follows the function of the name in parse.ts. See there for why.
func inline(s string) string {
	var (
		root  strings.Builder
		stack []*open
	)
	add := func(t string) {
		if len(stack) == 0 {
			root.WriteString(t)
			return
		}
		top := stack[len(stack)-1]
		top.text.WriteString(t)
		top.any = true
	}
	find := func(is func(*open) bool) int {
		for i, o := range stack {
			if is(o) {
				return i
			}
		}
		return -1
	}
	link := func(o *open) bool { return o.link }
	drop := func(from int) {
		for len(stack) > from {
			o := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			add(o.mark + o.text.String())
		}
	}
	i := 0
	span := func(mark string) {
		before, after := ' ', ' '
		if i > 0 {
			before, _ = utf8.DecodeLastRuneInString(s[:i])
		}
		if i+len(mark) < len(s) {
			after, _ = utf8.DecodeRuneInString(s[i+len(mark):])
		}
		inWord := mark == "_"
		// The two marks of italics are one kind.
		n := find(func(o *open) bool { return o.mark == mark || inWord && o.mark == "*" || mark == "*" && o.mark == "_" })
		switch {
		case n >= 0:
			o := stack[n]
			empty := n == len(stack)-1 && !o.any
			if o.mark != mark || isSpace(before) || empty || inWord && isWord(after) {
				add(mark)
				break
			}
			drop(n + 1)
			stack = stack[:n]
			if mark == "||" {
				add(Spoiler)
			} else {
				add(o.text.String())
			}
		case isSpace(after) || inWord && isWord(before):
			add(mark)
		default:
			stack = append(stack, &open{mark: mark})
		}
		i += len(mark)
	}
	for i < len(s) {
		c, rest := s[i], s[i:]
		switch {
		case c == '\n':
			add("\n")
			i++
			for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
				i++
			}
			continue
		case c == 'h' || c == 'H':
			raw := trimLink(bare(rest))
			if raw == "" {
				raw = rest[:1]
			}
			add(raw)
			i += len(raw)
			continue
		case c == '<':
			if m := mention.FindString(rest); m != "" {
				add(Mention)
				i += len(m)
				continue
			}
		case c == '\\' && len(rest) > 1 && isPunct(rest[1]):
			add(rest[1:2])
			i += 2
			continue
		case c == '`':
			if m := codeSpan.FindStringSubmatch(rest); m != nil {
				add(m[1] + m[2])
				i += len(m[0])
				continue
			}
		case c == '*':
			if !strings.HasPrefix(rest, "**") || len(stack) > 0 && stack[len(stack)-1].mark == "*" && strings.HasPrefix(rest, "***") {
				span("*")
			} else {
				span("**")
			}
			continue
		case c == '_':
			span("_")
			continue
		case strings.HasPrefix(rest, "~~"):
			span("~~")
			continue
		case strings.HasPrefix(rest, "||"):
			span("||")
			continue
		case c == '[':
			if find(link) < 0 {
				stack = append(stack, &open{mark: "[", link: true})
				i++
				continue
			}
		case c == ']':
			n := find(link)
			if n < 0 {
				break
			}
			raw, good := "", false
			if strings.HasPrefix(rest, "](") {
				raw, good = target(rest[2:])
			}
			o := stack[n]
			if !good || !safe(raw) || n == len(stack)-1 && !o.any {
				// It goes on being text, and what was opened inside of it stays open.
				stack = append(stack[:n], stack[n+1:]...)
				to := &root
				if n > 0 {
					to, stack[n-1].any = &stack[n-1].text, true
				}
				to.WriteString(o.mark + o.text.String())
				add("]")
				i++
				continue
			}
			drop(n + 1)
			stack = stack[:n]
			add(o.text.String())
			i += len(raw) + 3
			continue
		}
		_, size := utf8.DecodeRuneInString(rest)
		add(rest[:size])
		i += size
	}
	drop(0)
	return root.String()
}

// bare is the URL that a text begins with, or empty.
func bare(s string) string {
	scheme := len("http://")
	if len(s) > 4 && (s[4] == 's' || s[4] == 'S') {
		scheme++
	}
	if len(s) <= scheme || !strings.EqualFold(s[:4], "http") || s[scheme-3:scheme] != "://" {
		return ""
	}
	end, n := scheme, 0
	for i, r := range s[scheme:] {
		if n == maxURL || isSpace(r) || strings.ContainsRune("<>\"`", r) {
			break
		}
		n++
		end = scheme + i + utf8.RuneLen(r)
	}
	if end == scheme {
		return ""
	}
	return s[:end]
}

// target is what is between the parentheses of a link, those in pairs included.
func target(s string) (string, bool) {
	depth := 0
	for i := 0; i < len(s) && i <= maxURL; i++ {
		switch c := s[i]; {
		case c <= ' ':
			return "", false
		case c == '(':
			if depth++; depth > 32 {
				return "", false
			}
		case c == ')':
			if depth == 0 {
				return s[:i], true
			}
			depth--
		}
	}
	return "", false
}

// safe is about safeURL: what differs has marks shown or not, and nothing is linked here.
func safe(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.User != nil {
		return false
	}
	return u.Scheme == "mailto" || (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != ""
}

func trimLink(raw string) string {
	if i := strings.Index(raw, "]("); i > 0 {
		raw = raw[:i]
	}
	round, square := strings.Count(raw, ")")-strings.Count(raw, "("), strings.Count(raw, "]")-strings.Count(raw, "[")
	for raw != "" {
		switch last := raw[len(raw)-1]; {
		case strings.IndexByte(".,;:!?'*_~|", last) >= 0:
		case last == ')' && round > 0:
			round--
		case last == ']' && square > 0:
			square--
		default:
			return raw
		}
		raw = raw[:len(raw)-1]
	}
	return raw
}

func isPunct(c byte) bool {
	return c >= '!' && c <= '/' || c >= ':' && c <= '@' || c >= '[' && c <= '`' || c >= '{' && c <= '~'
}

func isWord(r rune) bool { return r == '_' || unicode.IsLetter(r) || unicode.IsNumber(r) }

// isSpace is what a browser takes for a space.
func isSpace(r rune) bool { return r != '\u0085' && unicode.IsSpace(r) || r == '\ufeff' }

func trimSpace(s string) string { return strings.TrimFunc(s, isSpace) }
