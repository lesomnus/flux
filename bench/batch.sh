#!/usr/bin/env bash
# What PostgreSQL alone could do with the schema of this checkout, without the
# server: sends one by one against sends of a room put together in one statement,
# and what each index and the wait for the disk cost. It bounds what a change of the
# server can win before anybody writes it.
#
#   bench/batch.sh        prints a table; SECONDS_EACH=5, REPEAT=3
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
port=${PG_PORT:-55492} secs=${SECONDS_EACH:-5} repeat=${REPEAT:-3}
c=$(docker run -d --init --name "flux-bench-batch-$port" --network host --shm-size 1g \
	-e POSTGRES_USER=flux -e POSTGRES_PASSWORD=flux -e POSTGRES_DB=flux \
	postgres:17-alpine -c listen_addresses=127.0.0.1 -c "port=$port" -c shared_buffers=2GB -c max_wal_size=8GB)
trap 'docker rm -fv "$c" >/dev/null 2>&1' EXIT
for _ in $(seq 120); do docker exec "$c" pg_isready -q -h 127.0.0.1 -p "$port" -U flux && break; sleep 0.5; done
sql() { docker exec -i "$c" psql -h 127.0.0.1 -p "$port" -U flux -d flux -qAt "$@"; }
cat "$here"/../msg/store/migrations/*.sql | sql -v ON_ERROR_STOP=1
sql -c "INSERT INTO rooms (tenant, board, key) SELECT 't', 'b', g::text FROM generate_series(1, 100) g"
# A log that is there already, of 100,000 writers, so that the indexes are not all in
# one page. They stay in memory: 1,000,000 events are some 600 MB.
sql -c "INSERT INTO events (room_id, seq, id, type, ts, sender_id, sender_kind, sender_name, body, size)
	SELECT 1 + g % 100, 1 + g / 100, gen_random_uuid(), 'm.message', now() - (1000000 - g) * interval '1 s',
		'p_' || left(md5((random() * 100000)::int::text), 26), 'anon', 'anon-7f3a', repeat('lorem ipsum ', 10), 120
	FROM generate_series(0, 999999) g" -c "UPDATE rooms SET head_seq = 10000"
sql -c "VACUUM ANALYZE" -c "CHECKPOINT"

# The statement of msg/store/append.go, for :n events at once.
docker exec -i "$c" sh -c 'cat >/tmp/send.sql' <<'EOF2'
\set room random(1, :rooms)
WITH head AS (
	UPDATE rooms SET head_seq = head_seq + :n, bytes = bytes + 120 * :n, updated_at = now()
	WHERE id = :room RETURNING head_seq
)
INSERT INTO events (room_id, seq, id, type, ts, sender_id, sender_kind, sender_name, body, size)
SELECT :room, head.head_seq - :n + g, gen_random_uuid(), 'm.message', clock_timestamp(),
	'p_' || left(md5((random() * 100000)::int::text), 26), 'anon', 'anon-7f3a', repeat('lorem ipsum ', 10), 120
FROM head, generate_series(1, :n) g
RETURNING seq, ts;
EOF2

# tps CLIENTS ROOMS N: the median of transactions per second
tps() {
	for _ in $(seq "$repeat"); do
		docker exec "$c" pgbench -h 127.0.0.1 -p "$port" -U flux -n -M prepared -c "$1" -j 2 -T "$secs" \
			-D "rooms=$2" -D "n=$3" -f /tmp/send.sql flux 2>/dev/null | sed -n 's/^tps = \([0-9.]*\).*/\1/p'
	done | sort -n | sed -n "$(((repeat + 1) / 2))p"
}
row() { # NAME CLIENTS ROOMS N
	local t before after
	sql -c CHECKPOINT
	before=$(sql -F ' ' -c "SELECT pg_current_wal_lsn() - '0/0', (SELECT sum(head_seq) FROM rooms)")
	t=$(tps "$2" "$3" "$4")
	after=$(sql -F ' ' -c "SELECT pg_current_wal_lsn() - '0/0', (SELECT sum(head_seq) FROM rooms)")
	echo "$before $after" | awk -v name="$1" -v c="$2" -v r="$3" -v n="$4" -v t="$t" \
		'{ printf "| %s | %d | %d | %d | %.0f | %.0f | %.0f |\n", name, c, r, n, t, t * n, ($3 - $1) / ($4 - $2) }'
}

echo "| | connections | rooms | events in one commit | commits/s | events/s | WAL bytes per event |"
echo "| --- | ---: | ---: | ---: | ---: | ---: | ---: |"
row "as it is" 1 1 1
row "as it is" 20 1 1
row "as it is" 20 100 1
for n in 4 16 64; do row "a room's sends put together" 1 1 "$n"; done
row "several rooms, each put together" 8 100 16
sql -c "ALTER SYSTEM SET synchronous_commit = off" -c "SELECT pg_reload_conf()" >/dev/null
row "synchronous_commit = off" 1 1 1
row "synchronous_commit = off" 20 1 1
row "synchronous_commit = off" 20 100 1
sql -c "ALTER SYSTEM RESET synchronous_commit" -c "SELECT pg_reload_conf()" >/dev/null
sql -c "DROP INDEX events_sender"
row "without events_sender" 20 100 1
row "without events_sender, put together" 8 100 16
sql -c "DROP INDEX events_top_score"
row "nor events_top_score" 20 100 1
row "nor events_top_score, put together" 8 100 16
sql -c "DROP INDEX events_top_level"
row "nor events_top_level" 20 100 1
row "nor events_top_level, put together" 8 100 16
