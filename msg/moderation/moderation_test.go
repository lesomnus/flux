package moderation

import (
	"encoding/json"
	"strings"
	"testing"

	"golang.org/x/text/unicode/norm"
)

func TestBlocklist(t *testing.T) {
	b := Compile([]Entry{
		{"바보", Mask}, {"dar*n", Mask}, {"광고", Hold}, {"카지노", Reject}, {"무료*머니", Reject}, {"ㅅㅂ", Mask}, {"Straße", Hold},
	})
	for _, c := range []struct {
		in   string
		want Action
		out  string // empty is as it was
	}{
		{"안녕하세요", "", ""},
		{"이 바보야", "", "이 **야"},
		{norm.NFD.String("이 바보야"), "", norm.NFD.String("이 ") + strings.Repeat("*", 4) + norm.NFD.String("야")},
		{"바\u200b보", "", "***"},
		{"바 보", "", ""},
		{"밥오", "", ""},
		{"DARN, darrrn!\ndar\nn", "", "****, ******!\ndar\nn"},
		{"ㅅㅂ 진짜", "", "** 진짜"},
		{"바보 광고", Hold, "** 광고"},
		{"카지노 바보", Reject, ""},
		{norm.NFD.String("카지노"), Reject, ""},
		{"무료로 드리는 머니", Reject, ""},
		{"무료\n머니", "", ""},
		{"ＤＡＲＮ", "", "****"},
		{"STRAßE", Hold, ""},
	} {
		if c.out == "" {
			c.out = c.in
		}
		if got, out := b.Check(c.in); got != c.want || out != c.out {
			t.Errorf("%q: %q %q, want %q %q", c.in, got, out, c.want, c.out)
		}
	}
	if !b.Has("바보") || b.Has("좋아요") {
		t.Error("Has")
	}
	if a, out := (*Blocklist)(nil).Check("x"); a != "" || out != "x" {
		t.Error(a, out)
	}
}

func TestCheckPattern(t *testing.T) {
	for _, p := range []string{"", " ", "*", "**", "\u200b", "a\nb", "a*b*c*d*e*f", strings.Repeat("가", 101), "\xff"} {
		if CheckPattern(p) == nil {
			t.Errorf("%q is good", p)
		}
	}
	for _, p := range []string{"가", "a*b", " x ", strings.Repeat("가", 100)} {
		if err := CheckPattern(p); err != nil {
			t.Errorf("%q: %v", p, err)
		}
	}
}

func TestNormalize(t *testing.T) {
	for _, s := range []string{"ㅅㅏㄹㅏㅇ", "사랑", norm.NFD.String("닭갈비"), "①②", "e\u0301", "ﬁn", "日本語 テスト ﾃｽﾄ", "👍🏽"} {
		if got, want := Normalize(s), strings.ToLower(norm.NFKC.String(s)); got != want {
			t.Errorf("%q: %q, want %q", s, got, want)
		}
	}
}

func TestLinks(t *testing.T) {
	for s, want := range map[string]int{
		"없음": 0, "3.14 and e.g. this": 0, "https://a.example/x?y http://b.example": 2,
		"여기example.com으로": 1, "www.무료.한국 가세요": 1, "HTTPS://A.EXAMPLE": 1, "ｅｘａｍｐｌｅ．ｃｏｍ": 1, "file.txt": 0,
		"sub.example.co.kr/path": 1,
	} {
		if got := Links(s, 10); got != want {
			t.Errorf("%q: %d, want %d", s, got, want)
		}
	}
}

func TestStrings(t *testing.T) {
	if got := Strings(json.RawMessage(`{"k":["\uad11\uace0",{"x":"y"},1,null]}`)); got != "광고\ny\n" {
		t.Errorf("%q", got)
	}
}

// The largest message against the largest list, of patterns that nearly match.
func BenchmarkCheck(b *testing.B) {
	var es []Entry
	for i := range MaxPatterns {
		es = append(es, Entry{"aa*ab" + strings.Repeat("c", i%20) + "d", Reject})
	}
	list := Compile(es)
	for name, text := range map[string]string{"16KiB": strings.Repeat("aaab", 4<<10), "100B": strings.Repeat("안녕 hello ", 7)} {
		b.Run(name, func(b *testing.B) {
			for b.Loop() {
				list.Check(text)
			}
		})
	}
}
