#!/usr/bin/env bash
# Puts the whole product up from nothing, uses it as a customer, a visitor and staff
# would, and takes it down with its volumes.
#
#   deploy/check-full.sh          KEEP=1 leaves it running
#
# Needs Docker, curl, jq and openssl, and the ports 18443, 18081 and FLUX_PORT (18480
# here) of loopback. The first run builds images for some minutes.
set -euo pipefail
cd "$(dirname "$0")/.."

export FLUX_PORT=${FLUX_PORT:-18480}
U=http://127.0.0.1:$FLUX_PORT
dc() { docker compose -p flux-check -f deploy/compose.full.yaml "$@"; }
step() { printf '\n== %s\n' "$*"; }
die() { echo "FAILED: $*" >&2; exit 1; }

for port in 18443 18081 "$FLUX_PORT"; do
	if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then die "port $port is in use"; fi
done
out=$(mktemp)
finish() {
	status=$?
	if [ $status != 0 ]; then dc ps -a >&2; dc logs --tail 30 flux control demo >&2; fi
	rm -f "$out"
	[ -n "${KEEP:-}" ] || dc down -v --remove-orphans >/dev/null 2>&1 || true
	exit $status
}
trap finish EXIT

# until_ok SECONDS WHAT COMMAND...
until_ok() {
	local end=$((SECONDS + $1)) what=$2
	shift 2
	until "$@" >/dev/null 2>&1; do
		[ $SECONDS -lt $end ] || die "$what"
		sleep 1
	done
}
# msg STATUS METHOD PATH TOKEN [BODY] calls the message server and prints the answer.
msg() {
	local want=$1 method=$2 path=$3 token=$4 got
	local args=(-sS -o "$out" -w '%{http_code}' -X "$method" "$U$path")
	[ -z "$token" ] || args+=(-H "Authorization: Bearer $token")
	[ $# -lt 5 ] || args+=(-d "$5")
	got=$(curl "${args[@]}") || return 1
	if [ "$got" != "$want" ]; then
		echo "$method $path: want $want, got $got: $(cat "$out")" >&2
		return 1
	fi
	cat "$out"
}
# control TENANT WHO METHOD BODY signs in and calls the control plane.
control() {
	local answer
	answer=$(deploy/control/check.sh "$@") || return 1
	case $answer in *"[200]") ;; *) echo "$3: $answer" >&2; return 1 ;; esac
	printf '%s\n' "$answer" | sed '$d'
}
event() { printf '{"id":"%s","type":"m.message","body":"%s"}' "$(cat /proc/sys/kernel/random/uuid)" "$1"; }
b64url() { base64 -w0 | tr '+/' '-_' | tr -d =; }

step "up"
dc up --build -d
until_ok 60 "the message server is not alive" msg 200 GET /livez ""
until_ok 60 "the message server is not ready" msg 200 GET /healthz ""
until_ok 120 "nobody can sign in at the control plane" control acme alice StaffService/Me '{}'

step "a customer's administrator makes a board"
made=$(control acme alice BoardService/Add '{"alias":"check","preset":"PRESET_CHAT","publicRead":true}')
ref=$(jq -r .id <<<"$made")
board=$(base64 -d <<<"$ref" | od -An -v -tx1 | tr -d ' \n' | sed -E 's/(.{8})(.{4})(.{4})(.{4})(.{12})/\1-\2-\3-\4-\5/')
echo "board $board"
room=/v1/boards/$board/rooms/lobby
admin=/v1/admin/boards/$board/rooms/lobby

step "a visitor opens a session and talks"
session=$(msg 200 POST /v1/session "" "{\"board\":\"$board\",\"seed\":\"visitor\"}")
jq -c '{participant, can_write, expires_in}' <<<"$session"
visitor=$(jq -r .token <<<"$session")
msg 200 POST "$room/events" "$visitor" "$(event hello)" | jq -c '.event | {seq, body, sender}'
msg 200 GET "$room/events" "" | jq -ce '{head_seq, bodies: [.events[].body]} | select(.head_seq == 1 and .bodies == ["hello"])'

step "a user that the customer's backend vouches for, on the board from the seed"
demo=00000000-0000-8000-8007-000000000001
until_ok 60 "the board from the seed is not there" msg 200 POST /v1/session "" "{\"board\":\"$demo\"}"
jwt=$(printf '{"alg":"HS256","kid":"00000000-0000-8000-8008-000000000001"}' | b64url).$(printf '{"sub":"u1","name":"Uma","exp":%d}' $(($(date +%s) + 300)) | b64url)
jwt=$jwt.$(printf %s "$jwt" | openssl dgst -sha256 -hmac development-secret-of-the-demo-tenant -binary | b64url)
msg 200 POST /v1/session "" "{\"board\":\"$demo\",\"user_token\":\"$jwt\"}" | jq -ce '.participant | select(.kind == "user" and .name == "Uma")'

step "staff of the customer use the administration API with a pass"
pass=$(control acme alice StaffService/Pass '{}' | jq -r .pass)
msg 200 GET /v1/admin/me "$pass" | jq -ce 'select(.role == "admin" and (.operator | not))'
msg 200 PATCH "$admin" "$pass" '{"closed":true}' | jq -c '{room, closed, head_seq}'
msg 403 POST "$room/events" "$visitor" "$(event refused)"
msg 200 PATCH "$admin" "$pass" '{"closed":false}' >/dev/null
mod=$(control acme mia StaffService/Pass '{}' | jq -r .pass)
msg 200 GET /v1/admin/me "$mod" | jq -ce 'select(.role == "moderator")'
msg 403 PATCH "$admin" "$mod" '{"write":"writers"}'
msg 403 GET /v1/admin/stats "$mod" >/dev/null
msg 401 GET /v1/admin/me "${pass}x" >/dev/null
operator=$(control ops olga StaffService/Pass '{}' | jq -r .pass)
msg 200 GET /v1/admin/stats "$operator" | jq -ce 'select(.bus == "nats") | {bus, connections}'
msg 200 GET /v1/admin/tenants "$operator" | jq -c .

step "a change of the board is noticed"
control acme alice BoardService/Update "{\"ref\":{\"id\":\"$ref\"},\"write\":\"WHO_WRITERS\"}" >/dev/null
start=$SECONDS
until_ok 20 "the new policy is not in effect" msg 403 POST "$room/events" "$visitor" "$(event late)"
echo "after about $((SECONDS - start)) s"
control acme alice BoardService/Update "{\"ref\":{\"id\":\"$ref\"},\"write\":\"WHO_ANYONE\"}" >/dev/null
until_ok 20 "the old policy is not back" msg 200 POST "$room/events" "$visitor" "$(event back)"

step "the control plane goes away, and the board does not"
dc stop control
sleep 7 # past a poll
msg 200 POST "$room/events" "$visitor" "$(event alone)" | jq -c '.event | {seq, body}'
msg 200 POST /v1/session "" "{\"board\":\"$board\",\"seed\":\"another\"}" | jq -c .participant
msg 503 POST /v1/session "" '{"board":"00000000-0000-8000-8007-00000000dead"}'
dc start control
until_ok 60 "the control plane is not back" control acme alice StaffService/Me '{}'

step "the board is erased"
control acme alice BoardService/Erase "{\"id\":\"$ref\"}" >/dev/null
until_ok 20 "the board is still there" msg 404 GET "$room" ""

step "all of it works"
