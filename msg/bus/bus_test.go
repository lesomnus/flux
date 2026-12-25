package bus

import (
	"strings"
	"testing"
)

func TestLocal(t *testing.T) {
	b := NewLocal()
	x, y := Subject("t", "b", "x"), Subject("t", "b", "y")
	var got []string
	sub, _ := b.Subscribe(x, func(p []byte) { got = append(got, string(p)) })
	b.Publish(t.Context(), x, []byte("1"))
	b.Publish(t.Context(), y, []byte("2"))
	sub.Unsubscribe()
	b.Publish(t.Context(), x, []byte("3"))
	if strings.Join(got, ",") != "1" {
		t.Errorf("got %v", got)
	}
	if len(b.subs) != 0 {
		t.Error("subject left behind")
	}
}

func TestSubject(t *testing.T) {
	s := Subject("a.b", "board", "a b.*>\n한글")
	if strings.ContainsAny(s, " *>\n") || strings.Count(s, ".") != 3 {
		t.Errorf("not a plain subject: %q", s)
	}
	if Subject("a", "b", "c") == Subject("a", "b", "C") {
		t.Error("collision")
	}
}
