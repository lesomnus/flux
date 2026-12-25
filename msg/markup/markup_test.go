package markup

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// What the package for browsers says of the same texts: sdk/packages/content/test.
func TestText(t *testing.T) {
	raw, err := os.ReadFile("testdata/text.json")
	if err != nil {
		t.Fatal(err)
	}
	var texts [][2]string
	if err := json.Unmarshal(raw, &texts); err != nil || len(texts) < 1000 {
		t.Fatal(len(texts), err)
	}
	wrong := 0
	for _, v := range texts {
		if got := Text(v[0]); got != v[1] {
			if wrong++; wrong < 10 {
				t.Errorf("%q\n got %q\nwant %q", v[0], got, v[1])
			}
		}
	}
	if wrong > 0 {
		t.Errorf("%d of %d", wrong, len(texts))
	}
}

func TestTextTakesNoTime(t *testing.T) {
	for _, piece := range []string{"*a ", "[a](", "[", "||a", "`a", "http://", "https://a)", "> ", "- ", "  - ", "](", "_", "<@", "\n", "("} {
		at := time.Now()
		Text(strings.Repeat(piece, maxLength/len(piece)))
		if d := time.Since(at); d > 3*time.Second {
			t.Errorf("%q: %v", piece, d)
		}
	}
}

func FuzzText(f *testing.F) {
	f.Add("**a** ||b|| [c](https://x.example) `d`\n> - e")
	f.Fuzz(func(t *testing.T, body string) {
		if got := Text(body); utf8.ValidString(body) && !utf8.ValidString(got) {
			t.Errorf("%q: %q", body, got)
		}
	})
}
