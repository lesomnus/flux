package stats

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

type env struct {
	*testing.T
	st     *store.Store
	db     *pgx.Conn
	tenant string
}

func start(t *testing.T) *env {
	url := os.Getenv("FLUX_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("FLUX_TEST_DATABASE_URL is not set; run scripts/test.sh")
	}
	st, err := store.Open(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	c, err := pgx.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	delete(c.RuntimeParams, "pool_max_conns")
	db, err := pgx.ConnectConfig(t.Context(), c)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close(context.Background()) })
	return &env{t, st, db, uuid.NewString()}
}

func (e *env) sql(sql string, args ...any) {
	e.Helper()
	if _, err := e.db.Exec(e.Context(), sql, args...); err != nil {
		e.Fatal(err)
	}
}

func (e *env) room(board, room string) store.RoomKey {
	return store.RoomKey{Tenant: e.tenant, Board: board, Room: room}
}

func (e *env) who(kind session.Kind, name string) *session.Participant {
	return &session.Participant{ID: session.ParticipantID(e.tenant, kind, name), Kind: kind, Name: name, Subject: name}
}

func (e *env) add(k store.RoomKey, p *session.Participant, d store.Draft) string {
	e.Helper()
	if d.ID = uuid.NewString(); d.Type == "" {
		body := "hello"
		d.Type, d.Body = store.TypeMessage, &body
	}
	if _, _, err := e.st.Append(e.Context(), k, p, d); err != nil {
		e.Fatal(err)
	}
	return d.ID
}

func (e *env) all() Result {
	e.Helper()
	r, err := New(Config{Store: e.st, Batch: 7, Rooms: 50}).All(e.Context())
	if err != nil || !r.Round {
		e.Fatal(r, err)
	}
	return r
}

var today = time.Now().UTC().Truncate(24 * time.Hour)

// days are the last ten of a board, or of the tenant.
func (e *env) days(tenant, board string) []store.StatsDay {
	e.Helper()
	days, _, err := e.st.StatsDays(e.Context(), tenant, board, today.AddDate(0, 0, -9), today.AddDate(0, 0, 1))
	if err != nil {
		e.Fatal(err)
	}
	return days
}

func (e *env) sum(board string) (c store.StatsCounts) {
	e.Helper()
	for _, d := range e.days(e.tenant, board) { // the test may run over midnight
		c.Messages += d.Messages
		c.AnonymousMessages += d.AnonymousMessages
		c.Replies += d.Replies
		c.Reactions += d.Reactions
		c.Polls += d.Polls
		c.Votes += d.Votes
		c.Files += d.Files
		c.FileBytes += d.FileBytes
		c.Users += d.Users
		c.Anonymous += d.Anonymous
		c.NewUsers += d.NewUsers
		c.NewAnonymous += d.NewAnonymous
		c.Held += d.Held
		c.Approved += d.Approved
		c.Rejected += d.Rejected
		c.Reported += d.Reported
		c.Dismissed += d.Dismissed
		c.Removed += d.Removed
		c.Withdrawn += d.Withdrawn
		c.PeakSockets = max(c.PeakSockets, d.PeakSockets)
	}
	return c
}

// A vote is no message, and who takes one back or whose message ends removes nothing. The
// site writes messages and is nobody.
func TestCountsOfPolls(t *testing.T) {
	e := start(t)
	user, anon := e.who(session.KindUser, "42"), e.who(session.KindAnon, "a")
	r, question := e.room("one", "r"), "Lunch?"
	poll := e.add(r, user, store.Draft{Type: store.TypeMessage, Body: &question, Extra: &store.Extra{
		Poll: &store.Rules{Options: []string{"noodles", "rice"}, Results: "always"}}})
	vote := e.add(r, anon, store.Draft{Type: store.TypeVote, Target: &poll, Extra: &store.Extra{Vote: &store.Vote{Options: []int{0}}}})
	e.add(r, anon, store.Draft{Type: store.TypeRedaction, Target: &vote})
	e.add(r, anon, store.Draft{Type: store.TypeVote, Target: &poll, Extra: &store.Extra{Vote: &store.Vote{Options: []int{1}}}})
	e.add(r, &session.Participant{ID: "system:bot", Kind: session.KindSystem, Name: "Bot"}, store.Draft{})
	e.add(r, user, store.Draft{Type: store.TypeMessage, Body: &question, Extra: &store.Extra{ExpiresIn: 10}})
	e.sql(`UPDATE events SET expires_at = now() - interval '1 minute' WHERE expires_at IS NOT NULL AND room_id = (SELECT id FROM rooms WHERE tenant = $1)`, e.tenant)
	if _, err := e.st.Expire(t.Context(), 1000); err != nil {
		t.Fatal(err)
	}
	e.all()
	if got, want := e.sum(""), (store.StatsCounts{Messages: 3, Polls: 1, Votes: 2, Users: 1, NewUsers: 1}); got != want {
		t.Errorf("\n%+v\n%+v", got, want)
	}
}

