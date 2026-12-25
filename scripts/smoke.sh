#!/usr/bin/env bash
# Tries a deployment out as a visitor would, and takes back what it wrote.
#
#   scripts/smoke.sh https://flux.example.com
#
# Needs curl and python3. What may be set:
#   BOARD=demo      a board to write on
#   ROOM=flux-smoke the room. It stays, with a message that was taken back for each run
#   USER_TOKEN=     a token that the site signed, for a board on which strangers do not write
#   ORIGIN=         for a board that has `origins`
#   ADMIN_TOKEN=    of staff: the room is deleted at the end
#   INSECURE=1      any certificate will do
set -euo pipefail
[ $# = 1 ] || { sed -n '2,/^set/p' "$0" | sed '$d; s/^# \{0,1\}//' >&2; exit 2; }
url=${1%/}
board=${BOARD:-demo} room=${ROOM:-flux-smoke}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

ok() { echo "ok   $*"; }
fail() { echo "FAIL $*" >&2; exit 1; }
# call METHOD PATH [BODY] leaves the answer in $tmp/body and its status in $status.
call() {
	local args=(-sS -m 15 -X "$1" -o "$tmp/body" -D "$tmp/head" -w '%{http_code}')
	[ -z "${INSECURE:-}" ] || args+=(-k)
	[ -z "${ORIGIN:-}" ] || args+=(-H "Origin: $ORIGIN")
	[ -z "${3:-}" ] || args+=(-H 'Content-Type: application/json' --data-raw "$3")
	# By a file, so that no token is in the process list.
	if [ -n "${bearer:-}" ]; then printf 'header = "Authorization: Bearer %s"\n' "$bearer" >"$tmp/auth"; else : >"$tmp/auth"; fi
	status=$(curl "${args[@]}" -K "$tmp/auth" "$url$2" 2>"$tmp/error") || fail "$1 $2: $(cat "$tmp/error")"
}
expect() { [ "$status" = "$1" ] || fail "$2: $status $(head -c 300 "$tmp/body")"; }
# field a.b of the last answer; empty when it is not there.
field() {
	python3 -c '
import json, sys
v = json.load(open(sys.argv[1]))
for k in sys.argv[2].split("."):
    v = v.get(k) if isinstance(v, dict) else None
print("" if v is None else json.dumps(v) if isinstance(v, (bool, dict, list)) else v)' "$tmp/body" "$1"
}
uuid() { python3 -c 'import uuid; print(uuid.uuid4())'; }
quoted() { python3 -c 'import json, sys; print(json.dumps(sys.argv[1]))' "$1"; }
path() { python3 -c 'import sys, urllib.parse as u; print(u.quote(sys.argv[1], safe=""))' "$1"; }

bearer=
call GET /livez; expect 200 livez; ok "livez"
call GET /healthz; expect 200 healthz; ok "healthz: the database answers"
[ "$(field bus)" != away ] || echo "WARN a server has no connection to NATS: others do not hear what it takes in"
for p in /metrics /debug/pprof/; do
	call GET $p
	[ "$status" != 200 ] || fail "$p is open to whoever reaches $url"
done
ok "no metrics and no profiles here"

if [ -n "${USER_TOKEN:-}" ]; then who="\"user_token\":$(quoted "$USER_TOKEN")"; else who="\"seed\":\"smoke-$(uuid)\""; fi
call POST /v1/session "{\"board\":$(quoted "$board"),$who}"; expect 200 session
[ "$(field can_write)" = true ] || fail "the session may not write on $board: give a USER_TOKEN"
session=$(field token); bearer=$session
ok "session on $board"

at=/v1/boards/$(path "$board")/rooms/$(path "$room")
id=$(uuid)
call POST "$at/events" "{\"id\":\"$id\",\"type\":\"m.message\",\"body\":\"smoke test over HTTP\"}"; expect 200 send
[ "$(field duplicate)" = false ] || fail "a new message is a duplicate"
[ "$(field event.held)" != true ] || fail "the board keeps messages back for staff: use another BOARD"
seq=$(field event.seq); ok "send over HTTP, seq $seq"
call GET "$at/events?view=log&after=$((seq - 1))&limit=5"; expect 200 read
grep -q "$id" "$tmp/body" || fail "the message is not in the log"
ok "read it back"

# A socket: hello, sub, a send that is acknowledged and heard, and what came over HTTP
# meanwhile, which another server may have taken in.
export TOKEN=$session AT=$at BOARD=$board ROOM=$room ORIGIN=${ORIGIN:-} INSECURE=${INSECURE:-}
python3 - "$url" "$(uuid)" "$(uuid)" >"$tmp/ws" <<'PY' || { cat "$tmp/ws" >&2; exit 1; }
import base64, json, os, socket, ssl, struct, sys, time, urllib.parse, urllib.request
url, mine, other = sys.argv[1:4]
u = urllib.parse.urlsplit(url)
tls = ssl.create_default_context()
if os.environ['INSECURE']:
    tls.check_hostname, tls.verify_mode = False, ssl.CERT_NONE
def die(why):
    print('FAIL', why); sys.exit(1)
s = socket.create_connection((u.hostname, u.port or (443 if u.scheme == 'https' else 80)), 15)
if u.scheme == 'https':
    s = tls.wrap_socket(s, server_hostname=u.hostname)
origin = os.environ['ORIGIN']
s.sendall((f'GET {u.path}/v1/ws HTTP/1.1\r\nHost: {u.netloc}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
    f'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {base64.b64encode(os.urandom(16)).decode()}\r\n'
    + (f'Origin: {origin}\r\n' if origin else '') + '\r\n').encode())
f = s.makefile('rb')
line = f.readline().decode().strip()
if ' 101' not in line:
    die(f'the socket was not opened: {line!r}. Does the proxy pass WebSockets on?')
while f.readline().strip(): pass
def frame(op, data):
    n, key = len(data), os.urandom(4)
    head = bytes([0x80 | op]) + (bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack('>H', n))
    s.sendall(head + key + bytes(b ^ key[i % 4] for i, b in enumerate(data)))
def send(**f): frame(1, json.dumps(f).encode())
def read():
    while True:
        a, b = f.read(2)
        n = b & 127
        if n > 125: n = struct.unpack('>H' if n == 126 else '>Q', f.read(2 if n == 126 else 8))[0]
        data = f.read(n)
        if a & 15 == 1: return json.loads(data)
        if a & 15 == 9: frame(10, data)
        if a & 15 == 8: die('the server closed the socket')
def until(good, what):
    end = time.time() + 15
    while time.time() < end:
        m = read()
        if m['op'] in ('err', 'bye'): die(f'{what}: {m}')
        if good(m): return m
    die(f'{what} did not come')
at = dict(board=os.environ['BOARD'], room=os.environ['ROOM'])
try:
    send(op='hello', token=os.environ['TOKEN']); until(lambda m: m['op'] == 'ready', 'ready')
    send(op='sub', ref='s', **at); until(lambda m: m['op'] == 'sub' and m.get('ref') == 's', 'the answer to sub')
    print('ok   socket: hello and sub')
    start, need = time.time(), {'ack', 'event'}
    send(op='send', ref='m', event=dict(id=mine, type='m.message', body='smoke test over a socket'), **at)
    while need:
        need.discard(until(lambda m: m['op'] in ('ack', 'event') and m['event']['id'] == mine, ' and '.join(need))['op'])
    print(f'ok   socket: sent, acknowledged and heard in {1000 * (time.time() - start):.0f} ms')
    for i in range(5):  # whichever servers these come to
        start = time.time()
        eid = other[:-1] + '%x' % i
        h = {'Authorization': 'Bearer ' + os.environ['TOKEN'], 'Content-Type': 'application/json', **({'Origin': origin} if origin else {})}
        body = json.dumps(dict(id=eid, type='m.message', body='smoke test, one to another')).encode()
        urllib.request.urlopen(urllib.request.Request(url + os.environ['AT'] + '/events', body, h), timeout=15, context=tls).read()
        until(lambda m: m['op'] == 'event' and m['event']['id'] == eid, 'an event sent over HTTP (is FLUX_BUS=nats set on all servers?)')
        print('id', eid)
    print('ok   socket: hears what is sent over HTTP, 5 of 5')
    print('id', mine)
except (OSError, ValueError) as e:
    die(f'the socket: {e or type(e).__name__}')
PY
grep '^ok' "$tmp/ws"

for e in "$id" $(sed -n 's/^id //p' "$tmp/ws"); do
	call POST "$at/events" "{\"id\":\"$(uuid)\",\"type\":\"m.redaction\",\"target\":\"$e\"}"; expect 200 "taking $e back"
done
ok "took the messages back"
if [ -n "${ADMIN_TOKEN:-}" ]; then
	bearer=$ADMIN_TOKEN
	call DELETE "/v1/admin/boards/$(path "$board")/rooms/$(path "$room")"
	case $status in 200 | 204) ok "deleted the room" ;; *) fail "deleting the room: $status $(head -c 300 "$tmp/body")" ;; esac
fi
echo "$url works"
