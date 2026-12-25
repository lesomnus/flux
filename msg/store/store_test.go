package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/session"
)

func open(t *testing.T) *Store {
	t.Helper()
	url := os.Getenv("FLUX_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("FLUX_TEST_DATABASE_URL is not set; run scripts/test.sh")
	}
	s, err := Open(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s
}

// key names a room under a tenant that no other test has.
func key(t *testing.T) RoomKey {
	return RoomKey{Tenant: t.Name() + uuid.NewString(), Board: "b", Room: "r"}
}

func who(name string, roles ...string) *session.Participant {
	return &session.Participant{ID: "p_" + name, Kind: session.KindAnon, Name: name, Subject: name, Roles: roles}
}

func ptr[T any](v T) *T { return &v }

func msg(body string) Draft {
	return Draft{ID: uuid.NewString(), Type: TypeMessage, Body: &body}
}

func rel(typ, target string) Draft {
	return Draft{ID: uuid.NewString(), Type: typ, Target: &target}
}

func react(target, key string) Draft {
	d := rel(TypeReaction, target)
	d.Key = &key
	return d
}

type tester struct {
	*testing.T
	s *Store
	k RoomKey
}

func (t tester) must(p *session.Participant, d Draft) *Event {
	t.Helper()
	e, dup, err := t.s.Append(t.Context(), t.k, p, d)
	if err != nil || dup {
		t.Fatalf("append %s: dup=%v err=%v", d.Type, dup, err)
	}
	return e
}

func (t tester) refused(p *session.Participant, d Draft, code string) *Refusal {
	t.Helper()
	_, _, err := t.s.Append(t.Context(), t.k, p, d)
	var r *Refusal
	if !errors.As(err, &r) || r.Code != code {
		t.Fatalf("append %s: want %s, got %v", d.Type, code, err)
	}
	return r
}

func (t tester) log() []*Event {
	t.Helper()
	_, es, err := t.s.Log(t.Context(), t.k, 0, nil, 1000)
	if err != nil {
		t.Fatal(err)
	}
	for i, e := range es {
		if e.Seq != int64(i+1) {
			t.Fatalf("event %d has seq %d", i, e.Seq)
		}
	}
	return es
}

func (t tester) page(q MessagesQuery) ([]*Event, string) {
	t.Helper()
	if q.Limit == 0 {
		q.Limit = 100
	}
	page, err := t.s.Messages(t.Context(), t.k, q)
	if err != nil {
		t.Fatal(err)
	}
	return page.Events, page.Next
}

func bodies(es []*Event) string {
	var out []string
	for _, e := range es {
		if e.Body == nil {
			out = append(out, "-")
		} else {
			out = append(out, *e.Body)
		}
	}
	return strings.Join(out, " ")
}

func TestAppend(t *testing.T) {
	x := tester{t, open(t), key(t)}
	a := who("a")

	// Reading and being refused store nothing.
	x.refused(a, react(uuid.NewString(), "+"), "not_found")
	if r, err := x.s.Room(t.Context(), x.k); err != nil || r.Exists() || r.HeadSeq != 0 || r.FloorSeq != 1 {
		t.Fatal(r, err)
	}

	d := msg("hi")
	d.Content = json.RawMessage(`{"a": "\u0000", "z": [1]}`)
	e := x.must(a, d)
	again, dup, err := x.s.Append(t.Context(), x.k, a, d)
	if err != nil || !dup {
		t.Fatal(dup, err)
	}
	if one, two := encode(t, e), encode(t, again); one != two {
		t.Errorf("a resend answers something else:\n%s\n%s", one, two)
	}
	x.refused(who("b"), d, "already")

	if e := x.must(a, msg("next")); e.Seq != 2 {
		t.Errorf("a resend took a seq: %d", e.Seq)
	}

	// The same names under another tenant are another room.
	other := x.k
	other.Tenant += "2"
	if _, es, err := x.s.Log(t.Context(), other, 0, nil, 10); err != nil || len(es) != 0 {
		t.Fatal(es, err)
	}
}

func encode(t *testing.T, v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestReactions(t *testing.T) {
	x := tester{t, open(t), key(t)}
	a, b := who("a"), who("b")
	m := x.must(a, msg("m"))

	ra := x.must(a, react(m.ID, "👍"))
	if r := x.refused(a, react(m.ID, "👍"), "already"); r.EventID != ra.ID {
		t.Errorf("standing reaction %q, want %q", r.EventID, ra.ID)
	}
	x.must(b, react(m.ID, "👍"))
	x.must(b, react(m.ID, "🎉"))
	x.refused(a, react(ra.ID, "👍"), "invalid")

	es, _ := x.page(MessagesQuery{Order: OrderNew, Reader: a.ID})
	if got := string(es[0].Reactions); es[0].Score != 3 || !strings.Contains(got, `"👍": 2`) || es[0].MyReactions["👍"] != ra.ID || len(es[0].MyReactions) != 1 {
		t.Errorf("score %d, reactions %s, mine %v", es[0].Score, got, es[0].MyReactions)
	}

	x.refused(b, rel(TypeRedaction, ra.ID), "forbidden")
	back := rel(TypeRedaction, ra.ID)
	red := x.must(a, back)
	if red.RelatesTo == nil || *red.RelatesTo != m.ID || *red.Key != "👍" {
		t.Errorf("the redaction does not say of what: %s", encode(t, red))
	}
	if _, dup, err := x.s.Append(t.Context(), x.k, a, back); err != nil || !dup {
		t.Errorf("a resent redaction: %v %v", dup, err)
	}
	x.refused(a, rel(TypeRedaction, ra.ID), "already")
	es, _ = x.page(MessagesQuery{Order: OrderNew, Reader: a.ID})
	if es[0].Score != 2 || es[0].MyReactions != nil {
		t.Errorf("not taken back: %s", encode(t, es[0]))
	}
	x.must(a, react(m.ID, "👍")) // and it may be given again

	for i := 2; i < MaxReactionKeys; i++ {
		x.must(b, react(m.ID, fmt.Sprint(i)))
	}
	x.refused(b, react(m.ID, "one more"), "too_large")
	x.must(a, react(m.ID, "🎉"))
	x.log()
}

func TestEditAndRedact(t *testing.T) {
	x := tester{t, open(t), key(t)}
	a, b, mod := who("a"), who("b"), who("mod", session.RoleModerator)
	m := x.must(a, msg("first"))

	edit := rel(TypeEdit, m.ID)
	edit.Body = ptr("second")
	x.refused(b, edit, "forbidden")
	x.refused(mod, edit, "forbidden")
	e := x.must(a, edit)
	got := x.log()[0]
	if *got.Body != "second" || got.EditedSeq == nil || *got.EditedSeq != e.Seq {
		t.Errorf("not edited: %s", encode(t, got))
	}

	x.must(b, react(m.ID, "+"))
	x.refused(b, rel(TypeRedaction, m.ID), "forbidden")
	x.refused(a, rel(TypeRedaction, e.ID), "invalid")
	x.must(mod, rel(TypeRedaction, m.ID))
	for _, ev := range x.log()[:2] {
		if !ev.Redacted || ev.Body != nil || ev.Score != 0 {
			t.Errorf("still shows something: %s", encode(t, ev))
		}
	}
	edit.ID = uuid.NewString()
	x.refused(a, edit, "invalid")
	x.refused(b, react(m.ID, "-"), "invalid")

	// Nothing of the text is left in the table.
	var n int
	if err := x.s.pool.QueryRow(t.Context(), `SELECT count(*) FROM events e JOIN rooms r ON r.id = room_id
		WHERE tenant = $1 AND (e::text LIKE '%first%' OR e::text LIKE '%second%')`, x.k.Tenant).Scan(&n); err != nil || n != 0 {
		t.Errorf("%d rows still have the text, %v", n, err)
	}
}

func TestMessages(t *testing.T) {
	x := tester{t, open(t), key(t)}
	a := who("a")
	var ms []*Event
	for i := range 5 {
		ms = append(ms, x.must(a, msg(fmt.Sprint(i))))
	}
	for i := range 3 {
		d := msg("r" + fmt.Sprint(i))
		d.Thread = &ms[2].ID
		r := x.must(a, d)
		nested := msg("no")
		nested.Thread = &r.ID
		x.refused(a, nested, "invalid")
	}
	x.must(a, react(ms[1].ID, "+"))
	x.must(a, react(ms[3].ID, "+"))
	x.must(who("b"), react(ms[3].ID, "+"))
	x.must(a, Draft{ID: uuid.NewString(), Type: "app.poll", Body: ptr("not a message")})

	all := func(q MessagesQuery) string {
		q.Limit = 2
		var out []string
		for {
			es, next := x.page(q)
			out = append(out, bodies(es))
			if next == "" {
				return strings.Join(out, "|")
			}
			q.Cursor = next
		}
	}
	for want, q := range map[string]MessagesQuery{
		"4 3|2 1|0": {Order: OrderNew},
		"0 1|2 3|4": {Order: OrderOld},
		"3 1|4 2|0": {Order: OrderTop},
		"r0 r1|r2":  {Order: OrderOld, Thread: &ms[2].ID},
	} {
		if got := all(q); got != want {
			t.Errorf("%s: want %q, got %q", q.Order, want, got)
		}
	}
	if es, _ := x.page(MessagesQuery{Order: OrderOld}); es[2].ReplyCount != 3 {
		t.Errorf("reply_count %d", es[2].ReplyCount)
	}

	_, next := x.page(MessagesQuery{Order: OrderNew, Limit: 1})
	for _, c := range []string{next, "???", "eA"} {
		if _, err := x.s.Messages(t.Context(), x.k, MessagesQuery{Order: OrderOld, Cursor: c, Limit: 1}); err == nil {
			t.Errorf("cursor %q accepted", c)
		}
	}
	if _, es, err := x.s.Log(t.Context(), x.k, 0, ptr(int64(4)), 2); err != nil || bodies(es) != "2 1" {
		t.Errorf("before: %s %v", bodies(es), err)
	}
}

func TestConcurrentSenders(t *testing.T) {
	x := tester{t, open(t), key(t)}
	const senders, each = 16, 25
	shared := msg("everybody sends this one")
	first := x.must(who("0"), msg("0"))

	var wg sync.WaitGroup
	for i := range senders {
		wg.Go(func() {
			p := who(fmt.Sprint(i))
			for n := range each {
				if _, _, err := x.s.Append(t.Context(), x.k, p, msg(fmt.Sprint(n))); err != nil {
					t.Error(err)
				}
			}
			if _, _, err := x.s.Append(t.Context(), x.k, p, react(first.ID, "+")); err != nil {
				t.Error(err)
			}
			if _, _, err := x.s.Append(t.Context(), x.k, who("same"), shared); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()

	es := x.log() // checks that there are no gaps
	if want := 1 + senders*(each+1) + 1; len(es) != want {
		t.Errorf("%d events, want %d", len(es), want)
	}
	if es[0].Score != senders {
		t.Errorf("score %d, want %d", es[0].Score, senders)
	}
	for i := 1; i < len(es); i++ {
		if es[i].TS.Before(es[i-1].TS) {
			t.Error("time runs back in the log")
		}
	}
}

func TestRoomDeletedMeanwhile(t *testing.T) {
	x := tester{t, open(t), key(t)}
	x.must(who("a"), msg("1"))
	x.must(who("a"), msg("2"))
	// Another process deletes it, and this one still remembers its id.
	if _, err := x.s.pool.Exec(t.Context(), `DELETE FROM rooms WHERE tenant = $1`, x.k.Tenant); err != nil {
		t.Fatal(err)
	}
	if e := x.must(who("a"), msg("3")); e.Seq != 1 {
		t.Errorf("starts over at %d", e.Seq)
	}
}

func TestReadMarker(t *testing.T) {
	x := tester{t, open(t), key(t)}
	mark := func(seq, want int64) {
		t.Helper()
		if got, _, err := x.s.MarkRead(t.Context(), x.k, "p_a", seq); err != nil || got != want {
			t.Errorf("mark %d: want %d, got %d, %v", seq, want, got, err)
		}
	}
	mark(5, 0)
	for range 3 {
		x.must(who("a"), msg("m"))
	}
	mark(2, 2)
	mark(1, 2)
	mark(99, 3)
	if got, err := x.s.ReadSeq(t.Context(), x.k, "p_a"); err != nil || got != 3 {
		t.Error(got, err)
	}
}

func BenchmarkAppend(b *testing.B) {
	url := os.Getenv("FLUX_TEST_DATABASE_URL")
	if url == "" {
		b.Skip("FLUX_TEST_DATABASE_URL is not set")
	}
	s, err := Open(b.Context(), url)
	if err != nil {
		b.Fatal(err)
	}
	defer s.Close()
	for name, rooms := range map[string]int{"one room": 1, "many rooms": 1000} {
		b.Run(name, func(b *testing.B) {
			tenant := uuid.NewString()
			b.RunParallel(func(pb *testing.PB) {
				for i := 0; pb.Next(); i++ {
					k := RoomKey{tenant, "b", fmt.Sprint(i % rooms)}
					if _, _, err := s.Append(b.Context(), k, who("a"), msg("hello")); err != nil {
						b.Error(err)
						return
					}
				}
			})
		})
	}
}

func TestAnswers(t *testing.T) {
	s, name := open(t), "board/"+uuid.NewString()
	if got, _, err := s.Answer(t.Context(), name); got != nil || err != nil {
		t.Error(got, err)
	}
	for _, v := range []string{"1", "2"} {
		if err := s.KeepAnswer(t.Context(), name, []byte(v)); err != nil {
			t.Fatal(err)
		}
	}
	if got, at, err := s.Answer(t.Context(), name); string(got) != "2" || err != nil || time.Since(at).Abs() > time.Minute {
		t.Error(got, at, err)
	}
	if err := s.DropAnswer(t.Context(), name); err != nil {
		t.Fatal(err)
	}
	if got, _, err := s.Answer(t.Context(), name); got != nil || err != nil {
		t.Error(got, err)
	}
}