func TestCounts(t *testing.T) {
	e := start(t)
	user, anon := e.who(session.KindUser, "42"), e.who(session.KindAnon, "a")
	r1, r2, other := e.room("one", "r1"), e.room("one", "r2"), e.room("two", "r")

	m := e.add(r1, user, store.Draft{})
	e.add(r1, anon, store.Draft{Type: store.TypeMessage, Thread: &m, Body: &m})
	key := "+"
	reaction := e.add(r1, anon, store.Draft{Type: store.TypeReaction, Target: &m, Key: &key})
	e.add(r1, anon, store.Draft{Type: store.TypeRedaction, Target: &reaction}) // neither removed nor withdrawn
	for range 20 {
		e.add(r2, anon, store.Draft{})
	}
	own := e.add(r2, anon, store.Draft{})
	e.add(r2, anon, store.Draft{Type: store.TypeRedaction, Target: &own})
	spam := e.add(r2, anon, store.Draft{})
	if _, err := e.st.RedactByStaff(t.Context(), r2, spam, "", "staff/x"); err != nil {
		t.Fatal(err)
	}
	e.add(other, user, store.Draft{Type: store.TypeMessage, Body: &m, Files: nil})
	e.add(other, anon, store.Draft{})

	e.all()
	want := store.StatsCounts{Messages: 24, AnonymousMessages: 23, Replies: 1, Reactions: 1, Users: 1, Anonymous: 1,
		NewUsers: 1, NewAnonymous: 1, Removed: 1, Withdrawn: 1}
	if got := e.sum("one"); got != want {
		t.Errorf("board:\n%+v\n%+v", got, want)
	}
	want.Messages, want.AnonymousMessages = 26, 24
	if got := e.sum(""); got != want {
		t.Errorf("tenant:\n%+v\n%+v", got, want)
	}
	// Nothing is counted twice, and what is new is added.
	e.add(r1, user, store.Draft{})
	e.all()
	e.all()
	want.Messages++
	if got := e.sum(""); got != want {
		t.Errorf("again:\n%+v\n%+v", got, want)
	}

	from, to := today.AddDate(0, 0, -1), today.AddDate(0, 0, 1)
	rooms, err := e.st.StatsRooms(t.Context(), e.tenant, "", from, to, 2)
	if err != nil || len(rooms) != 2 || rooms[0] != (store.StatsRoom{Board: "one", Room: "r2", Messages: 22}) ||
		rooms[1] != (store.StatsRoom{Board: "one", Room: "r1", Messages: 3, Reactions: 1}) {
		t.Errorf("%+v %v", rooms, err)
	}
	if rooms, _ := e.st.StatsRooms(t.Context(), e.tenant, "two", from, to, 10); len(rooms) != 1 || rooms[0].Room != "r" {
		t.Errorf("%+v", rooms)
	}
	writers, err := e.st.StatsWriters(t.Context(), e.tenant, "", from, to, 10)
	if err != nil || len(writers) != 1 || *writers[0].User != "42" || writers[0].Messages != 3 {
		t.Errorf("%+v %v", writers, err)
	}
	_, hours, err := e.st.StatsDays(t.Context(), e.tenant, "", from, to)
	n := int64(0)
	for _, day := range hours {
		for _, v := range day {
			n += v
		}
	}
	if err != nil || n != 27 {
		t.Errorf("%d messages in hours, %v", n, err)
	}

	// Who is erased is not among the writers; what they wrote is not taken for removed.
	for done := false; !done; {
		if _, done, err = e.st.Erase(t.Context(), e.tenant, user.ID, time.Time{}); err != nil {
			t.Fatal(err)
		}
	}
	e.all()
	if writers, _ := e.st.StatsWriters(t.Context(), e.tenant, "", from, to, 10); len(writers) != 0 {
		t.Errorf("%+v", writers)
	}
	want.Withdrawn += 3
	if got := e.sum(""); got != want {
		t.Errorf("erased:\n%+v\n%+v", got, want)
	}
	// A room that is gone is not listed, and what was written there still counts.
	if err := e.st.DeleteRoom(t.Context(), r2, "staff/x"); err != nil {
		t.Fatal(err)
	}
	if rooms, _ := e.st.StatsRooms(t.Context(), e.tenant, "one", from, to, 10); len(rooms) != 1 {
		t.Errorf("%+v", rooms)
	}
	e.all()
	if got := e.sum(""); got != want {
		t.Errorf("a room less:\n%+v\n%+v", got, want)
	}

	if _, err := e.st.PurgeTenant(t.Context(), e.tenant, time.Time{}); err != nil {
		t.Fatal(err)
	}
	e.all()
	if got := e.days(e.tenant, ""); len(got) != 0 {
		t.Errorf("after a purge: %+v", got)
	}
}

