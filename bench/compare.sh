#!/usr/bin/env bash
# Runs two versions of the server in turns, each first every other time, so that both
# have the same neighbours, and tells what one operation cost each.
#
#   bench/compare.sh BEFORE AFTER OUT send-ws-hot read-messages-auth
#
# BEFORE and AFTER are checkouts, and OUT is where the results go: OUT/before-1, OUT/after-1
# and so on, and OUT/compare.md. The words are those of bench/run.sh, which also says
# what else may be set. ROUNDS=6.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
before=$1 after=$2 out=$3
shift 3
for n in $(seq "${FIRST:-1}" "${ROUNDS:-6}"); do
	order=(before after)
	[ $((n % 2)) = 1 ] || order=(after before)
	for v in "${order[@]}"; do
		REPEAT=1 QUIET=${QUIET:-20} SERVER_SRC=${!v} OUT=$out/$v-$n "$here/run.sh" "$@" >/dev/null
	done
done
(cd "$here" && go run . compare "$out") | tee "$out/compare.md"
