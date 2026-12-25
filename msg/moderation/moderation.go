// Package moderation looks at the text of a message: for words that a board does
// not want, for links, and whether it is the same as another. It keeps nothing and
// asks nobody.
package moderation

import (
	"bytes"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

// Action is what becomes of a message that a pattern is found in.
type Action string

const (
	Mask   Action = "mask"
	Hold   Action = "hold"
	Reject Action = "reject"
)

func (a Action) Valid() bool { return a == Mask || a == Hold || a == Reject }

const (
	// MaxPattern is in characters, as given.
	MaxPattern = 100
	// MaxPatterns is of one board. Every message of the board is searched for each.
	MaxPatterns = 500
	maxStars    = 4
)

// Entry is a line of a blocklist. The pattern is found anywhere in the text; a `*`
// in it stands for any characters, or none, of one line.
type Entry struct {
	Pattern string
	Action  Action
}

// CheckPattern says what is wrong with a pattern.
func CheckPattern(p string) error {
	switch {
	case !utf8.ValidString(p) || strings.ContainsFunc(p, unicode.IsControl):
		return errors.New("a pattern is one line of text")
	case utf8.RuneCountInString(p) > MaxPattern:
		return errors.New("a pattern is 100 characters at most")
	case strings.Count(p, "*") > maxStars:
		return errors.New("a pattern has 4 * at most")
	case strings.TrimSpace(strings.Join(compile(p), "")) == "":
		return errors.New("a pattern needs something to look for")
	}
	return nil
}

// Blocklist is the entries of one board, ready to search with. Nil has none.
type Blocklist struct{ of map[Action][][]string }

func Compile(entries []Entry) *Blocklist {
	if len(entries) == 0 {
		return nil
	}
	b := &Blocklist{of: map[Action][][]string{}}
	for _, e := range entries {
		if parts := compile(e.Pattern); len(parts) > 0 {
			b.of[e.Action] = append(b.of[e.Action], parts)
		}
	}
	return b
}

// compile returns what has to be found one after the other.
func compile(pattern string) []string {
	// A star would be one after normalization too, but so would its full-width twin.
	var parts []string
	for _, p := range strings.Split(pattern, "*") {
		if p = Normalize(p); p != "" {
			parts = append(parts, p)
		}
	}
	return parts
}

// find returns where the parts are in a line. The leftmost place of each part will
// do: when there is any way to find them all, there is this one. So it reads the
// line once per part, whatever they are.
func find(line string, parts []string) (from, to int, ok bool) {
	for i, p := range parts {
		at := strings.Index(line[to:], p)
		if at < 0 {
			return 0, 0, false
		}
		if i == 0 {
			from = at
		}
		to += at + len(p)
	}
	return from, to, true
}

func anyOf(patterns [][]string, text string) bool {
	return slices.ContainsFunc(patterns, func(parts []string) bool {
		if len(parts) == 1 {
			return strings.Contains(text, parts[0])
		}
		for line := range strings.SplitSeq(text, "\n") {
			if _, _, ok := find(line, parts); ok {
				return true
			}
		}
		return false
	})
}

// Check returns [Reject], [Hold] or nothing for the text, and the text with what is
// to be masked replaced by stars, one for each character.
func (b *Blocklist) Check(text string) (Action, string) {
	if b == nil || text == "" {
		return "", text
	}
	plain := Normalize(text)
	switch {
	case anyOf(b.of[Reject], plain):
		return Reject, text
	case anyOf(b.of[Mask], plain):
		text = mask(text, b.of[Mask])
	}
	if anyOf(b.of[Hold], plain) {
		return Hold, text
	}
	return "", text
}

// Has reports whether any entry, whatever its action, is found in the text.
func (b *Blocklist) Has(text string) bool {
	if b == nil {
		return false
	}
	plain := Normalize(text)
	return anyOf(b.of[Reject], plain) || anyOf(b.of[Hold], plain) || anyOf(b.of[Mask], plain)
}

func mask(text string, patterns [][]string) string {
	plain, at := normalize(text, true)
	hide := make([]bool, len(text))
	for _, parts := range patterns {
		start := 0 // of the line
		for line := range strings.SplitSeq(plain, "\n") {
			for off := 0; ; {
				from, to, ok := find(line[off:], parts)
				if !ok {
					break
				}
				first, last := start+off+from, start+off+to
				end := len(text)
				if i := slices.IndexFunc(at[last:], func(v int) bool { return v > at[last-1] }); i >= 0 {
					end = at[last+i]
				}
				for i := at[first]; i < end; i++ {
					hide[i] = true
				}
				off += to
			}
			start += len(line) + 1
		}
	}
	var out strings.Builder
	for i, r := range text {
		if hide[i] {
			r = '*'
		}
		out.WriteRune(r)
	}
	return out.String()
}

// Normalize makes texts that look the same be the same, more or less: NFKC, in one
// case, without characters that have no looks. A syllable of Hangul is one character
// however it was typed, so a part of one is not found in it.
func Normalize(s string) string {
	plain, _ := normalize(s, false)
	return plain
}

// NormalizeAt is [Normalize] that also returns, for each byte, where in s the piece
// begins that it is of.
func NormalizeAt(s string) (string, []int) { return normalize(s, true) }

// normalize also returns, for each byte, where in s the piece begins that it is of.
func normalize(s string, places bool) (string, []int) {
	var (
		out strings.Builder
		at  []int
		it  norm.Iter
	)
	out.Grow(len(s))
	it.InitString(norm.NFKC, s)
	for !it.Done() {
		pos, before := it.Pos(), out.Len()
		for piece := it.Next(); len(piece) > 0; {
			r, n := utf8.DecodeRune(piece)
			piece = piece[n:]
			if !unicode.Is(unicode.Cf, r) {
				out.WriteRune(unicode.ToLower(unicode.ToUpper(r)))
			}
		}
		if places {
			for range out.Len() - before {
				at = append(at, pos)
			}
		}
	}
	return out.String(), at
}

// link is what a reader would take for one: with a scheme, with www, or a name in a
// domain that is seen often.
var link = regexp.MustCompile(`(?:https?://|\bwww\.)[^\s<>"]+|` +
	`\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|info|biz|io|co|kr|jp|cn|ru|me|ly|gg|gl|tv|cc|to|xyz|top|shop|site|store|online|link|click|live|club|app|dev|page)\b(?:/[^\s<>"]*)?`)

// Links counts the links in a text, up to max of them.
func Links(text string, max int) int {
	return len(link.FindAllStringIndex(Normalize(text), max))
}

// Strings joins the strings that are anywhere in a JSON value, a line each. The
// names of fields are not among them.
func Strings(raw json.RawMessage) string {
	if !bytes.ContainsRune(raw, '"') {
		return ""
	}
	var (
		out  strings.Builder
		v    any
		walk func(any)
	)
	if json.Unmarshal(raw, &v) != nil {
		return ""
	}
	walk = func(v any) {
		switch v := v.(type) {
		case string:
			out.WriteString(v)
			out.WriteByte('\n')
		case []any:
			for _, v := range v {
				walk(v)
			}
		case map[string]any:
			for _, v := range v {
				walk(v)
			}
		}
	}
	walk(v)
	return out.String()
}
