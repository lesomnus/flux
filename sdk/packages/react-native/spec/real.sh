#!/usr/bin/env bash
# Runs the tests against the message server of this checkout, in Docker, as
# sdk/scripts/test-real.sh does for the rest of the SDK.
set -euo pipefail
cd "$(dirname "$0")/.."

export FLUX_SDK_TEST_PORT=${FLUX_SDK_TEST_PORT:-18571}
export FLUX_SDK_TEST_PORT_2=${FLUX_SDK_TEST_PORT_2:-$((FLUX_SDK_TEST_PORT + 1))}
compose=(docker compose -p "flux-sdk-test-$FLUX_SDK_TEST_PORT" -f ../../test-server/compose.yaml)
trap '"${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true' EXIT
"${compose[@]}" up -d --build

url=http://127.0.0.1:$FLUX_SDK_TEST_PORT
for i in $(seq 120); do
	curl -fsS "$url/healthz" >/dev/null 2>&1 && break
	[ "$i" = 120 ] && { echo "flux did not start" >&2; "${compose[@]}" logs >&2; exit 1; }
	sleep 0.5
done
npx tsc -b
FLUX_TEST_URL=$url npx jest "$@"
