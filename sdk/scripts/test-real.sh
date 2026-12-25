#!/usr/bin/env bash
# Runs the suite against the message server of this checkout, in Docker.
#
#   scripts/test-real.sh            everything
#   scripts/test-real.sh -t gaps    what `vitest run` takes; leaves out the test
#                                 that stops NATS
#
# FLUX_SDK_TEST_PORT changes the port, and with it the name of the stack. The
# others take the three ports after it, or FLUX_SDK_TEST_PORT_2, _3 and FLUX_SDK_TEST_CONTROL_PORT.
# FLUX_SDK_TEST_CONTEXT is another checkout to build the server from.
set -euo pipefail
cd "$(dirname "$0")/.."

export FLUX_SDK_TEST_PORT=${FLUX_SDK_TEST_PORT:-18471}
export FLUX_SDK_TEST_PORT_2=${FLUX_SDK_TEST_PORT_2:-$((FLUX_SDK_TEST_PORT + 1))}
export FLUX_SDK_TEST_PORT_3=${FLUX_SDK_TEST_PORT_3:-$((FLUX_SDK_TEST_PORT + 2))}
export FLUX_SDK_TEST_CONTROL_PORT=${FLUX_SDK_TEST_CONTROL_PORT:-$((FLUX_SDK_TEST_PORT + 3))}
compose=(docker compose -p "flux-sdk-test-$FLUX_SDK_TEST_PORT" --profile remote -f test-server/compose.yaml)
trap '"${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true' EXIT
"${compose[@]}" up -d --build

url=http://127.0.0.1:$FLUX_SDK_TEST_PORT
url2=http://127.0.0.1:$FLUX_SDK_TEST_PORT_2
url3=http://127.0.0.1:$FLUX_SDK_TEST_PORT_3
for u in "$url" "$url2" "$url3"; do
	for i in $(seq 120); do
		curl -fsS "$u/healthz" >/dev/null 2>&1 && break
		[ "$i" = 120 ] && { echo "flux did not start" >&2; "${compose[@]}" logs >&2; exit 1; }
		sleep 0.5
	done
done

status=0
FLUX_TEST_URL=$url FLUX_TEST_URL_REMOTE=$url3 npx vitest run "$@" || status=$?
# On its own, since it stops NATS under the servers.
if [ $# = 0 ]; then
	FLUX_TEST_URL=$url FLUX_TEST_URL_2=$url2 FLUX_TEST_COMPOSE="${compose[*]}" \
		npx vitest run packages/core/test/servers.test.ts || status=$?
fi
[ "$status" = 0 ] || "${compose[@]}" logs --tail 100 flux flux-2 flux-remote nats >&2
exit "$status"
