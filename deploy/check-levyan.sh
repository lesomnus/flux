#!/usr/bin/env bash
# Puts the whole product up with a levyan beside it, and goes from a new tenant to one
# that nobody pays for: what it uses arrives in levyan, and what levyan grants is what it
# may do. Takes all of it down after.
#
#   deploy/check-levyan.sh          KEEP=1 leaves it running
#
# Needs Docker, curl and jq, and the ports 18443, 18081 and FLUX_PORT (18480 here) of
# loopback. The first run builds images for some minutes.
set -euo pipefail
cd "$(dirname "$0")/.."

export FLUX_PORT=${FLUX_PORT:-18480} FLUX_BILLING_INTERVAL=${FLUX_BILLING_INTERVAL:-3s}
U=http://127.0.0.1:$FLUX_PORT
dc() { docker compose -p flux-check-levyan -f deploy/compose.full.yaml -f deploy/compose.levyan.yaml "$@"; }
levyan() { dc exec -T levyan-admin levyan-admin "$@"; }
step() { printf '\n== %s\n' "$*"; }
die() { echo "FAILED: $*" >&2; exit 1; }

for port in 18443 18081 "$FLUX_PORT"; do
	if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then die "port $port is in use"; fi
done
finish() {
	status=$?
	if [ $status != 0 ]; then dc ps -a >&2; dc logs --tail 30 flux control levyan levyan-seed >&2; fi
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
# msg METHOD PATH TOKEN [BODY] prints the status and then the answer of the message server.
msg() {
	local args=(-sS -w '\n%{http_code}' -X "$1" "$U$2" -H "Authorization: Bearer $3")
	[ $# -lt 4 ] || args+=(-d "$4")
	curl "${args[@]}"
}
# is STATUS then as msg.
is() { local want=$1 got; shift; got=$(msg "$@"); [ "${got##*$'\n'}" = "$want" ] || { echo "$got" >&2; return 1; }; }
# olga METHOD BODY calls the control plane as whoever runs the deployment.
olga() {
	local answer
	answer=$(deploy/control/check.sh ops olga "$@") || return 1
	case $answer in *"[200]") ;; *) echo "$1: $answer" >&2; return 1 ;; esac
	printf '%s\n' "$answer" | sed '$d'
}
uuid() { base64 -d <<<"$1" | od -An -v -tx1 | tr -d ' \n' | sed -E 's/(.{8})(.{4})(.{4})(.{4})(.{12})/\1-\2-\3-\4-\5/'; }
event() { printf '{"id":"%s","type":"m.message","body":"hello"}' "$(cat /proc/sys/kernel/random/uuid)"; }

step "up"
dc up --build -d
until_ok 90 "the message server is not ready" curl -sf "$U/healthz"
until_ok 180 "nobody can sign in at the control plane" olga StaffService/Me '{}'
levyan plan ls flux

step "a new tenant, with the plan that new ones get"
name=probe-$RANDOM
dc run --rm --no-deps -T --entrypoint /bin/sh seed -ec "
	roster --as admin tenant add @$name >/dev/null
	roster --as admin app install --tenant $name --file /flux.yaml --administer admin >/dev/null"
found() { olga TenantService/List '{"size":100}' | jq -er ".items[] | select(.alias == \"$name\") | .id"; }
until_ok 90 "the tenant is not in flux" found
ref=$(found)
tenant=$(uuid "$ref")
bill() { olga BillingService/Get "{\"tenant\":\"$ref\",\"bill\":true}"; }
has() { bill | jq -e "$1"; }
until_ok 60 "levyan has not heard of the tenant" has '.planName == "Free"'
bill | jq -c '{planName, features: .standing.features, quota: .standing.monthEvents.quota}'
board=$(uuid "$(olga BoardService/Add "{\"tenant\":{\"id\":\"$ref\"},\"alias\":\"check\",\"publicRead\":true}" | jq -r .id)")
room=/v1/boards/$board/rooms/lobby/events

step "messages, and what they come to at levyan"
until_ok 30 "no session" is 200 POST /v1/session "" "{\"board\":\"$board\",\"seed\":\"visitor\"}"
visitor=$(msg POST /v1/session "" "{\"board\":\"$board\",\"seed\":\"visitor\"}" | sed '$d' | jq -r .token)
for _ in $(seq 12); do is 200 POST "$room" "$visitor" "$(event)"; done
# 10 are for nothing, and the 2 more are 5 won each.
until_ok 60 "the events are not at levyan" has '.current.lines[] | select(.meter == "flux.events") | .usage == "12" and .amount == "10"'
# What is stored is read less often: every 12 rounds.
until_ok 120 "the boards are not at levyan" has '.current.lines[] | select(.meter == "flux.boards") | .usage == "1"'
bill | jq -c '.current | {total, currency, lines: [.lines[] | {meter, usage, amount}]}'

step "a grant turns webhooks on"
pass() { olga StaffService/Pass '{}' | jq -r .pass; }
hook='{"url":"https://hooks.example.com/flux","kinds":["message.created"]}'
hooks=/v1/admin/tenants/$tenant/webhooks
is 403 POST "$hooks" "$(pass)" "$hook"
levyan grant add --workspace "$tenant" --on --yes flux flux.webhooks
start=$SECONDS
staff=$(pass)
until_ok 30 "the grant is not in effect" is 200 POST "$hooks" "$staff" "$hook"
echo "after about $((SECONDS - start)) s"

step "a bigger plan has files"
files="{\"ref\":{\"id\":\"$(olga BoardService/List "{\"filters\":[{\"tenant\":{\"id\":\"$ref\"}}]}" | jq -r '.items[0].id')\"},\"features\":{\"files\":true}}"
if olga BoardService/Update "$files" 2>/dev/null; then die "the plan has no files, and the board has"; fi
levyan plan assign --workspace "$tenant" --yes flux pro
until_ok 30 "the plan is not in effect" olga BoardService/Update "$files"
has '.planName == "Pro"'

step "nobody pays: read-only, until somebody does"
levyan grant add --workspace "$tenant" --on --desc 'what levyan does when a payment has long failed' --yes flux flux.readonly
start=$SECONDS
until_ok 30 "it still takes messages" is 403 POST "$room" "$visitor" "$(event)"
echo "after about $((SECONDS - start)) s"
msg POST "$room" "$visitor" "$(event)" | sed '$d' | jq -ce '.error | select(.code == "restricted" and .reason == "billing")'
is 200 GET "$room" "$visitor"
levyan grant end --yes "$(levyan grant ls --workspace "$tenant" flux | awk '/flux.readonly/ {print $1; exit}')"
start=$SECONDS
until_ok 30 "it is still read-only" is 200 POST "$room" "$visitor" "$(event)"
echo "after about $((SECONDS - start)) s"

step "a tenant that is closed, and is back"
olga TenantService/Close "{\"ref\":{\"id\":\"$ref\"}}" >/dev/null
sleep 8
olga TenantService/Reopen "{\"ref\":{\"id\":\"$ref\"}}" >/dev/null
until_ok 30 "it does not write again" is 200 POST "$room" "$visitor" "$(event)"
if dc logs control levyan | grep -E 'did not keep|points refused'; then die "levyan refused something"; fi

step "all of it works"
