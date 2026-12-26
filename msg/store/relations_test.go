package store

import (
	"fmt"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func (t tester) relations(q RelationsQuery) ([]*Event, string) {
	t.Helper()
	if q.Limit == 0 {
		q.Limit = 100
	}
	es, next, err := t.s.Relations(t.Context(), t.k, q)
	if err != nil {
		t.Fatal(err)
	}
	return es, next
}

func TestRelations(t *testing.T) {
	e := tester{t, open(t), key(t)}
	a, b := who("a"), who("b")
	m, other := e.must(a, msg("one")), e.must(a, msg("two"))
	e.must(b, react(other.ID, "👍"))

	e.must(a, react(m.ID, "👍"))
	e.must(b, react(m.ID, "👍"))
	gone := e.must(b, react(m.ID, "🎉"))
	edit := rel(TypeEdit, m.ID)
	edit.Body = ptr("one, edited")
	e.must(a, edit)
	e.must(a, rel("shop.receipt", m.ID))
	e.must(a, rel("m.unknown", m.ID))
	e.must(a, rel(TypePin, m.ID))
	e.must(who("mod", "moderator"), rel(TypeUnpin, m.ID))
	reply := msg("a reply")
	reply.Thread, reply.ReplyTo = &m.ID, &m.ID
	e.must(b, reply)
	e.must(b, rel(TypeRedaction, gone.ID))

	kinds := func(es []*Event) string {
		var out []string
		for _, ev := range es {
			out = append(out, fmt.Sprintf("%s/%s", ev.Type, ev.Sender.Name))
		}
		return strings.Join(out, " ")
	}
	const all = "shop.receipt/a m.edit/a m.reaction/b m.reaction/a"
	got, next := e.relations(RelationsQuery{Target: m.ID})
	if kinds(got) != all || next != "" {
		t.Error(kinds(got), next)
	}
	for _, c := range []struct {
		q    RelationsQuery
		want string
	}{
		{RelationsQuery{Type: TypeReaction}, "m.reaction/b m.reaction/a"},
		{RelationsQuery{Key: "👍"}, "m.reaction/b m.reaction/a"},
		{RelationsQuery{Type: TypeReaction, Key: "🎉"}, ""},
		{RelationsQuery{Type: TypeEdit}, "m.edit/a"},
		{RelationsQuery{Type: "shop.receipt"}, "shop.receipt/a"},
		{RelationsQuery{Type: TypeReaction, Floor: 1}, "m.reaction/b m.reaction/a"},
	} {
		c.q.Target = m.ID
		if got, _ := e.relations(c.q); kinds(got) != c.want {
			t.Errorf("%+v: %s", c.q, kinds(got))
		}
	}

	// Page by page it is the same.
	var paged []*Event
	for q, n := (RelationsQuery{Target: m.ID, Limit: 1}), 0; n == 0 || q.Cursor != ""; n++ {
		got, next := e.relations(q)
		if len(got) != 1 || n > 4 {
			t.Fatal(kinds(got), next)
		}
		paged, q.Cursor = append(paged, got...), next
	}
	if kinds(paged) != all {
		t.Error(kinds(paged))
	}

	refused := func(k RoomKey, q RelationsQuery, code string) {
		t.Helper()
		q.Limit = 10
		_, _, err := e.s.Relations(t.Context(), k, q)
		if r, ok := err.(*Refusal); !ok || r.Code != code {
			t.Errorf("want %s, got %v", code, err)
		}
	}
	// The same names under another tenant are another room.
	theirs := tester{t, e.s, key(t)}
	theirs.must(a, msg("elsewhere"))
	refused(theirs.k, RelationsQuery{Target: m.ID}, "not_found")
	refused(e.k, RelationsQuery{Target: gone.ID}, "not_found")
	refused(e.k, RelationsQuery{Target: m.ID, Floor: m.Seq + 1}, "not_found")
	refused(e.k, RelationsQuery{Target: m.ID, Cursor: encodeCursor("votes", 3)}, "invalid")
	e.must(a, rel(TypeRedaction, m.ID))
	refused(e.k, RelationsQuery{Target: m.ID}, "not_found")
}

// The condition of the statement has to be that of the index, and with a key a page is read in order.
func TestRelationsAreIndexed(t *testing.T) {
	e := tester{t, open(t), key(t)}
	m := e.must(who("a"), msg("one"))
	tx, err := e.s.pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(t.Context()) }()
	// A table of this test alone, for what PostgreSQL does depends on all that is in one. The
	// copies of the indexes are named by their columns.
	for _, sql := range []string{
		`CREATE TEMP TABLE events (LIKE public.events INCLUDING DEFAULTS INCLUDING INDEXES) ON COMMIT DROP`,
		`INSERT INTO events (room_id, seq, id, type, ts, sender_id, sender_kind, sender_name, target, key, size)
			SELECT r.room_id, i, gen_random_uuid(), 'm.reaction', now(), 'p_' || i, 'anon', '',
				CASE WHEN i % 20 = 0 THEN '` + m.ID + `' ELSE md5((i % 20)::text)::uuid END, 'k' || i % 3, 0
			FROM (SELECT room_id FROM public.events WHERE id = '` + m.ID + `') r, generate_series(1, 20000) i`,
		`ANALYZE events`,
	} {
		if _, err := tx.Exec(t.Context(), sql); err != nil {
			t.Fatal(err)
		}
	}
	for _, q := range []RelationsQuery{{}, {Key: "k1"}, {Type: TypeReaction, Key: "k1"}, {Key: "k1", Floor: 9}} {
		q.Target, q.Limit = m.ID, 50
		sql, args := q.sql(e.k, 0)
		rows, _ := tx.Query(t.Context(), `EXPLAIN `+sql, args...)
		plan, err := pgx.CollectRows(rows, pgx.RowTo[string])
		got := strings.Join(plan, "\n")
		if err != nil || !strings.Contains(got, "_target_key_seq_") || q.Key != "" && strings.Contains(got, "Sort") {
			t.Errorf("%+v: %v\n%s", q, err, got)
		}
	}
}
