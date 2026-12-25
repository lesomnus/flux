# The message server

`cmd/flux` is one binary: the HTTP API and the WebSocket of
[protocol.md](protocol.md) over PostgreSQL. What it does not promise is in
[limits.md](limits.md).

## Run it

```sh
docker compose -f deploy/compose.yaml up --build   # FLUX_PORT=9000 for another port
```

serves `http://localhost:8080` with the boards of
[`deploy/directory.example.yaml`](../deploy/directory.example.yaml): `demo`
(comments), `demo-chat` (chat) and `demo-news` (announcements). Then:

```sh
U=http://localhost:8080
T=$(curl -s $U/v1/session -d '{"board":"demo","seed":"me"}' | jq -r .token)
curl -s $U/v1/boards/demo/rooms/post-1/events -H "Authorization: Bearer $T" \
  -d '{"id":"0199c3f4-0000-7000-8000-000000000001","type":"m.message","body":"hello"}'
curl -s $U/v1/boards/demo/rooms/post-1/events
```

Without Docker, give `go run ./cmd/flux serve` a database, a directory file and a
secret. The schema is created and updated at start.

## Settings

Each is a flag of `flux serve` or a variable; the flag wins. Give secrets by
variable, since flags show in the process list.

| variable | flag | default | |
| --- | --- | --- | --- |
| `FLUX_DATABASE_URL` | `-database-url` | required | PostgreSQL URL. `pool_max_conns` in it sizes the pool; pgx's default is the number of CPUs, at least 4 |
| `FLUX_DIRECTORY_FILE` | `-directory-file` | required | tenants, keys and boards, below |
| `FLUX_SESSION_SECRETS` | `-session-secrets` | required | `kid:secret[,kid:secret...]`, 32 bytes or more each. Every server of a deployment has the same |
| `FLUX_LISTEN` | `-listen` | `:8080` | |
| `FLUX_SESSION_TTL` | `-session-ttl` | `1h` | |
| `FLUX_DIRECTORY_INTERVAL` | `-directory-interval` | `5s` | how often the file is read again |
| `FLUX_PRESENCE_INTERVAL` | `-presence-interval` | `10s` | |
| `FLUX_SHUTDOWN_GRACE` | `-shutdown-grace` | `10s` | what open sockets and requests get after SIGTERM |
| `FLUX_LOG_LEVEL` | `-log-level` | `info` | `debug` logs every request |
| `FLUX_LOG_FORMAT` | `-log-format` | `text` | or `json` |

To replace a session secret: put the new one last on every server, then first, and
drop the old one after a session's life.

`GET /healthz` answers 200 while the database does, so it is a readiness check:
restarting flux does not bring a database back.

Run one process for now. The bus that joins several is within the process; a second
one would store and list everything right, but its sockets would hear nothing of
what the first one takes in until they fill the gap.

## The directory file

```yaml
tenants:
  - id: acme
    secret: "..."            # 16 bytes or more. Anonymous participants are derived
                             # from it: change it and everybody is somebody new
    keys:                    # what the site signs user tokens with
      - kid: acme-2026       # unique in the file; goes in the token's header
        alg: EdDSA           # EdDSA, ES256, RS256 or HS256
        public_key: |        # PEM, "PUBLIC KEY"
          -----BEGIN PUBLIC KEY-----
          ...
        # or jwk: { kty: OKP, crv: Ed25519, x: "..." }
        # or, for HS256, secret: "32 bytes or more"
    staff:                   # who may use /v1/admin for this tenant
      - name: console        # unique in the tenant; what the staff log shows
        role: admin          # or moderator
        token: "..."         # 32 bytes or more: openssl rand -hex 32
        # or token_sha256: "...", so that the file does not have the token itself
operators:                   # who may use it for every tenant
  - name: ops
    token: "..."             # or token_sha256
boards:
  - id: acme-blog
    tenant: acme
    preset: comments         # or chat
    anonymity: board         # tenant, board, session or off
    public_read: false       # reading without a session
    write: anyone            # anyone, users or writers
    react: anyone
    origins: []              # https://example.com, exactly; empty is any
    retention: { max_age: 720h, max_events: 100000, max_bytes: 0 } # 0 is no bound
    features: { typing: true, presence: true } # follow the preset when left out
```

What is shown for `boards` are the defaults, except for retention, which is
unbounded by default and **not applied yet**. An unknown field or a bad value is an
error: at start flux refuses to run, and later it keeps what it had and logs it.

## Administration

`/v1/admin` is section 9 of the protocol. It has no settings of its own: the
credentials are the `staff` and `operators` of the directory file, and without any
nobody gets in. They are read again with the file, so one that is taken out stops
working within `FLUX_DIRECTORY_INTERVAL`. To make the digest of a token:

```sh
printf %s "$TOKEN" | sha256sum
```

With the example directory:

```sh
A="Authorization: Bearer only-for-development-demo-admin-token"
curl -s $U/v1/admin/boards/demo/rooms -H "$A"
curl -s -X PATCH $U/v1/admin/boards/demo/rooms/notice -H "$A" -d '{"write":"writers"}'
curl -s $U/v1/admin/stats -H "Authorization: Bearer only-for-development-operator-token"
```

`/v1/admin` is served on the same port as the rest. Where it is not for the internet,
block the path in the proxy in front.

The version in the stats is the commit, or what the build was given:
`docker build --build-arg VERSION=v1.2.3 .`

## How it is put together

| package | |
| --- | --- |
| `msg/directory` | what the control plane decides, behind an interface. "Not found" and "unavailable" are different errors: the first is a 404, the second a 503 |
| `msg/admin` | whose a credential of the administration API is, behind an interface; the directory file implements it |
| `msg/session` | seeds and user tokens in, session tokens (HS256 JWT) out |
| `msg/store` | rooms and logs. A send is one statement that moves the room's head and inserts under the row's lock; what it does to a target's summary goes in the same pipelined batch, which is one transaction |
| `msg/bus` | one subject per room, at most once |
| `msg/api` | the protocol. `send.go` is the one way in for events, `hub.go` the sockets of this process by room, `admin*.go` section 9, and `standing.go` what bans and grants do to everybody else |

What staff change is remembered by the servers that send for a participant or to a room.
Every server listens to one more subject of the bus, `flux.control`, on which the one
that made a change says what to forget and whose sockets to close.

Usage per day is counted in memory and added to `usage_days` every 10 s, so a send
writes no counter that others wait for. `usage_active` has who was counted today, and
is emptied after two days.

An original text stays in its row when the message is edited, and nobody can read
it over the protocol. A redaction erases it, and its edits.

## Tests

`scripts/test.sh` starts a PostgreSQL in Docker (`flux-msg-test-pg`, port 55471; set
`FLUX_TEST_PG_NAME` and `FLUX_TEST_PG_PORT` to change them), runs everything with the
race detector and removes it. Plain `go test ./...` skips what needs a database.
