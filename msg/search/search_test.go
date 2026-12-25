package search

import (
	"reflect"
	"slices"
	"strings"
	"testing"
	"unicode/utf16"

	"golang.org/x/text/unicode/norm"
)

func TestFind(t *testing.T) {
	for _, c := range []struct {
		query, text string
		// want is what the matches cover, or nothing when it is not found.
		want []string
	}{
		{`의자`, `회의실의자를 옮겼어요`, []string{"의자"}},
		{norm.NFD.String(`의자`), `회의실의자를`, []string{"의자"}},
		{`의자`, norm.NFD.String(`회의실의자를`), []string{norm.NFD.String("의자")}},
		{`자`, `의자`, []string{"자"}},
		{`의자`, `의 자`, nil},
		{`의자`, `의사 자의`, nil},
		{`의자 옮`, `회의실의자를 옮겼어요`, []string{"의자", "옮"}},
		{`"의자를 옮"`, "의자를 \n 옮겼어요", []string{"의자를 \n 옮"}},
		{`“의자를 옮”`, "의자를 옮겼어요", []string{"의자를 옮"}},
		{`"의자를 옮"`, "옮긴 의자를", nil},
		{`MEET`, `a Meeting, ｍｅｅｔ!`, []string{"Meet", "ｍｅｅｔ"}},
		{`meet 회의`, `회의 meeting`, []string{"회의 meet"[:6], "meet"}},
		{`😂`, `ㅋㅋ😂😂 a`, []string{"😂😂"}},
		{`a`, `😂a`, []string{"a"}},
		{`ㅋㅋ`, `ㅋㅋㅋㅋ`, []string{"ㅋㅋㅋㅋ"}},
		{`it's \o/`, `it's \o/`, []string{"it's", `\o/`}},
	} {
		q, err := Parse(c.query)
		if err != nil {
			t.Fatalf("%s: %v", c.query, err)
		}
		places, ok := q.Find(c.text)
		units := utf16.Encode([]rune(c.text))
		var got []string
		for _, p := range places {
			got = append(got, string(utf16.Decode(units[p[0]:p[1]])))
		}
		if ok != (c.want != nil) || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s in %s: %v %q", c.query, c.text, ok, got)
		}

		// What finds has all the needles, or the index would hide it.
		grams := Grams(c.text)
		for _, n := range q.Needles() {
			if ok && !slices.ContainsFunc(grams, func(g string) bool {
				return g == n || len([]rune(n)) == 1 && strings.HasPrefix(g, n)
			}) {
				t.Errorf("%s in %s: %q is not among %q", c.query, c.text, n, grams)
			}
		}
	}
}

func TestNames(t *testing.T) {
	q, _ := Parse("Report.PDF 회의")
	if places, ok := q.Find("오늘 회의", "2026 report.pdf"); !ok || !reflect.DeepEqual(places, [][2]int{{3, 5}}) {
		t.Error(places, ok)
	}
	if _, ok := q.Find("오늘", "report.pdf"); ok {
		t.Error("found without 회의")
	}
	q, _ = Parse(`"오늘 report"`)
	if _, ok := q.Find("오늘", "report.pdf"); ok {
		t.Error("a phrase is not across a name")
	}
}

func TestParse(t *testing.T) {
	for _, s := range []string{"", "  ", `""`, "\u200b", `" "`} {
		if _, err := Parse(s); err != ErrEmpty {
			t.Errorf("%q: %v", s, err)
		}
	}
	for _, s := range []string{strings.Repeat("가", 101), "a b c d e f g h i j k", strings.Repeat("\u200b", 1e5)} {
		if _, err := Parse(s); err != ErrTooLong {
			t.Errorf("%.20q: %v", s, err)
		}
	}
	if q, err := Parse(strings.Repeat("가", 100) + "\u200b"); err != nil || len(q.Needles()) != 1 {
		t.Error(q, err)
	}
}

func TestGrams(t *testing.T) {
	if got, want := Grams("의자 A의자"), []string{"a의", "의자", "자"}; !reflect.DeepEqual(got, want) {
		t.Errorf("%q", got)
	}
	var b strings.Builder
	for i := range MaxText + 10 {
		b.WriteRune(rune(0xAC00 + i))
	}
	if n := len(Grams(b.String())); n != MaxText {
		t.Error(n)
	}
}

func FuzzFind(f *testing.F) {
	f.Add("회의실의자 ﷺ e\u0301", "의자")
	f.Fuzz(func(t *testing.T, text, query string) {
		if q, err := Parse(query); err == nil {
			places, _ := q.Find(strings.ToValidUTF8(text, ""))
			n := len(utf16.Encode([]rune(strings.ToValidUTF8(text, ""))))
			for i, p := range places {
				if p[0] >= p[1] || p[1] > n || i > 0 && p[0] <= places[i-1][1] {
					t.Fatal(places, n)
				}
			}
		}
	})
}
