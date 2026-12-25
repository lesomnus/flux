#!/usr/bin/env bash
# Builds the server of this checkout, runs it against a PostgreSQL of its own in
# Docker, and puts the standard suite on it.
#
#   bench/run.sh                 all of it, into bench/results/<date>-<commit>/
#   bench/run.sh send fanout     the runs whose label has one of the words in it
#
#   REPEAT=3        how often each run is made; the table has the medians
#   DURATION=10s    what each run measures, after a warm-up of 2 s
#   PROFILE=1       one more pass, kept out of the medians, that also writes what
#                   PostgreSQL ran and waited for, and a CPU profile of the server
#                   when PERF names a `perf` that may be used without root
#   QUIET=60        seconds a run may be put off while the machine is busy
#   SERVER_SRC=     another checkout to build the server from, to compare with
#   OUT=            another directory for the results
#   PG_ARGS=        more settings of PostgreSQL, e.g. "-c synchronous_commit=off"
#   POOL=20         pool_max_conns of the server
#   PG_PORT, PORT   55491 and 18491
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
src=$(cd "${SERVER_SRC:-$here/..}" && pwd)

repeat=${REPEAT:-3} duration=${DURATION:-10s} pool=${POOL:-20}
port=${PORT:-18491} pg_port=${PG_PORT:-55491} pg_name=flux-bench-pg-${PG_PORT:-55491}
commit=$(git -C "$src" rev-parse --short HEAD)
out=${OUT:-$here/results/$(date -u +%Y-%m-%d)-$commit}
words=("$@")

tmp=$(mktemp -d)
server_pid='' sampler='' created=''
cleanup() {
	[ -z "$sampler" ] || kill "$sampler" 2>/dev/null || true
	[ -z "$server_pid" ] || { kill "$server_pid" 2>/dev/null || true; wait "$server_pid" 2>/dev/null || true; }
	[ -z "$created" ] || docker rm -fv "$created" >/dev/null 2>&1 || true
	rm -rf "$tmp"
}
trap cleanup EXIT

mkdir -p "$out"
ulimit -n "$(ulimit -Hn)"
(cd "$src" && go build -trimpath -o "$tmp/flux" ./cmd/flux)
(cd "$here" && go build -o "$tmp/fluxbench" .)

# Durability is PostgreSQL's default: fsync, full_page_writes and synchronous_commit
# are on. The host's network, so that Docker's proxy is not in the way. The data is
# in a volume, which is on the disk of the machine.
pg_settings=(
	-c listen_addresses=127.0.0.1 -c "port=$pg_port"
	-c shared_buffers=2GB -c effective_cache_size=16GB -c max_wal_size=8GB -c max_connections=200
	-c shared_preload_libraries=pg_stat_statements -c track_io_timing=on -c track_wal_io_timing=on
)
# shellcheck disable=SC2206
pg_settings+=(${PG_ARGS:-})
# --init, or PostgreSQL is the parent of what `docker exec` leaves behind and takes
# the end of that for a crash of its own.
created=$(docker run -d --init --name "$pg_name" --network host --shm-size 1g \
	-e POSTGRES_USER=flux -e POSTGRES_PASSWORD=flux -e POSTGRES_DB=flux \
	postgres:17-alpine "${pg_settings[@]}")
sql() { docker exec -i "$created" psql -h 127.0.0.1 -p "$pg_port" -U flux -d flux -qAt "$@"; }
for i in $(seq 120); do
	docker exec "$created" pg_isready -q -h 127.0.0.1 -p "$pg_port" -U flux && break
	[ "$i" = 120 ] && { docker logs "$created" >&2; exit 1; }
	sleep 0.5
done
sql -c 'CREATE EXTENSION pg_stat_statements'

