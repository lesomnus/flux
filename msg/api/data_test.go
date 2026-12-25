package api

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/lesomnus/flux/msg/files"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

// lines reads an export and checks that it is whole.
func (e *env) lines(path, token string) []obj {
	e.Helper()
	req, _ := http.NewRequest("POST", e.url+path, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		e.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 || res.Header.Get("Content-Type") != "application/x-ndjson" {
		e.Fatal(res.Status, res.Header)
	}
	return parseLines(e.T, res.Body)
}

func parseLines(t *testing.T, r io.Reader) []obj {
	t.Helper()
	var out []obj
	for dec := json.NewDecoder(r); ; {
		var o obj
		if err := dec.Decode(&o); err == io.EOF {
			break
		} else if err != nil {
			t.Fatal(err)
		}
		out = append(out, o)
	}
	if n := len(out); n < 2 || out[0]["kind"] != "export" || out[n-1]["kind"] != "end" || out[n-1]["lines"] != float64(n-1) {
		t.Fatalf("not whole: %v", out)
	}
	return out
}

// of picks the lines of a kind.
func ofKind(lines []obj, kind string) []obj {
	var out []obj
	for _, l := range lines {
		if l["kind"] == kind {
			out = append(out, l)
		}
	}
	return out
}

func (e *env) scalar(sql string, args ...any) (n int64) {
	e.Helper()
	conn, err := pgxpool.New(e.Context(), os.Getenv("FLUX_TEST_DATABASE_URL"))
	if err != nil {
		e.Fatal(err)
	}
	defer conn.Close()
	if err := conn.QueryRow(e.Context(), sql, args...).Scan(&n); err != nil {
		e.Fatal(err)
	}
	return n
}

// lived is a user u1 of tenant a who did everything that leaves a trace.
type lived struct {
	who, token     string
	message, reply string // of u1, and of somebody else to it
	theirs         string // a message of somebody else that mentions u1, and that u1 reacted to
}

func (e *adminEnv) live() lived {
	e.Helper()
	l := lived{who: session.ParticipantID(e.a, session.KindUser, "u1"), token: e.user("chat", "u1")}
	r := roomPath("chat", "r")
	say := func(token string, ev obj) string {
		e.Helper()
		e.want(200, "POST", r+"/events", token, ev)
		return ev["id"].(string)
	}
	other := e.anon("chat", "other")
	l.message = say(l.token, message("first words"))
	say(l.token, related("m.edit", l.message, "body", "second words"))
	reply := message("I quote: first words")
	reply["thread"] = l.message
	l.reply = say(other, reply)
	m := message("hey")
	m["mentions"] = []string{l.who}
	l.theirs = say(other, m)
	say(other, related("m.reaction", l.message, "key", "+"))
	say(l.token, related("m.reaction", l.theirs, "key", "+"))
	like := say(l.token, related("m.reaction", l.theirs, "key", "-"))
	say(l.token, related("m.redaction", like))
	say(l.token, obj{"id": uuid.NewString(), "type": "x.poll", "content": obj{"q": "mine"}})
	e.want(200, "PUT", r+"/read", l.token, obj{"seq": 3})
	e.want(200, "POST", r+"/events/"+l.theirs+"/report", l.token, obj{"reason": "loud"})
	e.want(200, "POST", roomPath("careful", "c")+"/events", e.user("careful", "u1"), message("waits"))
	e.want(200, "POST", e.of(e.a, "/bans"), e.mod, obj{"user": "u1", "kind": "mute", "board": "news", "reason": "spam"})
	e.want(200, "POST", e.of(e.a, "/grants"), e.admin, obj{"user": "u1", "role": "writer", "board": "open"})
	// The same user id at another tenant is somebody else.
	st := e.api.Store
	k := store.RoomKey{Tenant: e.b, Board: "theirs", Room: "r"}
	p := &session.Participant{ID: session.ParticipantID(e.b, session.KindUser, "u1"), Kind: session.KindUser, Name: "u1", Subject: "u1"}
	body := "of tenant b"
	if _, _, err := st.Append(e.Context(), k, p, store.Draft{ID: uuid.NewString(), Type: store.TypeMessage, Body: &body}); err != nil {
		e.Fatal(err)
	}
	return l
}

func TestExportParticipant(t *testing.T) {
	e := startAdmin(t)
	l := e.live()
	path := e.of(e.a, "/participants/user:u1/export")
	lines := e.lines(path, e.admin)
	if lines[0]["tenant"] != e.a || lines[0]["participant_id"] != l.who {
		t.Error(lines[0])
	}
	count := map[string]int{}
	for _, x := range lines {
		count[x["kind"].(string)]++
	}
	if got := fmt.Sprint(count); got != "map[ban:1 end:1 event:6 export:1 grant:1 held:1 mention:1 participant:1 read:2 report:1]" &&
		got != "map[ban:1 end:1 event:6 export:1 grant:1 held:1 mention:1 participant:1 read:1 report:1]" {
		t.Error(got)
	}
	events := ofKind(lines, "event")
	first := events[0]
	if first["event"].(obj)["body"] != "second words" || first["original"].(obj)["body"] != "first words" || first["room"] != "r" {
		t.Error(first)
	}
	for _, x := range events {
		if x["event"].(obj)["sender"].(obj)["id"] != l.who {
			t.Error("somebody else's", x)
		}
	}
	if h := ofKind(lines, "held")[0]; h["event"].(obj)["body"] != "waits" || h["board"] != "careful" {
		t.Error(h)
	}
	if m := ofKind(lines, "mention")[0]; m["event_id"] != l.theirs || strings.Contains(fmt.Sprint(m), "hey") {
		t.Error(m)
	}
	if r := ofKind(lines, "report")[0]; r["reason"] != "loud" || r["event_id"] != l.theirs || r["resolved_at"] != nil {
		t.Error(r)
	}
	if b := ofKind(lines, "ban")[0]["ban"].(obj); b["reason"] != "spam" || b["kind"] != "mute" {
		t.Error(b)
	}

	// By the id it is the same, and of nobody it is empty.
	if again := e.lines(e.of(e.a, "/participants/"+l.who+"/export"), e.admin); len(again) != len(lines) {
		t.Error(again)
	}
	if none := e.lines(e.of(e.a, "/participants/user:"+url.PathEscape("no/body")+"/export"), e.admin); len(none) != 2 {
		t.Error(none)
	}
	e.want(200, "GET", e.of(e.a, "/participants/user:u1"), e.mod, nil)

	e.want(403, "POST", path, e.mod, nil)
	e.want(404, "POST", path, e.stranger, nil)
	e.want(400, "POST", e.of(e.a, "/participants/x/export"), e.admin, nil)
	e.want(400, "POST", e.of(e.a, "/participants/user:/export"), e.admin, nil)
	// One's own tenant, somebody else's participant.
	if out := e.lines(e.of(e.b, "/participants/"+l.who+"/export"), e.stranger); len(out) != 2 {
		t.Error(out)
	}
	if out := e.want(200, "GET", e.of(e.a, "/log?limit=1"), e.admin, nil)["log"].([]any)[0].(obj); out["action"] != "export" || out["participant"] == nil {
		t.Error(out)
	}
}

func TestErase(t *testing.T) {
	one := startAdmin(t)
	two := startAdminWith(t, one.run, one.bus)
	e := one
	l := e.live()
	two.post("chat", "r", l.token, "remembered by the other server")
	reader := e.anon("chat", "other")
	s := two.join(reader, "chat", "r")
	path := e.of(e.a, "/participants/"+l.who+"/erase")
	e.post("found", "r", e.user("found", "u1"), "찾을 의자")
	e.post("found", "r", e.anon("found", "other"), "남의 의자")
	if got := bodies(e.search("/v1/boards/found/search", "", "의자")); got != "남의 의자|찾을 의자" {
		t.Error(got)
	}

	e.want(403, "POST", path, e.mod, nil)
	e.want(404, "POST", path, e.stranger, nil)
	if out := e.want(200, "POST", e.of(e.b, "/participants/"+l.who+"/erase"), e.stranger, nil); out["events"] != 0.0 {
		t.Error("reached into another tenant", out)
	}
	out := e.want(200, "POST", path, e.admin, nil)
	if out["done"] != true || out["events"] != 8.0 || out["participant_id"] != l.who {
		t.Error(out)
	}

	if got := bodies(e.search("/v1/boards/found/search", "", "의자")); got != "남의 의자" {
		t.Error("still found", got)
	}
	if n := e.scalar(`SELECT count(*) FROM search_messages m JOIN rooms r ON r.id = m.room_id WHERE r.tenant = $1`, e.a); n != 1 {
		t.Errorf("%d rows left in the search index", n)
	}

	// Who is watching hears of it, and why.
	if ev := s.next("event")["event"].(obj); ev["target"] != l.message || ev["type"] != "m.redaction" ||
		ev["sender"].(obj)["id"] != "staff" || ev["content"].(obj)["reason"] != "erased" {
		t.Error(ev)
	}

	log := e.events("chat", "r", reader, "view=log&limit=200")
	for i, x := range log {
		x := x.(obj)
		if x["seq"] != float64(i+1) {
			t.Error("a hole", x)
		}
		if x["sender"].(obj)["id"] == l.who || strings.Contains(fmt.Sprint(x["body"], x["content"]), "second") || x["sender"].(obj)["name"] == "u1" {
			t.Error("left", x)
		}
	}
	room := e.want(200, "GET", roomPath("chat", "r"), reader, nil)
	if room["messages"] != 2.0 { // the reply, and the one that mentions
		t.Error(room)
	}
	for _, x := range e.events("chat", "r", reader, "order=old") {
		x := x.(obj)
		switch x["id"] {
		case l.message:
			if x["redacted"] != true || x["body"] != nil || x["reply_count"] != 1.0 || x["sender"].(obj)["id"] != "erased" || x["sender"].(obj)["kind"] != "user" {
				t.Error(x)
			}
		case l.theirs:
			if x["score"] != 0.0 || len(x["reactions"].(obj)) != 0 || x["body"] != "hey" {
				t.Error(x)
			}
		}
	}
	if len(e.queue("")) != 0 {
		t.Error("still waits")
	}
	for table, where := range map[string]string{
		"events": "sender_id = $1", "read_markers": "participant_id = $1", "mentions": "participant_id = $1",
		"reports": "participant_id = $1", "held": "sender_id = $1", "participants": "id = $1",
	} {
		if n := e.scalar(`SELECT count(*) FROM `+table+` WHERE `+where, l.who); n != 0 {
			t.Errorf("%d rows left in %s", n, table)
		}
	}
	// What staff decided stays.
	left := ofKind(e.lines(e.of(e.a, "/participants/user:u1/export"), e.admin), "ban")
	if len(left) != 1 {
		t.Error(left)
	}
	theirs := session.ParticipantID(e.b, session.KindUser, "u1")
	if out := e.want(200, "GET", e.of(e.b, "/participants/"+theirs+"/events"), e.stranger, nil); names(out, "events", "board") != "theirs" {
		t.Error(out)
	}

	// Again, with nothing to do.
	if out := e.want(200, "POST", path, e.admin, nil); out["done"] != true || out["events"] != 0.0 {
		t.Error(out)
	}
	// Back, on the server that remembered them, as somebody new.
	id := two.post("chat", "r", l.token, "back")
	p := e.want(200, "GET", e.of(e.a, "/participants/user:u1"), e.mod, nil)
	if p["participant"] == nil || len(p["events"].([]any)) != 1 || p["events"].([]any)[0].(obj)["event"].(obj)["id"] != id {
		t.Error(p)
	}
	mine := two.want(200, "GET", "/v1/boards/chat/rooms?mine=1", l.token, nil)
	if names(mine, "rooms", "unread") != "0" {
		t.Error(mine)
	}
	e.want(403, "POST", roomPath("chat", "r")+"/events", l.token, related("m.edit", l.message, "body", "mine again"))
}

// fill writes events of one participant to a room at once, past the API.
func (e *env) fill(tenant, board, room, who string, n int, typ string) {
	e.Helper()
	e.exec(`INSERT INTO rooms (tenant, board, key) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, tenant, board, room)
	e.exec(`WITH r AS (SELECT id, head_seq FROM rooms WHERE tenant = $1 AND board = $2 AND key = $3), i AS (
			INSERT INTO events (room_id, seq, id, type, ts, sender_id, sender_kind, sender_name, body, size)
			SELECT r.id, r.head_seq + n, gen_random_uuid(), $6::text, now() + n * interval '1 us', $4, 'anon', 'big', 'words', 5
			FROM r, generate_series(1, $5::integer) n)
		UPDATE rooms SET head_seq = head_seq + $5, messages = messages + CASE WHEN $6::text = 'm.message' THEN $5 ELSE 0 END, bytes = bytes + 5 * $5
		WHERE tenant = $1 AND board = $2 AND key = $3`, tenant, board, room, who, n, typ)
}

func TestEraseMany(t *testing.T) {
	e := startAdmin(t)
	who, _ := e.whoami("chat", "big")
	e.fill(e.a, "chat", "one", who, 900, "m.message")
	e.fill(e.a, "chat", "two", who, 300, "x.thing")
	e.exec(`INSERT INTO read_markers (room_id, participant_id, seq) SELECT id, $2, 1 FROM rooms WHERE tenant = $1`, e.a, who)

	export := e.lines(e.of(e.a, "/participants/"+who+"/export"), e.admin)
	seen := map[any]bool{}
	for _, l := range ofKind(export, "event") {
		seen[l["event"].(obj)["id"]] = true
	}
	if len(seen) != 1200 || len(ofKind(export, "event")) != 1200 {
		t.Error(len(seen), len(export))
	}

	// In pieces, as when the time is up again and again.
	begun := time.Now()
	total, calls, done := 0, 0, false
	for ; !done && calls < 1000; calls++ {
		n, ok, err := e.api.Store.Erase(t.Context(), e.a, who, time.Now().Add(100*time.Millisecond), func(store.RoomKey, *store.Event) {})
		if err != nil {
			t.Fatal(err)
		}
		total, done = total+n, ok
	}
	t.Logf("%d events in %d calls, %v", total, calls, time.Since(begun))
	if total != 1200 || calls < 2 {
		t.Error(total, calls)
	}
	for room, head := range map[string]float64{"one": 1800, "two": 600} {
		r := e.want(200, "GET", adminRoom("chat", room), e.mod, nil)
		if r["head_seq"] != head || r["messages"] != 0.0 {
			t.Error(r)
		}
	}
	if n := e.scalar(`SELECT count(*) FROM events e JOIN rooms r ON r.id = e.room_id
		WHERE r.tenant = $1 AND (sender_id = $2 OR body IS NOT NULL OR sender_name = 'big')`, e.a, who); n != 0 {
		t.Error(n)
	}
}

func TestExportTenant(t *testing.T) {
	e := startAdmin(t)
	l := e.live()
	e.want(200, "PATCH", adminRoom("news", "empty"), e.admin, obj{"closed": true})
	e.fill(e.a, "open", "long", l.who, 450, "m.message")
	path := e.of(e.a, "/export")
	lines := e.lines(path, e.admin)
	if rooms := ofKind(lines, "room"); len(rooms) != 4 || rooms[0]["board"] != "careful" || rooms[1]["room"] != "r" || rooms[2]["closed"] != true {
		t.Error(rooms)
	}
	if ps := ofKind(lines, "participant"); len(ps) != 2 {
		t.Error(ps)
	}
	// Events come right after their room, by seq.
	var in obj
	seq, n := 0.0, 0
	for _, x := range lines {
		switch x["kind"] {
		case "room":
			in, seq = x, 0
		case "event":
			ev := x["event"].(obj)
			if x["room"] != in["room"] || x["board"] != in["board"] || ev["seq"] != seq+1 || ev["body"] == "of tenant b" {
				t.Error(x)
			}
			seq = ev["seq"].(float64)
			n++
		}
	}
	if n != 459 {
		t.Error(n)
	}
	e.want(403, "POST", path, e.mod, nil)
	e.want(404, "POST", path, e.stranger, nil)
	e.lines(path, e.operator)
}

// An export goes on past the time that a server gives a request to arrive.
func TestExportToSlowReader(t *testing.T) {
	e := startAdmin(t)
	who, _ := e.whoami("chat", "s")
	e.fill(e.a, "chat", "r", who, 20_000, "m.message")
	srv := httptest.NewUnstartedServer(e.api)
	srv.Config.ReadTimeout = 200 * time.Millisecond
	srv.Config.IdleTimeout = time.Minute
	srv.Start()
	defer srv.Close()

	conn, err := net.Dial("tcp", srv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.(*net.TCPConn).SetReadBuffer(64 << 10)
	for range 2 { // the connection is good for another request after
		fmt.Fprintf(conn, "POST %s HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer %s\r\nContent-Length: 0\r\n\r\n", e.of(e.a, "/export"), e.admin)
		b := bufio.NewReader(conn)
		if _, err := b.Peek(1); err != nil {
			t.Fatal(err)
		}
		time.Sleep(500 * time.Millisecond)
		res, err := http.ReadResponse(b, nil)
		if err != nil {
			t.Fatal(err)
		}
		if lines := parseLines(t, res.Body); len(lines) < 20_003 {
			t.Error(len(lines))
		}
	}
}

func TestPurge(t *testing.T) {
	e := startAdmin(t)
	l := e.live()
	e.fill(e.a, "chat", "long", l.who, 12_000, "m.message")
	e.want(200, "POST", "/v1/admin/boards/chat/filters", e.mod, obj{"patterns": []string{"x"}, "action": "mask"})
	e.want(200, "POST", e.of(e.a, "/webhooks"), e.admin, obj{"url": "https://example.com/x", "kinds": []string{"message.created"}})
	e.post("chat", "r", l.token, "makes a delivery")
	if err := e.api.Store.FlushUsage(t.Context()); err != nil {
		t.Fatal(err)
	}
	e.post("chat", "r", l.token, "not counted yet")

	e.post("found", "r", e.user("found", "u1"), "의자")
	e.fill(e.a, "found", "long", l.who, 6_000, "m.message") // more than goes at once
	indexed := `SELECT count(*) FROM search_messages WHERE board_id = $1::integer`
	board := e.scalar(`SELECT id FROM search_boards WHERE tenant = $1 AND board = 'found'`, e.a)
	e.exec(`INSERT INTO search_messages SELECT e.room_id, e.seq, $2::integer, e.ts, '' FROM events e JOIN rooms r ON r.id = e.room_id
		WHERE r.tenant = $1 AND r.key = 'long' AND r.board = 'found'`, e.a, board)
	if n := e.scalar(indexed, board); n != 6_001 {
		t.Fatal(n)
	}

	path := e.of(e.a, "/data")
	body := obj{"tenant": e.a}
	e.want(403, "DELETE", path, e.admin, body)
	e.want(403, "DELETE", path, e.stranger, body)
	e.want(400, "DELETE", path, e.operator, obj{})
	e.want(400, "DELETE", path, e.operator, obj{"tenant": e.b})
	out := e.want(200, "DELETE", path, e.operator, body)
	if out["done"] != true || out["tenant"] != e.a || out["rooms"] != 5.0 || out["events"].(float64) < 12_010 {
		t.Error(out)
	}
	if err := e.api.Store.FlushUsage(t.Context()); err != nil {
		t.Fatal(err)
	}

	// Every table that says whose a row is, whoever added it, and those that hang on others.
	conn, err := pgxpool.New(t.Context(), os.Getenv("FLUX_TEST_DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	rows, _ := conn.Query(t.Context(), `SELECT table_name::text FROM information_schema.columns
		WHERE table_schema = current_schema() AND column_name = 'tenant'`)
	tables, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil || len(tables) < 12 {
		t.Fatal(tables, err)
	}
	for _, table := range tables {
		if n := e.scalar(`SELECT count(*) FROM `+table+` WHERE tenant = $1`, e.a); n != 0 {
			t.Errorf("%d rows left in %s", n, table)
		}
	}
	for _, table := range []string{"events", "read_markers"} {
		who := map[string]string{"events": "sender_id", "read_markers": "participant_id"}[table]
		if n := e.scalar(`SELECT count(*) FROM `+table+` WHERE `+who+` = $1`, l.who); n != 0 {
			t.Errorf("%d rows left in %s", n, table)
		}
	}
	if n := e.scalar(indexed, board); n != 0 {
		t.Errorf("%d rows left in the search index", n)
	}
	// The neighbour is as it was.
	if lines := e.lines(e.of(e.b, "/export"), e.stranger); len(ofKind(lines, "event")) != 1 {
		t.Error(lines)
	}
	if out := e.want(200, "DELETE", path, e.operator, body); out["done"] != true || out["rooms"] != 0.0 {
		t.Error(out)
	}
	// The tenant is in the directory still, so it may begin anew.
	e.post("chat", "r", l.token, "again")
	if out := e.want(200, "GET", e.of(e.a, "/participants"), e.mod, nil); names(out, "participants", "name") != "u1" {
		t.Error(out)
	}
	e.post("found", "r", e.user("found", "u1"), "새 의자")
	if got := bodies(e.search("/v1/boards/found/search", "", "의자")); got != "새 의자" {
		t.Error(got)
	}
	// One that the directory does not know is purged as well.
	e.want(200, "DELETE", "/v1/admin/tenants/nobody-"+e.run+"/data", e.operator, obj{"tenant": "nobody-" + e.run})
}

func TestFilesInPersonalData(t *testing.T) {
	eachStore(t, 0, func(e *filesEnv) {
		who, token := session.ParticipantID(e.a, session.KindUser, "ann"), e.user("pics", "ann")
		other, theirs := e.whoami("pics", "bob")
		img := picture()
		file := func(line obj) obj { return filesOf(line["event"])[0].(obj) }

		sent := e.upload("pics", "r", token, "sent.png", "image/png", img)
		e.send("pics", "r", token, carrying("x", sent))
		loose, again := e.ask("pics", "r", token, "loose.png", "image/png", len(img))
		if got := e.put(again, img); got/100 != 2 {
			t.Fatal(got)
		}
		waiting := e.upload("vetted", "r", e.user("vetted", "ann"), "waiting.png", "image/png", img)
		e.send("vetted", "r", e.user("vetted", "ann"), carrying("x", waiting))
		bobs := e.upload("pics", "r", theirs, "bobs.png", "image/png", img)
		e.send("pics", "r", theirs, carrying("x", bobs))
		bobsLoose := e.upload("pics", "r", theirs, "bobs-loose.png", "image/png", img)

		// An export has all three, and the bytes of those that a message carries.
		lines := e.lines(e.of(e.a, "/participants/"+who+"/export"), e.admin)
		if f := file(ofKind(lines, "event")[0]); f["id"] != sent {
			t.Error(f)
		} else if got, body, _ := e.get(f["url"].(string)); got != 200 || body != img {
			t.Error(got)
		}
		if f := file(ofKind(lines, "held")[0]); f["id"] != waiting {
			t.Error(f)
		} else if got, body, _ := e.get(f["url"].(string)); got != 200 || body != img {
			t.Error("held", got)
		}
		if fs := ofKind(lines, "file"); len(fs) != 1 || fs[0]["file"].(obj)["id"] != loose || fs[0]["room"] != "r" || fs[0]["file"].(obj)["name"] != "loose.png" {
			t.Error(fs)
		}
		n := 0
		for _, l := range ofKind(e.lines(e.of(e.a, "/export"), e.admin), "event") {
			if got, _, _ := e.get(file(l)["url"].(string)); got == 200 {
				n++
			}
		}
		if n != 2 {
			t.Error(n)
		}

		// Another tenant reaches none of it.
		e.want(200, "POST", e.of(e.b, "/participants/"+who+"/erase"), e.stranger, nil)
		e.sweep()
		if !e.kept("pics", loose) {
			t.Fatal("another tenant removed a file")
		}

		if out := e.want(200, "POST", e.of(e.a, "/participants/"+who+"/erase"), e.admin, nil); out["done"] != true {
			t.Error(out)
		}
		_, out, _ := e.call("POST", roomPath("pics", "r")+"/events", token, carrying("x", loose))
		if er, _ := out["error"].(obj); er["code"] != "not_found" {
			t.Error("an erased upload can be sent", out)
		}
		late := e.put(again, img) // the link of the bucket is still good, that of a directory is not
		if _, local := e.api.Files.Backend.(files.Receiver); local && late != 404 {
			t.Error(late)
		}
		e.sweep()
		for _, id := range []string{sent, loose} {
			if e.kept("pics", id) {
				t.Error("still there", id)
			}
		}
		if e.kept("vetted", waiting) || !e.kept("pics", bobs) || !e.kept("pics", bobsLoose) {
			t.Error("the wrong ones")
		}
		if n := e.scalar(`SELECT count(*) FROM files WHERE sender_id = $1 OR tenant = $2 AND name IN ('sent.png', 'loose.png')`, who, e.a); n != 0 {
			t.Error(n) // the rows that are left until the links to upload end say nothing
		}
		// Who uploads again before the link ends does not keep it: it is removed once more.
		if e.put(again, img)/100 == 2 {
			e.exec(`UPDATE files SET created_at = created_at - interval '21 minutes', remove_at = remove_at - interval '21 minutes' WHERE id = $1`, loose)
			e.sweep()
			if e.kept("pics", loose) {
				t.Error("uploaded after all")
			}
		}

		// A purge takes the rest.
		purge := func() obj {
			return e.want(200, "DELETE", e.of(e.a, "/data"), e.operator, obj{"tenant": e.a})
		}
		if out := purge(); out["done"] != true || out["files"].(float64) < 2 {
			t.Error(out)
		}
		e.sweep()
		if e.kept("pics", bobs) || e.kept("pics", bobsLoose) {
			t.Error("purged, and still there")
		}
		if n := e.scalar(`SELECT count(*) FROM files WHERE tenant = $1 AND (sender_id = $2 OR name <> 'erased')`, e.a, other); n != 0 {
			t.Error(n)
		}
		e.exec(`UPDATE files SET created_at = now() - interval '21 minutes', remove_at = now() WHERE tenant = $1`, e.a)
		e.sweep()
		if out := purge(); out["files"] != 0.0 {
			t.Error(out)
		}
	})
}
