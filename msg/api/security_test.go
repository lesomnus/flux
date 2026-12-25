package api

import (
	"strings"
	"testing"

	"github.com/google/uuid"
)

// Tests in this file attack the server. docs/security.md has what they are about.

func nested(n int) string { return strings.Repeat("[", n) + "1" + strings.Repeat("]", n) }

// One such event made every answer it was in an empty one.
func TestDeepContentIsRefused(t *testing.T) {
	e := start(t, 0)
	a := e.anon("open", "s")
	r := roomPath("open", "r")
	send := func(status int, content string) {
		t.Helper()
		e.want(status, "POST", r+"/events", a, `{"id":"`+uuid.NewString()+`","type":"a.b","content":`+content+`}`)
	}
	send(400, nested(9998))
	send(400, nested(101))
	send(200, nested(100))
	send(200, `"\"`+strings.Repeat("[", 200)+`"`)
	send(200, `[`+strings.Repeat("[],", 200)+`{}]`)
	if out := e.want(200, "GET", r+"/events?view=log", "", nil); len(out["events"].([]any)) != 3 {
		t.Error(out)
	}
}

func TestAnswersAreNotSniffed(t *testing.T) {
	e := startAdmin(t)
	for _, to := range [][2]string{{roomPath("open", "r"), ""}, {roomPath("nope", "r"), ""}, {e.of(e.a, "/export"), e.admin}} {
		if _, _, h := e.call("GET", to[0], to[1], nil); h.Get("X-Content-Type-Options") != "nosniff" {
			t.Error(to[0], h)
		}
	}
}