start_server() {
	if [ -n "$server_pid" ]; then
		kill "$server_pid"
		wait "$server_pid" 2>/dev/null || true
	fi
	FLUX_DATABASE_URL="postgres://flux:flux@127.0.0.1:$pg_port/flux?sslmode=disable&pool_max_conns=$pool" \
		FLUX_DIRECTORY_FILE="$here/directory.yaml" \
		FLUX_SESSION_SECRETS=bench:only-for-the-bench-0123456789abcdef \
		FLUX_LISTEN="127.0.0.1:$port" \
		"$tmp/flux" serve 2>>"$out/server.log" &
	server_pid=$!
	for i in $(seq 100); do
		curl -fs "http://127.0.0.1:$port/healthz" >/dev/null && return
		sleep 0.1
	done
	echo "the server did not start; see $out/server.log" >&2
	exit 1
}

{
	echo "date: $(date -u +%FT%TZ)"
	echo "server: $(git -C "$src" log -1 --format='%h %s') $(git -C "$src" diff --quiet HEAD -- msg cmd go.mod || echo '(with uncommitted changes)')"
	echo "machine: $(nproc) x $(lscpu | sed -n 's/^Model name: *//p' | head -1), $(uname -srm), $(free -g | awk '/^Mem/{print $2}') GiB"
	echo "go: $(cd "$here" && go version)"
	echo "load before: $(cut -d' ' -f1-3 /proc/loadavg)"
	echo "repeat: $repeat, duration: $duration, pool_max_conns: $pool"
	sql -F ' = ' -c "SELECT name, current_setting(name) FROM pg_settings WHERE name = 'server_version'
		OR name IN ('fsync','synchronous_commit','full_page_writes','wal_sync_method','commit_delay','wal_buffers')
		OR source = 'command line' ORDER BY 1"
} >"$out/environment.txt"

# wait_quiet gives what else runs on the machine a while to finish. The results say
# how much of it was left.
wait_quiet() {
	local i a b
	for ((i = 0; i < ${QUIET:-60}; i += 2)); do
		a=$(awk '/^cpu /{print $5 + $6}' /proc/stat)
		sleep 2
		b=$(awk '/^cpu /{print $5 + $6}' /proc/stat)
		[ $(((b - a) / 200)) -lt $(($(nproc) - 2)) ] || return 0
	done
}