func TestTenantsApart(t *testing.T) {
	a := start(t)
	b := &env{t, a.st, a.db, uuid.NewString()}
	// The same names everywhere.
	for i, e := range []*env{a, b, b} {
		e.add(e.room("board", "room"), e.who(session.KindUser, "1"), store.Draft{})
		if i == 0 {
			e.add(e.room("board", "room"), e.who(session.KindAnon, "x"), store.Draft{})
		}
	}
	a.all()
	from, to := today.AddDate(0, 0, -1), today.AddDate(0, 0, 1)
	for _, c := range []struct {
		e           *env
		board       string
		messages, n int64
	}{{a, "", 2, 1}, {a, "board", 2, 1}, {b, "", 2, 2}, {b, "board", 2, 2}} {
		if got := c.e.sum(c.board); got.Messages != c.messages || got.Users != 1 {
			t.Errorf("%+v", got)
		}
		rooms, err := a.st.StatsRooms(t.Context(), c.e.tenant, c.board, from, to, 10)
		if err != nil || len(rooms) != 1 || rooms[0].Messages != c.messages {
			t.Errorf("%+v %v", rooms, err)
		}
		writers, err := a.st.StatsWriters(t.Context(), c.e.tenant, c.board, from, to, 10)
		if err != nil || len(writers) != 1 || writers[0].Messages != c.n || writers[0].Participant != c.e.who(session.KindUser, "1").ID {
			t.Errorf("%+v %v", writers, err)
		}
	}
	if got := a.days(uuid.NewString(), ""); len(got) != 0 {
		t.Errorf("of nobody: %+v", got)
	}
	tenants, err := a.st.StatsTenants(t.Context(), from, to, 200)
	found := map[string]int64{}
	for _, v := range tenants {
		found[v.Tenant] = v.Messages
	}
	if err != nil || found[a.tenant] != 2 || found[b.tenant] != 2 {
		t.Errorf("%v %v", found, err)
	}
}

