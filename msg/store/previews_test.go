package store

import (
	"encoding/json"
	"testing"
	"time"
)

// What changes a message just before its previews are written, when it was looked at
// already whether they may be, still keeps them out.
func TestPutPreviewsLate(t *testing.T) {
	s := open(t)
	for name, change := range map[string]string{
		"nothing":   `reply_count = reply_count`,
		"edited":    `edited_seq = 1, edited_body = 'new'`,
		"taken off": `extra = '{"no_previews": true}'`,
		"redacted":  `redacted = true`,
		"hidden":    `held = true`,
	} {
		t.Run(name, func(t *testing.T) {
			x := tester{t, s, key(t)}
			m := x.must(who("a"), msg("old"))
			j := PreviewJob{Key: x.k, Event: m.ID}
			subject, err := s.PreviewSubject(t.Context(), j)
			if err != nil || subject == nil {
				t.Fatal(subject, err)
			}

			tx, err := s.pool.Begin(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback(t.Context())
			var room, pid int64
			if err := tx.QueryRow(t.Context(), `SELECT id, pg_backend_pid() FROM rooms WHERE id = `+roomID+` FOR UPDATE`,
				x.k.Tenant, x.k.Board, x.k.Room).Scan(&room, &pid); err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { done <- s.PutPreviews(t.Context(), j, subject, json.RawMessage(`[{"title":"old"}]`)) }()
			for waits := false; !waits; time.Sleep(5 * time.Millisecond) {
				select {
				case err := <-done:
					t.Fatal("it did not wait for the room: ", err)
				default:
				}
				if err := s.pool.QueryRow(t.Context(), `SELECT EXISTS (
					SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))`, pid).Scan(&waits); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := tx.Exec(t.Context(), `UPDATE events SET `+change+` WHERE room_id = $1 AND id = $2`, room, m.ID); err != nil {
				t.Fatal(err)
			}
			if err := tx.Commit(t.Context()); err != nil {
				t.Fatal(err)
			}
			if err := <-done; err != nil {
				t.Fatal(err)
			}

			want := 1
			if name == "nothing" {
				want = 2
			}
			es := x.log()
			if len(es) != want || (es[0].Previews != nil) != (want == 2) {
				t.Errorf("%d events, and previews %s", len(es), es[0].Previews)
			}
			if r, err := s.Room(t.Context(), x.k); err != nil || r.HeadSeq != int64(want) {
				t.Errorf("%+v %v", r, err)
			}
		})
	}
}
