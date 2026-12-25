#!/usr/bin/env bash
# Runs the tests of the root module against a PostgreSQL of their own.
#
#   scripts/test.sh                      everything, with the race detector
#   scripts/test.sh ./msg/store -run X   what `go test` takes
set -euo pipefail
cd "$(dirname "$0")/.."

name=${FLUX_TEST_PG_NAME:-flux-msg-test-pg}
port=${FLUX_TEST_PG_PORT:-55471}

cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
docker run -d --rm --name "$name" -p "127.0.0.1:$port:5432" \
	-e POSTGRES_PASSWORD=flux -e POSTGRES_USER=flux -e POSTGRES_DB=flux \
	--tmpfs /var/lib/postgresql/data \
	postgres:17-alpine -c fsync=off >/dev/null

# Over TCP, since the server that initializes the database listens on a socket only.
for i in $(seq 60); do
	docker exec "$name" pg_isready -q -h 127.0.0.1 -U flux && break
	[ "$i" = 60 ] && { echo "PostgreSQL did not start" >&2; docker logs "$name" >&2; exit 1; }
	sleep 0.5
done

export FLUX_TEST_DATABASE_URL="postgres://flux:flux@127.0.0.1:$port/flux?sslmode=disable&pool_max_conns=20"
[ $# -gt 0 ] || set -- ./...
go test -race -count=1 "$@"