func TestMatters(t *testing.T) {
	e := start(t)
	k, a, b := e.room("b", "r"), e.who(session.KindAnon, "a"), e.who(session.KindUser, "b")
	hold := func() store.HeldItem {
		h, _, err := e.st.Hold(t.Context(), k, a, store.Draft{ID: uuid.NewString(), Type: store.TypeMessage, Body: &e.tenant}, "policy")
		if err != nil {
			t.Fatal(err)
		}
		return h
	}
	approved, rejected := hold(), hold()
	hold()
	// What a shadow banned participant sends waits for nobody, and counts nowhere.
	if _, _, err := e.st.Shadow(t.Context(), k, b, store.Draft{ID: uuid.NewString(), Type: store.TypeMessage, Body: &e.tenant}); err != nil {
		t.Fatal(err)
	}
	m := e.add(k, a, store.Draft{})
	if _, err := e.st.Report(t.Context(), k, b, m, ""); err != nil {
		t.Fatal(err)
	}
	// Too young to be sure that none with a lower id is to come.
	e.all()
	if got := e.sum(""); got.Held != 0 || got.Reported != 0 {
		t.Errorf("%+v", got)
	}
	settle := func() {
		for table, at := range map[string]string{"held": "created_at", "reports": "created_at", "staff_log": "at"} {
			e.sql(`UPDATE `+table+` SET `+at+` = `+at+` - interval '1 minute' WHERE tenant = $1`, e.tenant)
		}
		// Others test at the same time, and theirs may keep the mark back.
		for range 40 {
			e.all()
			var n int
			if err := e.db.QueryRow(t.Context(), `SELECT (SELECT count(*) FROM held WHERE tenant = $1 AND id > (SELECT id FROM stats_marks WHERE name = 'held'))
				+ (SELECT count(*) FROM reports WHERE tenant = $1 AND id > (SELECT id FROM stats_marks WHERE name = 'reports'))
				+ (SELECT count(*) FROM staff_log WHERE tenant = $1 AND id > (SELECT id FROM stats_marks WHERE name = 'staff_log'))`, e.tenant).Scan(&n); err != nil {
				t.Fatal(err)
			}
			if n == 0 {
				return
			}
			time.Sleep(time.Second)
		}
		t.Fatal("never counted")
	}
	settle()
	if _, err := e.st.Approve(t.Context(), e.tenant, approved, "staff/x"); err != nil {
		t.Fatal(err)
	}
	if err := e.st.Reject(t.Context(), e.tenant, rejected, "", "staff/x"); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.Dismiss(t.Context(), k, m, "", "staff/x"); err != nil {
		t.Fatal(err)
	}
	settle()
	want := store.StatsCounts{Messages: 2, AnonymousMessages: 2, Anonymous: 1, NewAnonymous: 1,
		Held: 3, Approved: 1, Rejected: 1, Reported: 1, Dismissed: 1}
	for _, board := range []string{"b", ""} {
		if got := e.sum(board); got != want {
			t.Errorf("%q\n%+v\n%+v", board, got, want)
		}
	}
}

func TestSocketsAddUpAcrossServers(t *testing.T) {
	e := start(t)
	one, two := store.BoardKey{Tenant: e.tenant, Board: "1"}, store.BoardKey{Tenant: e.tenant, Board: "2"}
	noon := today.Add(-12 * time.Hour)
	for _, s := range []struct {
		at  time.Time
		has map[store.BoardKey]int
	}{
		{noon, map[store.BoardKey]int{one: 5, two: 1}},
		{noon, map[store.BoardKey]int{one: 4}},
		{noon.Add(time.Minute), map[store.BoardKey]int{one: 1, two: 6}},
	} {
		if err := e.st.SampleSockets(t.Context(), s.at, s.has); err != nil {
			t.Fatal(err)
		}
	}
	e.all()
	for board, want := range map[string]int64{"1": 9, "2": 6, "": 10} {
		if got := e.sum(board).PeakSockets; got != want {
			t.Errorf("%q: %d, not %d", board, got, want)
		}
	}
}

// Retention may be faster, and is told apart from holes that were counted.
func TestSweptBefore(t *testing.T) {
	e := start(t)
	k, a := e.room("b", "r"), e.who(session.KindAnon, "a")
	for range 10 {
		e.add(k, a, store.Draft{})
	}
	if _, err := e.st.SweepRoom(t.Context(), k, directory.Retention{MaxEvents: 4}, 100); err != nil {
		t.Fatal(err)
	}
	if r := e.all(); r.Missed < 6 {
		t.Errorf("%+v", r)
	}
	if got := e.sum("b"); got.Messages != 4 {
		t.Errorf("%+v", got)
	}
	if _, err := e.st.SweepRoom(t.Context(), k, directory.Retention{MaxEvents: 1}, 100); err != nil {
		t.Fatal(err)
	}
	e.add(k, a, store.Draft{})
	e.all()
	if got := e.sum("b"); got.Messages != 5 {
		t.Errorf("%+v", got)
	}
}

