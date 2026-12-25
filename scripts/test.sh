#!/usr/bin/env bash
# Runs the tests of the root module against a PostgreSQL and a MinIO of their own.
#
#   scripts/test.sh                      everything, with the race detector
#   scripts/test.sh ./msg/store -run X   what `go test` takes
#   FLUX_TEST_PG_IMAGE=postgres:18-alpine scripts/test.sh
#                                        on another PostgreSQL. CI has both 17 and 18
set -euo pipefail
cd "$(dirname "$0")/.."

name=${FLUX_TEST_PG_NAME:-flux-msg-test-pg}
port=${FLUX_TEST_PG_PORT:-55471}
pg_image=${FLUX_TEST_PG_IMAGE:-postgres:17-alpine}
minio=${FLUX_TEST_MINIO_NAME:-$name-minio}
minio_port=${FLUX_TEST_MINIO_PORT:-$((port + 1000))}
# MinIO itself publishes no images any more.
minio_image=${FLUX_TEST_MINIO_IMAGE:-cgr.dev/chainguard/minio:latest}

cleanup() { docker rm -f "$name" "$minio" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
# In a place of its own, since the image keeps its data elsewhere from 18 on.
docker run -d --rm --name "$name" -p "127.0.0.1:$port:5432" \
	-e POSTGRES_PASSWORD=flux -e POSTGRES_USER=flux -e POSTGRES_DB=flux \
	-e PGDATA=/pg/data --tmpfs /pg \
	"$pg_image" -c fsync=off >/dev/null

docker run -d --rm --name "$minio" -p "127.0.0.1:$minio_port:9000" \
	-e MINIO_ROOT_USER=flux -e MINIO_ROOT_PASSWORD=flux-secret-key \
	--tmpfs /data:mode=1777 "$minio_image" server /data >/dev/null

# Over TCP, since the server that initializes the database listens on a socket only.
for i in $(seq 60); do
	docker exec "$name" pg_isready -q -h 127.0.0.1 -U flux && break
	[ "$i" = 60 ] && { echo "PostgreSQL did not start" >&2; docker logs "$name" >&2; exit 1; }
	sleep 0.5
done

export FLUX_TEST_DATABASE_URL="postgres://flux:flux@127.0.0.1:$port/flux?sslmode=disable&pool_max_conns=20"

export FLUX_TEST_S3_URL="http://127.0.0.1:$minio_port/flux"
for i in $(seq 60); do
	curl -fsS -o /dev/null -X PUT --aws-sigv4 aws:amz:us-east-1:s3 -u flux:flux-secret-key "$FLUX_TEST_S3_URL" 2>/dev/null && break
	[ "$i" = 60 ] && { echo "MinIO did not start" >&2; docker logs "$minio" >&2; exit 1; }
	sleep 0.5
done
docker exec "$name" postgres --version
[ $# -gt 0 ] || set -- ./...
go test -race -count=1 "$@"
