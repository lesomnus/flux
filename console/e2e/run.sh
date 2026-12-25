#!/usr/bin/env bash
# Puts the development stack up with the console in it, uses it in a browser, and
# takes it down with its volumes.
#
#   console/e2e/run.sh          KEEP=1 leaves it running, SHOTS=dir keeps pictures
#
# Needs Docker, a browser (`npx playwright install chromium-headless-shell`) and
# the ports 18443, 18081 and FLUX_PORT (18490 here) of loopback.
set -euo pipefail
cd "$(dirname "$0")/../.."

export FLUX_PORT=${FLUX_PORT:-18490}
# What tenants use is told levyan this often.
export FLUX_BILLING_INTERVAL=${FLUX_BILLING_INTERVAL:-3s}
export FLUX_CONSOLE_MESSAGE_SERVER=http://localhost:$FLUX_PORT
dc() { docker compose -p flux-console-e2e -f deploy/compose.full.yaml -f deploy/compose.levyan.yaml -f console/compose.yaml "$@"; }

for port in 18443 18081 "$FLUX_PORT"; do
	if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then echo "port $port is in use" >&2; exit 1; fi
done
finish() {
	status=$?
	if [ $status != 0 ]; then dc ps -a >&2; dc logs --tail 20 flux control >&2; fi
	[ -n "${KEEP:-}" ] || dc down -v --remove-orphans >/dev/null 2>&1 || true
	exit $status
}
trap finish EXIT

(cd console && npm run build)
dc up --build -d
for _ in $(seq 120); do
	curl -sfk https://acme.flux.localhost:18443/readyz >/dev/null && curl -sf "http://localhost:$FLUX_PORT/healthz" >/dev/null && break
	sleep 1
done
# The sign-in page is the last to come: hydra and roster's login are behind it.
jar=$(mktemp)
for _ in $(seq 60); do
	curl -sfkL -m 10 -c "$jar" -b "$jar" https://acme.flux.localhost:18443/oidc/login | grep -q '<title>sign in' && break
	sleep 1
done
rm -f "$jar"
# acme has all there is, and is given less at the end.
acme=$(dc exec -T postgres psql -U roster -d flux -tAc "select id from tenant where alias = 'acme'")
for _ in $(seq 60); do
	dc exec -T levyan-admin levyan-admin plan assign --workspace "$acme" --yes flux pro && break
	sleep 1
done
export LEVYAN_ADMIN="docker compose -p flux-console-e2e -f $PWD/deploy/compose.full.yaml -f $PWD/deploy/compose.levyan.yaml exec -T levyan-admin levyan-admin"
export FLUX_ROLLUP="docker compose -p flux-console-e2e -f $PWD/deploy/compose.full.yaml exec -T flux /flux rollup"
(cd console && node e2e/e2e.ts)