func TestTrim(t *testing.T) {
	e := start(t)
	k := e.room("b", "r")
	old := today.AddDate(0, 0, -5)
	for i := range store.StatsTop + 10 {
		e.add(e.room("b", fmt.Sprint("room", i)), e.who(session.KindUser, fmt.Sprint(i)), store.Draft{})
	}
	e.add(k, e.who(session.KindUser, "busy"), store.Draft{})
	e.add(k, e.who(session.KindUser, "busy"), store.Draft{})
	e.add(k, e.who(session.KindAnon, "anon"), store.Draft{})
	e.sql(`UPDATE events SET ts = $2 WHERE room_id IN (SELECT id FROM rooms WHERE tenant = $1)`, e.tenant, old.Add(time.Hour))
	e.all()
	count := func(table string) (n int) {
		if err := e.db.QueryRow(t.Context(), `SELECT count(*) FROM `+table+` WHERE tenant = $1 AND board = 'b'`, e.tenant).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if n, m := count("stats_writers"), count("stats_rooms"); n != store.StatsTop+12 || m != store.StatsTop+11 {
		t.Errorf("%d writers and %d rooms before", n, m)
	}
	e.sql(`UPDATE stats_days SET updated_at = now() - interval '25 hours' WHERE tenant = $1`, e.tenant)
	e.all()
	if n, m := count("stats_writers"), count("stats_rooms"); n != store.StatsTop || m != store.StatsTop {
		t.Errorf("%d writers and %d rooms after", n, m)
	}
	writers, err := e.st.StatsWriters(t.Context(), e.tenant, "b", old, old, 1)
	if err != nil || len(writers) != 1 || writers[0].Name != "busy" {
		t.Errorf("%+v %v", writers, err)
	}
	if got := e.sum("b"); got.Users != store.StatsTop+11 || got.Anonymous != 1 {
		t.Errorf("%+v", got)
	}
	// Too old to be kept.
	e.sql(`UPDATE stats_days SET day = day - 400 WHERE tenant = $1`, e.tenant)
	e.all()
	if n := count("stats_days"); n != 0 {
		t.Errorf("%d days are left", n)
	}
}

func TestOneAtATimeAndInTurns(t *testing.T) {
	e := start(t)
	unlock, err := e.st.LockStats(t.Context(), true)
	if err != nil {
		t.Fatal(err)
	}
	if r, err := New(Config{Store: e.st}).Tick(t.Context()); err != nil || !r.Busy {
		t.Error(r, err)
	}
	unlock()
	for i := range 5 {
		e.add(e.room("b", fmt.Sprint(i)), e.who(session.KindAnon, "a"), store.Draft{})
	}
	// Short turns get everywhere as well, each from where the last one ended. The rooms of
	// other packages' tests are not to be gone around that way.
	c := New(Config{Store: e.st, Interval: 30 * time.Millisecond, Rooms: 3, Batch: 2})
	if err := e.db.QueryRow(t.Context(), `SELECT min(id) - 1 FROM rooms WHERE tenant = $1`, e.tenant).Scan(&c.cursor); err != nil {
		t.Fatal(err)
	}
	turns := 0
	for ; turns < 1000 && e.sum("b").Messages < 5; turns++ {
		if _, err := c.Tick(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if n := e.sum("b").Messages; n != 5 || turns < 2 {
		t.Errorf("%d messages in %d turns", n, turns)
	}
	e.all()
	if at, err := e.st.StatsAsOf(t.Context()); err != nil || at == nil {
		t.Error(at, err)
	}
}

func TestBatches(t *testing.T) {
	got := ""
	for _, b := range batches([]store.StatsRange{{Room: 1, To: 3}, {Room: 2, To: 25}, {Room: 3, To: 4}, {Room: 4, To: 9}}, 10) {
		for _, r := range b {
			got += fmt.Sprintf("%d:%d-%d ", r.Room, r.From, r.To)
		}
		got += "| "
	}
	if want := "1:0-3 | 2:0-10 | 2:10-20 | 2:20-25 3:0-4 | 4:0-9 | "; got != want {
		t.Error(got)
	}
}

// Conversations are in the totals and in no list, neither as rooms nor by who writes in
// them. A room for members is like any.
func TestConversations(t *testing.T) {
	e := start(t)
	ann, ben, cat := e.who(session.KindUser, "ann"), e.who(session.KindUser, "ben"), e.who(session.KindUser, "cat")
	dm, club := e.room("b", "~dm-1"), e.room("b", "club")
	if _, _, err := e.st.OpenDirect(t.Context(), dm, ann, []string{ann.ID, ben.ID}, false, ""); err != nil {
		t.Fatal(err)
	}
	private := directory.RoomMembers
	if _, err := e.st.SetRoom(t.Context(), club, store.RoomPatch{Access: &private}, "staff"); err != nil {
		t.Fatal(err)
	}
	id := e.add(dm, ann, store.Draft{})
	like := "+1"
	e.add(dm, ben, store.Draft{Type: store.TypeReaction, Target: &id, Key: &like})
	e.add(dm, ben, store.Draft{})
	e.add(club, ann, store.Draft{})
	e.add(club, cat, store.Draft{})
	e.add(club, cat, store.Draft{})
	e.all()
	from, to := today.AddDate(0, 0, -1), today.AddDate(0, 0, 1)
	check := func(when string) {
		t.Helper()
		for _, board := range []string{"b", ""} {
			if c := e.sum(board); c.Messages != 5 || c.Reactions != 1 || c.Users != 3 {
				t.Errorf("%s, board %q: %+v", when, board, c)
			}
			rooms, err := e.st.StatsRooms(t.Context(), e.tenant, board, from, to, 10)
			if err != nil || len(rooms) != 1 || rooms[0].Room != "club" || rooms[0].Messages != 3 {
				t.Errorf("%s, board %q: %+v %v", when, board, rooms, err)
			}
			writers, err := e.st.StatsWriters(t.Context(), e.tenant, board, from, to, 10)
			if err != nil || len(writers) != 2 || writers[0].Participant != cat.ID || writers[1].Participant != ann.ID || writers[1].Messages != 1 {
				t.Errorf("%s, board %q: %+v %v", when, board, writers, err)
			}
		}
	}
	check("counted")
	// Who wrote in one first and elsewhere later on the day is the same person.
	e.add(club, ben, store.Draft{})
	e.all()
	if c := e.sum("b"); c.Users != 3 || c.Messages != 6 {
		t.Errorf("%+v", c)
	}
	if n := len(must(e.st.StatsWriters(t.Context(), e.tenant, "b", from, to, 10))); n != 3 {
		t.Errorf("%d writers", n)
	}
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

// A million events in 20,000 rooms, to see what a backfill and a turn with nothing to do cost.
func TestLarge(t *testing.T) {
	if os.Getenv("FLUX_TEST_LARGE") == "" {
		t.Skip("FLUX_TEST_LARGE is not set")
	}
	e := start(t)
	e.sql(`INSERT INTO rooms (tenant, board, key, head_seq) SELECT $1, 'b' || n % 20, 'r' || n, 50 FROM generate_series(1, 20000) n`, e.tenant)
	e.sql(`INSERT INTO events (room_id, seq, id, type, ts, sender_id, sender_kind, sender_name, body, size)
		SELECT r.id, s, gen_random_uuid(), 'm.message', now() - make_interval(mins => ((r.id * 50 + s) % 129600)::integer),
			'p_' || (r.id * 7 + s) % 30000, CASE WHEN (r.id * 7 + s) % 3 = 0 THEN 'user' ELSE 'anon' END, 'x', 'hello', 5
		FROM rooms r, generate_series(1, 50) s WHERE r.tenant = $1`, e.tenant)
	e.sql(`INSERT INTO rooms (tenant, board, key) SELECT $1, 'empty', 'e' || n FROM generate_series(1, 980000) n`, e.tenant)
	e.sql(`INSERT INTO participants (tenant, id, kind, subject, name) SELECT $1, 'p_' || n, 'user', n, 'x' FROM generate_series(0, 29999) n`, e.tenant)
	e.sql(`ANALYZE`)
	c := New(Config{Store: e.st})
	for _, what := range []string{"backfill", "nothing new"} {
		start := time.Now()
		r, err := c.All(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("%s: %d events in %v", what, r.Events, time.Since(start))
	}
	start := time.Now()
	days, _, err := e.st.StatsDays(t.Context(), e.tenant, "", today.AddDate(0, 0, -89), today)
	t.Logf("90 days: %v, %v", time.Since(start), err)
	n := int64(0)
	for _, d := range days {
		n += d.Messages
	}
	start = time.Now()
	_, err = e.st.StatsRooms(t.Context(), e.tenant, "", today.AddDate(0, 0, -89), today, 20)
	t.Logf("top rooms, untrimmed: %v, %v", time.Since(start), err)
	start = time.Now()
	_, err = e.st.StatsWriters(t.Context(), e.tenant, "", today.AddDate(0, 0, -89), today, 20)
	t.Logf("top writers, untrimmed: %v, %v", time.Since(start), err)
	if n < 980_000 {
		t.Errorf("only %d messages", n)
	}
}