# run LABEL SCENARIO FLAGS...
run() {
	local label=$1 scenario=$2
	shift 2
	if [ ${#words[@]} -gt 0 ]; then
		local w hit=''
		for w in "${words[@]}"; do [[ $label == *"$w"* ]] && hit=1; done
		[ -n "$hit" ] || return 0
	fi
	if [ "$scenario" = connect ]; then start_server; fi # its memory is what is measured
	local dir=$out
	if [ "$pass" = profile ]; then
		dir=$out/profile
		mkdir -p "$dir"
	fi
	local order
	seq_no=$((seq_no + 1))
	order=$(printf '%02d' "$seq_no")
	wait_quiet
	local cmd=("$tmp/fluxbench" "$scenario" -url "http://127.0.0.1:$port" -label "$label" -duration "$duration"
		-server-pid "$server_pid" -pg-container "$created" -out "$dir/$order-$label-$pass.json" "$@")
	if [ "$pass" = profile ]; then
		rm -f "$tmp/mark"
		"${cmd[@]}" -mark "$tmp/mark" 2>"$tmp/line" &
		local bench=$! perf=''
		while [ ! -e "$tmp/mark" ] && kill -0 "$bench" 2>/dev/null; do sleep 0.1; done
		sql -c "SELECT pg_stat_statements_reset(), pg_stat_reset_shared('wal')" >/dev/null
		echo "SELECT wait_event_type, wait_event, left(regexp_replace(query, '\s+', ' ', 'g'), 60)
			FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() AND state <> 'idle' \watch i=0.05" |
			docker exec -i -e PGAPPNAME=sampler "$created" psql -h 127.0.0.1 -p "$pg_port" -U flux -d flux -qAt >"$tmp/waits" 2>/dev/null &
		sampler=$!
		if [ -n "${PERF:-}" ]; then
			"$PERF" record -q -g -F 499 -e cpu-clock:u -p "$server_pid" -o "$tmp/perf.data" -- sleep 600 2>/dev/null &
			perf=$!
		fi
		wait "$bench" || echo "$label failed" >&2
		cat "$tmp/line" >&2
		if [ -n "${PERF:-}" ]; then
			kill -INT "$perf" 2>/dev/null || true
			wait "$perf" 2>/dev/null || true
			"$PERF" report -i "$tmp/perf.data" --no-children --stdio -g none --percent-limit 0.5 2>/dev/null |
				grep -v '^#' | grep . | cut -c1-140 | sed 's/ *$//' >"$dir/$label.cpu-self.txt" || true
			"$PERF" report -i "$tmp/perf.data" --children --stdio -g none --percent-limit 1 2>/dev/null |
				grep -v '^#' | grep . | cut -c1-140 | sed 's/ *$//' >"$dir/$label.cpu-with-children.txt" || true
			rm -f "$tmp/perf.data"
		fi
		sql -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'sampler'" >/dev/null
		wait "$sampler" 2>/dev/null || true
		sampler=''
		{
			echo "== statements, by total time"
			docker exec "$created" psql -h 127.0.0.1 -p "$pg_port" -U flux -d flux -c "
				SELECT calls, round(total_exec_time) AS total_ms, round(mean_exec_time::numeric, 3) AS mean_ms,
					round(max_exec_time::numeric, 1) AS max_ms, round(rows / calls::numeric, 1) AS rows,
					shared_blks_hit / calls AS hit, wal_bytes / calls AS wal_bytes, wal_fpi AS fpi,
					left(regexp_replace(query, '\s+', ' ', 'g'), 90) AS query
				FROM pg_stat_statements WHERE query !~ 'pg_stat|generic' AND calls > 5 ORDER BY total_exec_time DESC LIMIT 12"
			echo "== WAL"
			docker exec "$created" psql -h 127.0.0.1 -p "$pg_port" -U flux -d flux -x -c 'SELECT * FROM pg_stat_wal'
			echo "== what backends that were not idle waited for, sampled every 50 ms"
			sort "$tmp/waits" | uniq -c | sort -rn | head -20
		} >"$dir/$label.postgres.txt"
	else
		"${cmd[@]}" || echo "$label failed" >&2
	fi
}

suite() {
	seq_no=0
	run session session -concurrency 32
	run send-http-hot send-http -rooms 1 -concurrency 32
	run send-http-100 send-http -rooms 100 -concurrency 32
	run send-ws-hot send-ws -rooms 1 -concurrency 32
	run send-ws-100 send-ws -rooms 100 -concurrency 32
	run send-ws-100-c128 send-ws -rooms 100 -concurrency 128
	run send-ws-single send-ws -rooms 1 -concurrency 1
	run send-ws-rate200 send-ws -rooms 100 -concurrency 64 -rate 200
	run fanout-100x50 fanout -subscribers 100 -senders 5 -rate 50
	run fanout-1000x20 fanout -subscribers 1000 -senders 5 -rate 20
	run fanout-1000x100 fanout -subscribers 1000 -senders 20 -rate 100
	run many-rooms many-rooms -subscribers 2000 -subs 3 -rooms 2000 -senders 50 -rate 200
	run read-messages read -view messages -concurrency 32
	run read-messages-auth read -view messages -concurrency 32 -auth
	run read-top read -view messages -order top -concurrency 32
	run read-log read -view log -concurrency 32
	run read-log-auth read -view log -concurrency 32 -auth
	run read-rate200 read -view messages -concurrency 64 -rate 200
	run read-rate200-beside-hot read -view messages -concurrency 64 -rate 200 -hot-senders 64
	run mixed-rate500 mixed -concurrency 64 -rate 500
	run mixed-max mixed -concurrency 32
	run connect-10000 connect -connections 10000 -subs 3 -rooms 1000
}

start_server
for pass in $(seq "$repeat"); do
	echo "== pass $pass of $repeat"
	suite
done
if [ "${PROFILE:-}" = 1 ]; then
	echo "== profile"
	pass=profile
	suite
fi
echo "load after: $(cut -d' ' -f1-3 /proc/loadavg)" >>"$out/environment.txt"
"$tmp/fluxbench" summary "$out" >"$out/summary.md"
[ -s "$out/server.log" ] && grep -vc 'level=INFO' "$out/server.log" | sed 's/^/lines of the server log that are not INFO: /'
cat "$out/summary.md"
echo "in $out"
