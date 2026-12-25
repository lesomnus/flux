// Package search is what a search looks for in a text. A text is cut into pairs of
// characters, since Korean puts particles right after a word and has no spaces to
// tell them apart: 의자 is found in 회의실의자를. It keeps nothing and asks nobody.
package search

import (
	"errors"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/lesomnus/flux/msg/moderation"
)

const (
	// MaxQuery is in characters, as normalized.
	MaxQuery = 100
	MaxTerms = 10
	// MaxText is how many characters of a text are indexed, as normalized. The rest is
	// not found.
	MaxText = 4000
	// maxPlaces is how many places of one message are told.
	maxPlaces = 20
)

var (
	ErrEmpty   = errors.New("there is nothing to look for")
	ErrTooLong = errors.New("a query is 100 characters and 10 words at most")
)

// Grams is what a message is indexed by, of its body and the names of its files: every
// two neighbours of a word, and its last character alone. So each character of a word
// begins one of them.
func Grams(texts ...string) []string {
	out := []string{}
	for _, text := range texts {
		text = moderation.Normalize(text)
		n := 0
		for i := range text {
			if n++; n > MaxText {
				text = text[:i]
				break
			}
		}
		out = append(out, grams(text, true)...)
	}
	slices.Sort(out)
	return slices.Compact(out)
}

func grams(text string, last bool) []string {
	var out []string
	for w := range strings.FieldsSeq(text) {
		for {
			_, a := utf8.DecodeRuneInString(w)
			_, b := utf8.DecodeRuneInString(w[a:])
			if b == 0 {
				break
			}
			out = append(out, w[:a+b])
			w = w[a:]
		}
		if last {
			out = append(out, w)
		}
	}
	return out
}

// Query is a few terms, all of which have to be in a text.
type Query struct {
	// terms are normalized, with one space between the words of a phrase.
	terms []string
}

// Parse reads what somebody typed: words, and phrases in double quotes.
func Parse(s string) (*Query, error) {
	if len(s) > 100*MaxQuery {
		return nil, ErrTooLong
	}
	s = moderation.Normalize(s)
	if utf8.RuneCountInString(s) > MaxQuery {
		return nil, ErrTooLong
	}
	q := &Query{}
	add := func(term string) {
		if term != "" && !slices.Contains(q.terms, term) {
			q.terms = append(q.terms, term)
		}
	}
	// Phones type the curly ones. A quote that is not closed goes to the end.
	for i, part := range strings.Split(strings.NewReplacer("“", `"`, "”", `"`, "„", `"`).Replace(s), `"`) {
		words := strings.Fields(part)
		if i%2 == 1 {
			add(strings.Join(words, " "))
			continue
		}
		for _, w := range words {
			add(w)
		}
	}
	switch {
	case len(q.terms) == 0:
		return nil, ErrEmpty
	case len(q.terms) > MaxTerms:
		return nil, ErrTooLong
	}
	return q, nil
}

// Needles are among the [Grams] of every text that the query is found in. One of a
// single character stands for all that begin with it. Other texts may have all of them
// too, so [Query.Find] has the last word.
func (q *Query) Needles() []string {
	var out []string
	for _, t := range q.terms {
		for w := range strings.FieldsSeq(t) {
			if utf8.RuneCountInString(w) == 1 {
				out = append(out, w)
			} else {
				out = append(out, grams(w, false)...)
			}
		}
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// Find reports whether every term is in the text or in one of the names, and where the
// first few are in the text: from and to, in its order and apart from each other, in
// the units that JavaScript counts strings in.
func (q *Query) Find(text string, names ...string) (places [][2]int, ok bool) {
	for i, name := range names {
		names[i], _ = oneSpace(moderation.NormalizeAt(name))
	}
	places = [][2]int{}
	plain, at := oneSpace(moderation.NormalizeAt(text))
	for _, t := range q.terms {
		for off, n := 0, 0; n < maxPlaces; n++ {
			i := strings.Index(plain[off:], t)
			if i < 0 {
				if n == 0 && !slices.ContainsFunc(names, func(name string) bool { return strings.Contains(name, t) }) {
					return nil, false
				}
				break
			}
			from, to := off+i, off+i+len(t)
			// A piece of the text may be several characters here, and is whole in the answer.
			end := len(text)
			for j := to; j < len(at); j++ {
				if at[j] > at[to-1] {
					end = at[j]
					break
				}
			}
			places = append(places, [2]int{at[from], end})
			off = to
		}
	}
	return units(text, merge(places)), true
}

// oneSpace makes any space between words a single one.
func oneSpace(s string, at []int) (string, []int) {
	var (
		out    strings.Builder
		places = make([]int, 0, len(at))
		space  bool
	)
	out.Grow(len(s))
	for i, r := range s {
		if unicode.IsSpace(r) {
			if !space {
				out.WriteByte(' ')
				places = append(places, at[i])
			}
			space = true
			continue
		}
		space = false
		n := utf8.RuneLen(r)
		out.WriteString(s[i : i+n])
		places = append(places, at[i:i+n]...)
	}
	return out.String(), places
}

func merge(places [][2]int) [][2]int {
	slices.SortFunc(places, func(a, b [2]int) int { return a[0] - b[0] })
	out := places[:0]
	for _, p := range places {
		if n := len(out); n > 0 && p[0] <= out[n-1][1] {
			out[n-1][1] = max(out[n-1][1], p[1])
		} else {
			out = append(out, p)
		}
	}
	return out[:min(len(out), maxPlaces)]
}

// units turns places in bytes, which are in order, into places in UTF-16.
func units(text string, places [][2]int) [][2]int {
	at, n := 0, 0
	to := func(b int) int {
		for _, r := range text[at:b] {
			n++
			if r > 0xFFFF {
				n++
			}
		}
		at = b
		return n
	}
	for i := range places {
		places[i] = [2]int{to(places[i][0]), to(places[i][1])}
	}
	return places
}
