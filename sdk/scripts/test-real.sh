#!/usr/bin/env bash
# Runs the suite against the message server of this checkout, in Docker.
#
#   scripts/test-real.sh            everything
#   scripts/test-real.sh -t gaps    what `vitest run` takes
#
# FLUX_SDK_TEST_PORT changes the port, and with it the name of the stack.
set -euo pipefail
cd "$(dirname "$0")/.."

export FLUX_SDK_TEST_PORT=${FLUX_SDK_TEST_PORT:-18471}
compose=(docker compose -p "flux-sdk-test-$FLUX_SDK_TEST_PORT" -f test-server/compose.yaml)
trap '"${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true' EXIT
"${compose[@]}" up -d --build

url=http://127.0.0.1:$FLUX_SDK_TEST_PORT
for i in $(seq 120); do
	curl -fsS "$url/healthz" >/dev/null 2>&1 && break
	[ "$i" = 120 ] && { echo "flux did not start" >&2; "${compose[@]}" logs >&2; exit 1; }
	sleep 0.5
done

status=0
FLUX_TEST_URL=$url npx vitest run "$@" || status=$?
[ "$status" = 0 ] || "${compose[@]}" logs --tail 100 flux >&2
exit "$status"
