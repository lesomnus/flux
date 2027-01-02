# The message server

`cmd/flux` is one binary: the HTTP API and the WebSocket of
[protocol.md](protocol.md) over PostgreSQL. What it does not promise is in
[limits.md](limits.md), and what to see to before anybody uses it in
[security.md](security.md#before-anybody-uses-it).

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

With the control plane, and NATS, see [the whole product](#the-whole-product) below.

Without Docker, give `go run ./cmd/flux serve` a database, a directory file and a
secret. The schema is created and updated at start.

## Settings

Each is a flag of `flux serve` or a variable; the flag wins. Give secrets by
variable, since flags show in the process list.

| variable | flag | default | |
| --- | --- | --- | --- |
| `FLUX_DATABASE_URL` | `-database-url` | required | PostgreSQL URL. `pool_max_conns` in it sizes the pool, 20 when it does not say. A busy room takes one connection, however many send there. The files it names for TLS, `sslrootcert` among them, are read again for each connection that is opened: [limits.md](limits.md) |
| `FLUX_DIRECTORY` | `-directory` | `file` | or `remote`, for a control plane, below |
| `FLUX_DIRECTORY_FILE` | `-directory-file` | with `file` | tenants, keys and boards, below |
| `FLUX_DIRECTORY_URL` | `-directory-url` | with `remote` | the control plane's directory listener, `http://control:18081` |
| `FLUX_DIRECTORY_TOKEN` | `-directory-token` | with `remote` | one of its `directory.tokens` |
| `FLUX_DIRECTORY_KEEP` | `-directory-keep` | `false` | with `remote`: keep in the database what the control plane says, encrypted, for servers that start while it is away |
| `FLUX_DIRECTORY_STALE` | `-directory-stale` | `24h` | how long to go on with what is known while the control plane is away |
| `FLUX_SESSION_SECRETS` | `-session-secrets` | required | `kid:secret[,kid:secret...]`, 32 bytes or more each. Every server of a deployment has the same |
| `FLUX_LISTEN` | `-listen` | `:8080` | |
| `FLUX_DEBUG_LISTEN` | `-debug-listen` | none | `127.0.0.1:6060` serves metrics and profiles there, below |
| `FLUX_METRICS_LISTEN` | `-metrics-listen` | none | `:9464` serves `/metrics` there and nothing else, for a Prometheus on another machine |
| `FLUX_SESSION_TTL` | `-session-ttl` | `1h` | |
| `FLUX_DIRECTORY_INTERVAL` | `-directory-interval` | `5s` | how often the file is read again, or the control plane asked what changed |
| `FLUX_PRESENCE_INTERVAL` | `-presence-interval` | `10s` | |
| `FLUX_SHUTDOWN_DELAY` | `-shutdown-delay` | `0s` | after SIGTERM, how long to serve on while `/healthz` says 503, for a balancer to notice |
| `FLUX_SHUTDOWN_GRACE` | `-shutdown-grace` | `10s` | what open sockets and requests get after that. Sockets are closed 2000 a second, so a server with 20,000 needs more |
| `FLUX_SWEEP` | `-sweep` | `true` | apply the retention of boards, below |
| `FLUX_SWEEP_INTERVAL` | `-sweep-interval` | `30s` | |
| `FLUX_SWEEP_ROOMS` | `-sweep-rooms` | `5000` | how many rooms a sweep looks at |
| `FLUX_SWEEP_BATCH` | `-sweep-batch` | `1000` | about how many events go in one transaction, while which the room takes no sends |
| `FLUX_ROLLUP_INTERVAL` | `-rollup-interval` | `1m` | how often the [analytics](analytics.md) are filled in. `0` leaves it to `flux rollup`, and samples no sockets |
| `FLUX_RATE_SESSIONS` | `-rate-sessions` | `300/m:100` | sessions opened per client address |
| `FLUX_RATE_SOCKETS` | `-rate-sockets` | `300/m:100` | sockets opened per client address |
| `FLUX_RATE_TYPING` | `-rate-typing` | `2/s:10` | typing signals per socket |
| `FLUX_RATE_SEARCHES` | `-rate-searches` | `60/m:20` | searches per participant, or per client address without one |
| `FLUX_CLIENT_IP_HEADER` | `-client-ip-header` | none | where the proxy in front tells the client's address, below |
| `FLUX_BUS` | `-bus` | `local` | `nats` when there is more than one server, below |
| `FLUX_NATS_URL` | `-nats-url` | with `nats` | `nats://user:password@host:4222` or `tls://...`; several with commas between |
| `FLUX_NATS_CREDS` | `-nats-creds` | none | path of a NATS credentials file |
| `FLUX_WEBHOOKS_PRIVATE` | `-webhooks-private` | `false` | let webhooks go to `http` and to private addresses. For development only |
| `FLUX_WEBHOOKS_ALLOW` | `-webhooks-allow` | none | `10.0.12.7/32,10.43.0.0/16`: ranges of private addresses that webhooks, hooks and captchas may go to as well, below |
| `FLUX_PUSH_CONTACT` | `-push-contact` | none | `mailto:ops@example.com` or an `https:` URL that push services can complain to. Nothing is pushed without it |
| `FLUX_PUSH_HOSTS` | `-push-hosts` | those of Chrome, Edge, Firefox and Safari | `push.example.com,*.example.net`: the push services that browsers may register, in place of the usual. `*` is any |
| `FLUX_PUSH_PRIVATE` | `-push-private` | `false` | let push messages go to `http` and to private addresses. For development only |
| `FLUX_FILES`, `FLUX_FILES_...` | `-files` | none | where files of messages are kept, see [files.md](files.md) |
| `FLUX_PREVIEWS` | `-previews` | `true` | look at the pages that messages link to, for boards that want it, see [content.md](content.md#previews) |
| `FLUX_PREVIEWS_URL` | `-previews-url` | that of files | where browsers reach flux for the images of previews, for boards that have them come through flux. Without either there are none |
| `FLUX_LOG_LEVEL` | `-log-level` | `info` | `debug` logs every request |
| `FLUX_LOG_FORMAT` | `-log-format` | `text` | or `json` |

To replace a session secret: put the new one last on every server, then first, and
drop the old one after a session's life.

`GET /healthz` answers 200 while the database does, so it is a readiness check:
restarting flux does not bring a database back. `GET /livez` answers 200 while the
process does, and asks nobody: use that one for restarts. Without NATS `/healthz` still
answers 200, with `"bus": "away"` in it: such a server does most of its work, and likely none
of the others has NATS either. Neither looks at the control plane.

On SIGTERM a server first goes on for `FLUX_SHUTDOWN_DELAY`, saying 503 on `/healthz` alone.
Then it takes nothing new, finishes the requests under way, tells each socket
`bye: shutdown`, and is gone within `FLUX_SHUTDOWN_GRACE`. A send that was under way on a
socket is stored and gets its `ack` before the `bye`; what comes after is not taken. Past the
grace an `ack` may not get out, and a client sends the same `id` again, as after any lost
connection. A second signal does not hurry it; SIGKILL does.

## Several servers

Servers that share a database, a directory and session secrets are one deployment,
and a client may be connected to any of them; no stickiness is needed. For the
sockets of one to hear what another takes in, give all of them `FLUX_BUS=nats` and
the same `FLUX_NATS_URL`. With the default, `local`, a second server stores and lists
everything right, but its sockets hear nothing of the first one's events until they
fill the gap.

NATS Core is enough: flux keeps nothing in it and does not use JetStream. A server
subscribes to `flux.<tenant>.<board>.<room>` for the rooms it has sockets for, and to
`flux.gap`, `flux.control`, on which servers tell each other what staff changed, and
`flux.people`, which has what is for the sockets of a participant wherever they are, and
`flux.present`, on which a server asks who is in a room before it notifies them.
Whoever may publish on those subjects can put anything before the readers and close their
sockets, and names are not told apart by deployment, so give each deployment a NATS account or
server of its own.

flux starts and goes on without NATS: events are
stored, listed, and delivered to the sockets of the server that took them in. A NATS that
refuses the password is one that is not there: the log says why, and `flux_bus_connected`
is 0. A server that gets its connection, or gets it back, says so on `flux.gap`, and every server then tells its
sockets where their rooms are (the `sub` without a `ref` in the protocol), so that
clients read what they missed.

To try it, two servers behind a proxy that takes turns:

```sh
docker compose -f deploy/compose.yaml -f deploy/compose.nats.yaml up --build
```

`http://localhost:8080` is the proxy, and `:8081` and `:8082` are the servers
themselves. `docker compose -f deploy/compose.yaml -f deploy/compose.nats.yaml restart nats`
shows the rest.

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
        boards: [acme-*]     # the boards it signs users in to: ids, or how they begin and a *.
                             # Left out it is all of the tenant
    staff:                   # who may use /v1/admin for this tenant
      - name: console        # unique in the tenant; what the staff log shows
        role: admin          # or moderator
        token: "..."         # 32 bytes or more: openssl rand -hex 32
        # or token_sha256: "...", so that the file does not have the token itself
        boards: [acme-*]     # as those of a key: the boards it is for, and nothing of the whole tenant.
                             # Left out it is all of the tenant
operators:                   # who may use it for every tenant
  - name: ops
    token: "..."             # or token_sha256
boards:
  - id: acme-blog
    tenant: acme
    preset: comments         # or chat
    anonymity: board         # tenant, board, session or off
    public_read: false       # reading without a session
    user_ids: false          # whoever reads gets the `sub` of your users with what they write; see security.md
    write: anyone            # anyone, users or writers
    react: anyone
    pin: writers             # or moderators: who pins, of those who may write
    origins: []              # https://example.com, exactly; empty is any
    retention: { max_age: 720h, max_events: 100000, max_bytes: 0 } # 0 is no bound
    limits: { participant: "120/m:20", room: "6000/m:1000" } # events sent
    moderation:              # moderation.md says what comes of these
      mode: none             # hold_anonymous, hold_all or hold_links; rooms may differ
      reports: anyone        # users, or off
      hide_after: 0          # reports that hide a message until staff look; 0 is never
      max_links: 0           # links in a message; 0 is any number
      repeat: off            # "3/m:3": the same text 3 times a minute from one participant
    guard:                   # against abuse, all off by default; moderation.md again
      slow_mode: 0           # seconds between two messages of a participant in a room
      daily_messages: 0      # of a participant; 0 is any number
      newcomers: { minutes: 0, anonymous: false, links: reject, messages: allow } # or hold
      flood: { writers: 0, seconds: 60 } # hold a text that so many send to a room
      challenge: { kind: none } # { kind: pow, difficulty: 18 }, or
                             # { kind: captcha, provider: turnstile, site_key: "...", secret: "..." }
      hook: {}               # { url: "https://...", secret: "16 bytes or more", timeout_ms: 800, on_failure: allow }
    features:
      typing: true           # typing and presence follow the preset when left out
      presence: true
      room_list: false       # whoever reads the board may list all of its rooms
      search: false          # whoever reads the board may search it; costs disk, see search.md
      files: false           # messages may carry files; needs FLUX_FILES
      notifications: false   # participants may be told of what they miss
    presence: { list: off }  # who is here, by name: optional, where one may stay out, or required, where nobody may.
                             # It brings features.presence, the count, with it. protocol.md, "Who is here"
    files:                   # files.md says what comes of these
      max_bytes: 10485760    # of one file
      max_count: 10          # in one message
      types: ["image/*", "audio/*", "video/*", "application/pdf", "text/plain"]
      upload: users          # writers, or anyone: who, of those who may write
    access: open             # members: rooms are for their members unless they say. private-rooms.md
    member_rooms: { create: off, max: 20 } # who makes rooms for members: anyone, users or writers
    direct: { from: off, anonymous: false, max_people: 8, staff: reported } # direct messages: users, shared or staff
    render:                  # how messages are drawn; content.md says what comes of these
      format: markdown       # or plain: what clients take bodies for
      images: false          # markdown shows images by their URL
      previews: 0            # links of a message that are looked at, 5 at most
      preview_images: link   # proxy, or none
      polls: "off"           # anyone, users or writers: who may make one, of those who may write
      vote: users            # writers, or anyone: who, of those who may react
      reactions: []          # ["👍", ":*:"]: nothing else; empty is any
    notifications:           # notifications.md says what comes of these
      level: all             # off, mentions or all: for who did not choose
      auto_follow: false     # whoever writes in a room follows it
      window: 1m             # from the first message to the notification
      pause: 10m             # to the next one of a room that is not read
      daily: 20              # for each participant
      snippet: false         # the text and its sender go in push messages
      digest_hour: 0         # in UTC
```

`render` may be written `content`, its name before v0.1.0, until v0.2.0; a board with both is an error.

What is shown for `boards` are the defaults, except for retention, which is
unbounded by default. An unknown field or a bad value is an
error: at start flux refuses to run, and later it keeps what it had and logs it.
Any `secret` and `token` may be in a file of its own, which `secret_file` or `token_file` names.

## Managing boards in git

The directory file needs no secret in it, so it can be reviewed like any other configuration. In place
of each secret it may have the name of a file with it: `secret_file` for the `secret` of a tenant, a
key, a `challenge` and a `hook`, and `token_file` for the `token` of staff and operators. The name
is relative to the directory file, or a whole path, and line ends after the secret do not
count. Public keys are no secrets, and neither is the `token_sha256` of a random token.

It is one file and not a directory of them: all of a tenant is in one place, and
a pull request shows what changes. Here are two apps of one company, which is the tenant. Each has a key
of its own, and a staff token for its backend. **`boards` says which boards a key signs users in to, and which a staff
token administers**, so that neither app can let anybody in to those of the other, or read or change what is
there. Without it both are for all boards of the tenant, those of later too:

```yaml
# directory.yaml
tenants:
  - id: acme
    secret_file: acme-tenant           # openssl rand -hex 32, and then never changed
    keys:
      - kid: posts-2026
        alg: HS256
        secret_file: posts-signing     # the app has the same
        boards: [posts-*]              # those that begin with it
      - kid: helpdesk-2026
        alg: EdDSA
        public_key: |                  # the app alone has the other half
          -----BEGIN PUBLIC KEY-----
          MCowBQYDK2VwAyEAjMXmE/U4kE+lsF9kfW614KAvz4PP+ypryl+A8WFUvGg=
          -----END PUBLIC KEY-----
        boards: [helpdesk-chat]
    staff:
      - name: posts-backend            # with which the app says who is in a room
        role: admin
        token_file: posts-backend
        boards: [posts-*]
      - name: helpdesk-backend         # with which it writes messages of the site
        role: admin
        token_file: helpdesk-backend
        boards: [helpdesk-chat]
boards:
  # Comments below each post, for those whom the app let in.
  - id: posts-comments
    tenant: acme
    preset: comments
    access: members
    anonymity: "off"
    write: users
    react: users
    origins: ["https://posts.example.com"]
  - id: helpdesk-chat
    tenant: acme
    preset: chat
    anonymity: "off"
    write: users
    react: users
    origins: ["https://helpdesk.example.com"]
    features: { room_list: true, search: true }
    retention: { max_age: 8760h }
    guard:
      hook: { url: "https://helpdesk.example.com/flux/check", secret_file: helpdesk-hook }
```

Ids of boards are unique in the file, whichever tenant has them, so begin them with the name of the app. flux
does not ask for that; whoever reviews has to. Who is in a room of `posts-comments` is up to the app: it
adds them, or names the rooms in the user token ([private-rooms.md](private-rooms.md#which-way-in)).

What the apps of one tenant share, `boards` or not:

- **Users.** The same `sub` is the same person on the boards of both, so both have to take it from the same place.
  Whom somebody blocks, and a ban from the whole tenant, holds on the boards of both.
- **What is of the whole tenant** in the administration API: bans from all boards, webhooks for all boards, the list of participants,
  their purge, export and erasure, and the staff log. A staff token with `boards` is refused all of it, and has bans, roles, what waits
  for approval, reports, search and webhooks for each of its boards ([protocol.md](protocol.md#for-one-board)). Somebody with a
  token without `boards`, or an operator, has to do the rest for all apps, so keep such a token out of the apps. The emoji of the tenant are on the boards of all.

To let every signed-in user write, `write: users` does, as here: they need no role for it. Who has the role `writer` skips
moderation, slow mode and most of the guard, and may pin unless the board has `pin: moderators`.

Apps that must not share these are a tenant each. An entry of `boards` that no board has is no mistake to flux, and a key
that does not cover a board has its tokens refused there with `unauthenticated`. To a staff token such a board is `not_found`.
An app that needs no staff token is better off without; to let people in to rooms, `rooms` in the user token does.

With the [chart](deploy.md#kubernetes) the file is a ConfigMap, and its secrets are the keys of a Secret, which
are put beside it in `/etc/flux`. With kustomize, for one:

```yaml
# kustomization.yaml
namespace: flux
configMapGenerator:
  - name: flux-directory
    files: [directory.yaml]
    options: { disableNameSuffixHash: true } # or each change replaces the servers
resources:
  - secrets.yaml # the Secret flux-directory, with acme-tenant and the others, encrypted as you do
helmCharts:
  - name: flux
    repo: oci://ghcr.io/lesomnus/charts # without it: deploy/helm/flux, copied below `helmGlobals.chartHome`
    version: <version> # one after 0.1.0, which has no chart
    releaseName: flux
    namespace: flux
    valuesFile: values.yaml
```

```yaml
# of values.yaml
directory: { file: { configMap: flux-directory, existingSecret: flux-directory } }
```

- **A change needs no restart.** The kubelet brings it to the pods within a minute or two, and each server
  reads the file and those it names every `FLUX_DIRECTORY_INTERVAL` and compares what is in them.
- **A mistake changes nothing at first.** With an unknown field, a bad value, or a secret that is not
  there, all goes on as it was. The log says `directory file not reloaded` and why, at each try, and
  `flux_directory_age_seconds` grows, for which there is the alert `FluxDirectoryAway` after 5 minutes.
  **A server that starts meanwhile does not run**, so mend it soon. An update that is under way
  then stops, and the old servers go on.
- No command only checks a file. To see a mistake before it is merged, start a server with it.
- A board that is taken out is gone for its users at once, and what was written there stays in the database.
- What staff set over `/v1/admin` is not in the file: webhooks, blocklists, grants, bans, and a guard,
  which wins over that of the file.

## The control plane

With `FLUX_DIRECTORY=remote` tenants, boards and keys are those of the control plane
([control.md](control.md#the-directory)):

```sh
FLUX_DIRECTORY=remote FLUX_DIRECTORY_URL=http://control:18081 FLUX_DIRECTORY_TOKEN=... flux serve
```

`pin`, `user_ids` and `presence.list` (`presence_list` there) of a board and the `boards` of a key are set there as in the file, but that a key names
boards by their whole ids and not by a prefix with a `*`. A board's id is the UUID that the control plane shows. Each server remembers what it
used and asks every `FLUX_DIRECTORY_INTERVAL` what changed, so requests do not wait for
the control plane, and what was in use goes on for `FLUX_DIRECTORY_STALE` without it.
A server that starts meanwhile knows nothing, unless `FLUX_DIRECTORY_KEEP` is on: then every
answer of the control plane goes into the table `directory_answers` too, and a server that gets none
takes the one from there. Tenants' secrets are in them, so they are encrypted with
a key made of the first of `FLUX_SESSION_SECRETS`. It is off by default because it puts these
secrets into the backups of the message database, if only for who has that key.
[limits.md](limits.md) has the details, in the rows that begin with "control plane".

- A token that the control plane refuses keeps flux from starting. One that is away does
  not: flux starts, answers `unavailable`, and picks up when it is there.
- The answers have secrets in them. Use a private network or an `https` URL.
- `/v1/admin` takes the passes of `StaffService/Pass`. For a credential that works
  without the control plane, give a `FLUX_DIRECTORY_FILE` as well: of that only
  `operators` and `staff` count, and its boards and keys do not exist. An operator there
  sees every tenant. `boards` of such `staff` are ids of the control plane, UUIDs; a pass is always for
  the whole tenant.
- What a control plane does not know of a board, one of an earlier version, is the default:
  the rates above, no `room_list`, no `user_ids`, no list of who is here, no `moderation`, and no [private rooms](private-rooms.md);
  writers pin, and a key is for all boards of its tenant.
- A board there has its `features`, `files` and `search` among them, and the rules for its
  files, `maxBytes`, `maxCount`, `types` and `upload`, where what is absent is the
  default. Files take a store here as well, `FLUX_FILES`.
- A deployment that [bills its tenants](billing.md) grants each what it may do. What of it reaches this server is in the
  answers of the directory: `restricted`, with which a board takes no writes, `webhooks`, and
  `features` with what is not granted off. A control plane of before this says
  none of it, and nothing is restricted. The directory file has none of it.
- Where tenants are billed, the control plane asks this server for the usage of each tenant every few minutes, with a
  pass of its own that it signs. It needs `/v1/admin` here, over the network of the two.

### The whole product

```sh
docker compose -f deploy/compose.full.yaml up --build -d
```

runs PostgreSQL, NATS, roster with Hydra, the control plane and a message server that
asks it, all of it with secrets for development. The first build takes some minutes.
[control.md](control.md#running-it) says who may sign in at
`https://acme.flux.localhost:18443`; the message server is `http://localhost:8080`, or
`FLUX_PORT`. It takes the ports of `compose.control.yaml`, so run one of the two.

`deploy/check-full.sh` puts all of it up under a name of its own, makes a board as a
customer would, talks on it, moderates it with a pass, stops the control plane, and
takes everything down again.

## Administration

`/v1/admin` is section 9 of the protocol. It has no settings of its own: the
credentials are the passes of the control plane, if there is one, and the `staff` and
`operators` of the directory file. Without any nobody gets in. Those of the file are read again with it, so one that is taken out stops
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

## Metrics and profiles

With `FLUX_DEBUG_LISTEN=127.0.0.1:6060` flux serves, on that address alone,

```sh
curl -s localhost:6060/metrics
go tool pprof 'http://localhost:6060/debug/pprof/profile?seconds=30'
go tool pprof http://localhost:6060/debug/pprof/heap
```

Nobody is asked for a credential there, and a profile shows what is in memory. So it is
off unless set, and never on the port of the rest; flux logs a warning for an address that
is not loopback. In a container, `127.0.0.1` is the container's own.

Where Prometheus is on another machine, set `FLUX_METRICS_LISTEN=:9464` for it, which has
the metrics and no profiles. It asks for no credential either, so keep it inside. A
dashboard and alerts are in `deploy/`: [operations.md](operations.md#what-to-watch).

| metric | |
| --- | --- |
| `flux_http_requests_total{route,code}` | the route is the pattern, `GET /v1/boards/{board}/counts`, or `none` |
| `flux_send_seconds` | histogram: from a checked session to the event stored, HTTP and sockets alike |
| `flux_page_seconds` | histogram: to answer a `GET` of the events of a room |
| `flux_sends_total{result}` | `stored`, `held`, `duplicate`, or the code of the refusal |
| `flux_rate_limited_total{limit}` | `participant`, `room`, `sessions`, `sockets`, `typing`, `report`, `files`, `search`, `members`, `restricted` (a board that takes no writes for now, not a rate); `slow_mode` and `daily` are of a board's guard |
| `flux_searches_total{result}` | `found`, `nothing`, `left` when the client did not wait, or the code of the refusal: `unavailable` are those that took too long |
| `flux_search_seconds` | histogram: how long they took, those that were stopped included |
| `flux_search_filled_total` | messages of before that this server added to the search index |
| `flux_sockets`, `flux_subscriptions`, `flux_subscribed_rooms` | now |
| `flux_socket_byes_total{code}` | sockets that flux closed; `slow` are the clients that did not keep up |
| `flux_bus_publishes_total{kind}`, `flux_bus_publish_failures_total` | what this server told the others |
| `flux_bus_gaps_total` | occasions on which this server may have missed something: a lost connection, or a room that dropped payloads. Not how many payloads |
| `flux_bus_connected` | 1 while this server is connected to NATS. Absent with `FLUX_BUS=local` |
| `flux_held_total{cause}` | messages kept back: `policy`, `links`, `filter`, `newcomer`, `flood`, `hook`; hidden: `reports`; or shown to their sender alone: `shadow` |
| `flux_held_decided_total{result}` | `approved`, `rejected`, `withdrawn` by the sender, and `restored` after being hidden |
| `flux_filter_hits_total{action}` | sends that a blocklist had a say in: `reject`, `hold`, `mask`; one for each send, the strongest |
| `flux_reports_total` | reports made |
| `flux_hook_checks_total{result}` | messages that a board's hook was to look at: `allow`, `hold`, `reject`, `replace`, `failed`, or not asked: `busy`, `skipped` while it is down |
| `flux_hook_seconds` | histogram: how long hooks took, or were waited for |
| `flux_hooks_down` | hooks that this server does not ask for now, since they fail. Which: the log, and the tenant's staff log |
| `flux_challenges_total{result}` | `asked`, `proven`, `wrong`, and `unavailable` when a captcha service did not answer |
| `flux_member_changes_total{change}` | `created` rooms, `direct` conversations begun, participants that `joined` or `left`, `blocked`, `unblocked` |
| `flux_not_member_total` | calls and frames refused since the room is for its members |
| `flux_subscriptions_ended_total` | subscriptions that flux ended for the same reason |
| `flux_polls_total{what}` | `created`, `voted`, `closed` by somebody |
| `flux_system_messages_total` | messages that backends of sites posted |
| `flux_preview_pages_total{result}` | links looked at: `found`, `nothing`, `failed`, `remembered`, `blocked` by the words of the board, `delayed` for the sake of the host |
| `flux_preview_backlog`, `flux_preview_dropped_total` | messages whose links wait, in the whole deployment; and those that found no room there |
| `flux_preview_images_total{result}` | images through flux: `shown`, `failed`, `busy`, `refused` for a bad signature |
| `flux_sweep_expired_total` | messages redacted since their own time was over |
| `flux_files_removed_total{result}` | files removed from their store: `removed`, or `failed`, to be tried again |
| `flux_files_backlog` | files whose bytes are due to be removed, in the whole deployment. Every server says the same |
| `flux_search_backlog_boards` | boards whose search index is not filled in or erased yet, in the whole deployment |
| `flux_webhook_deliveries_total{outcome}` | attempts: `delivered`, `retry`, `failed` for good |
| `flux_webhook_backlog` | deliveries that wait in the whole deployment. Every server says the same, so do not add them up |
| `flux_webhooks_disabled_total` | webhooks turned off since they kept failing |
| `flux_notices_total{result}` | notices that were due: `sent`, `nothing` when all was read or gone, `present` when they were there, `capped` by the day, `off` or `banned` meanwhile |
| `flux_pushes_total{outcome}` | push messages: `delivered`, `retry`, `stale` when the message was removed meanwhile, `refused` for good, `gone` when the browser is |
| `flux_push_backlog` | push messages that wait in the whole deployment. Every server says the same |
| `flux_push_subscriptions_gone_total` | browsers forgotten since their push service did not know them |
| `flux_notice_rooms_dropped_total` | rooms whose messages were not looked at for notices, since too many waited |
| `flux_digests_total` | digests made |
| `flux_sweeps_total{result}`, `flux_sweep_{rooms,events,bytes,failed_rooms}_total` | retention, of the turns this server took |
| `flux_sweep_age_seconds` | since when every room was looked at by this server. Each has its own circle, so take the least of them |
| `flux_rollups_total{result}`, `flux_rollup_events_total`, `flux_rollup_missed_total` | the analytics: turns of this server at counting, what it counted, and what retention had removed before |
| `flux_rollup_age_seconds` | since when everything is counted for the analytics. Every server says the same |
| `flux_directory_age_seconds` | since the control plane last said what changed, or the directory file was last read and good |
| `flux_directory_lookups_total{kind,result}` | with a control plane: `hit`, `stale`, `miss` |
| `flux_directory_calls_total{method,result}` | calls to it |
| `flux_db_connections`, `_in_use`, `_max`, `flux_db_acquires_total`, `flux_db_acquire_waits_total`, `flux_db_acquire_seconds_total` | the pool. Waits that grow mean that it is too small |
| `go_goroutines`, `flux_go_*`, `process_cpu_seconds_total`, `process_start_time_seconds`, `flux_build_info` | the process |

No tenant, board or room is in a label: usage is in the [administration API](protocol.md#usage).

## Moderation and webhooks

[moderation.md](moderation.md) is for who runs a site. What matters to who runs flux:

- Blocklists and webhooks are in the database and managed over `/v1/admin`. Every server
  remembers them for 30 s, and forgets them at once when it hears over the bus of a change.
- Every server delivers webhooks. They take turns by row locks, and nothing needs to be
  set up. One that dies leaves what it was sending to the others, a minute later.
- Endpoints are chosen by customers, so flux connects only to addresses of the internet:
  it looks at the address after resolving the name, right before connecting, uses no
  proxy and follows no redirect. **An address of yours that is public but not meant for
  them is not protected by this**; let the firewall see to that.
- Hooks and the services of captchas, which boards choose in their guard, are reached in the same way,
  while the sender waits. What a board does against abuse may be set in the directory and, over it, by
  staff, in the table `board_guards`.
- **Apps on your own network** are reached with `FLUX_WEBHOOKS_ALLOW`, ranges of addresses with commas between
  (`webhooks.allow` in the chart). What counts is the address that is connected to, so names are not taken: whoever
  has a name could point it anywhere. It holds for every tenant, for all ports, and for everything else
  at these addresses, so name single ones where you can: `10.0.12.7/32`, that of the ingress, lets
  all names behind the ingress be reached, and the range of a cluster's services all of its services. Staff still
  have to give `https` URLs; the `hook` of a board in the directory file may be `http`. A private CA is believed
  when `SSL_CERT_DIR` or `SSL_CERT_FILE` names it.
- `FLUX_WEBHOOKS_PRIVATE=true` takes all of that away, and lets customers reach whatever
  flux can.

## Notifications

[notifications.md](notifications.md) is for who runs a site. To send push messages set
`FLUX_PUSH_CONTACT`; without it boards with the feature have the webhooks alone. No key has to be made: each
tenant gets a VAPID key when somebody first asks for it, which is in the table `vapid_keys`. **Losing it
ends every push subscription of the tenant**, so it belongs in the backup, and flux makes no new one
while there is a row.

- Every server looks for what is due once a second, and takes it by row locks. Nothing has to be set up.
- Outgoing connections to the push services have to be allowed: `fcm.googleapis.com`, `jmt17.google.com`,
  `*.push.services.mozilla.com`, `*.notify.windows.com` and `*.push.apple.com`, port 443. A browser gives the
  address, so flux takes no other, and looks at where the name leads as for webhooks. A browser with another
  service gets `invalid`; add its host to `FLUX_PUSH_HOSTS`, which has to name the usual ones then as well.

## Rates

A rate is written `120/m:20`: 120 a minute, of which 20 may come at once. The unit is
`s`, `m` or `h`; a burst left out is ten seconds' worth, at least 5; `off` is no
limit. Each server counts on its own and in memory, so N of them allow up to N times
as much, and a restart forgets. A load test needs all of them off, those of its
board included.

**Behind a proxy, set `FLUX_CLIENT_IP_HEADER`**, or everybody who comes through it
shares one address and its rate. flux logs a warning when it sees a request with
`X-Forwarded-For` and has no header set. Of a list in the header the last address is
taken, the one that the nearest proxy wrote; with two proxies in a row name a header
that the outer one sets and the inner one passes on (`CF-Connecting-IP`, say). Set it
only when the proxy overwrites or appends to the header and clients cannot reach flux
around it, since whoever writes the header chooses the address. IPv6 counts by /64.

Reads are not limited; a CDN or the proxy does that better.

## Retention

Every `FLUX_SWEEP_INTERVAL` one of the servers looks at the next `FLUX_SWEEP_ROOMS`
rooms, in a circle, and removes what is past the `retention` of their boards. A round
over 1,000,000 rooms takes 100 minutes with the defaults. One visit removes at most
100 batches from a room. The other servers find the sweep taken and skip their turn.
Each server has a circle of its own.

- The rooms of a board that is not in the directory are left as they are. What waits for staff
  there is dropped after an hour, by servers and not by `flux sweep`.
- `max_events` counts seqs, so reactions, edits and redactions as well as messages.
- `max_bytes` counts `body` and `content` as sent, the redacted and the replaced ones
  included. Rows and indexes come on top, a few hundred bytes for each event.
- PostgreSQL reuses the space but does not give it back to the disk.

```sh
flux sweep    # -database-url, -directory... and -sweep-batch, or their variables
```

does one round now, waiting for its turn, and prints what it removed by board. It
does not leave a room before it is within its limits. With `FLUX_SWEEP=false` on
the servers it can be run by cron instead. It brings the schema up to date like
`serve` does, so run the version that the servers run.

## Personal data, and tenants that leave

[The protocol](protocol.md#personal-data) has the calls with which a tenant's admin
exports or erases one participant and takes all of the tenant's data along, and with
which the operator removes a tenant. What erasing leaves behind is listed there; tell your
customers, and mind that **your backups keep what was erased** until they expire.

At a shell, with nothing but the database:

```sh
flux export -tenant acme > acme.ndjson             # -participant p_... or -user 42 for one
flux purge -tenant acme -confirm acme              # everything, for good, until it is done
```

Files are listed without links there, and only servers remove bytes: a purge leaves them to
those that run. An export is good when its last line is `{"kind":"end",...}`. In the staff log the first
is by `operator/cli`; a purge takes the staff log with it, so all there is of it is what
flux logs. Take the tenant out of the directory before purging, or people go on writing.
Like `flux sweep` both bring the schema up to date, so run the version that the servers run.

A purge empties every table that has a column `tenant`, and what refers to rooms and
webhooks. **A table that is added needs one of the two**, and something about a participant
needs a place in `Store.Erase` and `Store.ExportParticipant`. Files are the exception: they are
handed to `files.Cleaner`, which takes the row away after the bytes.

## Search

[search.md](search.md) says what turning on `features.search` for a board gives and costs, and has
`flux reindex`. Nothing needs to be set up: every server looks every 30 s for a board to fill in
or to erase, and one of them does it.

## How it is put together

| package | |
| --- | --- |
| `msg/directory` | what the control plane decides, behind an interface. "Not found" and "unavailable" are different errors: the first is a 404, the second a 503. `file.go` is the file, `remote.go` the calls to the control plane and `lookup.go` what is remembered of them |
| `msg/admin` | whose a credential of the administration API is, behind an interface; both directories implement it, and `admin.Any` asks one after the other |
| `msg/session` | seeds and user tokens in, session tokens (HS256 JWT) out |
| `msg/store` | rooms and logs. A send is one statement that moves the room's head and inserts under the row's lock; what it does to a target's summary goes in the same pipelined batch, which is one transaction |
| `msg/retention` | goes around the rooms; what a sweep removes is decided in `Store.SweepRoom`, under the room's lock |
| `msg/ratelimit` | token buckets in memory |
| `msg/search` | cuts texts into pairs of characters, reads queries, and has the last word on whether one is in a text. The index is `msg/store/search.go` |
| `msg/stats` | goes around the rooms and counts for the [analytics](analytics.md); the counting is `msg/store/stats.go` |
| `msg/reindex` | fills the search index in for a board that turned search on, and erases it for one that turned it off |
| `msg/moderation` | finds words and links in a text, and knows of nothing else |
| `msg/webhook` | delivers what waits in the table `deliveries`; `guard.go` is where it may go, and `ask.go` asks and waits for the answer |
| `msg/push` | tells participants of what they miss: `push.go` from a stored event to a push message or a webhook, `webpush.go` the encryption and the signature. What is due, and for whom, is `msg/store/notify.go`; `pushtest` is a push service for tests, which reads what it gets |
| `msg/files` | the bytes of files: `s3.go` signs URLs for a bucket, `dir.go` is a directory, `clean.go` removes what is over. What is known of a file is in `msg/store/files.go` |
| `msg/preview` | looks at the pages that messages link to: `fetch.go` is what it may ask, `page.go` what it reads there and `image.go` the images that go through flux. What waits is in the table `preview_jobs` |
| `msg/markup` | the markup of [content.md](content.md#the-markup) in plain words, for notifications. It is held to the same texts as `toText` of `sdk/packages/content`: change both |
| `msg/metrics` | counters and histograms, and the text that Prometheus reads |
| `msg/bus` | one subject per room, at most once. `bus.Local` is within a process, `natsbus` between them. What a process publishes reaches its own sockets without the way over NATS |
| `msg/api` | the protocol. `send.go` is the one way in for events, `hub.go` the sockets of this process by room, `gap.go` what tells them that they may be behind, `admin*.go` section 9, `standing.go` what bans and grants do to everybody else, `reads.go` what is asked about many rooms at once, `people.go` the sockets of a participant and mentions, `admin_data.go` exports, erasures and purges, `moderation.go` what is looked at before a send is stored, `guard.go` and `ask.go` what a board has against abuse, `challenge.go` proofs, and `shadow.go` what only its sender sees |

What staff change is remembered by the servers that send for a participant or to a room.
Every server listens to one more subject of the bus, `flux.control`, on which the one
that made a change says what to forget and whose sockets to close.

The number of messages of a room and its pins are in the row of the room, which every
send locks anyway. So counting 100 rooms reads 100 rows, and no send writes a row more.
Whoever writes a message in a room for the first time gets a row in `read_markers`, which
is what makes it one of their rooms.

A message that waits for staff is a row of `held`, not of `events`: it needs no seq there, so
the log stays gapless and no read has to know of it. Approval deletes the row and appends
the event in one transaction. An id that is there, waiting or rejected, does not get into the log
otherwise: the insert of events looks for it in the index of `held` (`insertEvents`), one probe for each
event and no query of its own, on boards that hold nothing as well. A message hidden by reports has its seq already, and is
marked in its row (`events.held`); the text is taken out when it is read
(`Event.Conceal`), so whatever reads events for a participant has to go through that.

What somebody who is shadow banned sends is a row of `held` as well, with the cause `shadow` and
the seq that they were told. So **no read has it by accident**: `store.Overlay` adds it to the two
lists of a room for its sender alone, and `signalOwn` takes it to their own sockets. A new way to
read a room need not know of it.

An erasure is not a way of its own to change the log: it sends redactions as staff do, one
for each event, and only then takes the sender off the events. So there is nothing that
readers, counts and sweeps have to know of it, and what is not done yet is whatever still
has the participant as its sender.

A file is a row of `files` from when it is asked for. Its `remove_at` is a day ahead until a
message carries it, null from then on, and now when the message goes. That last step is
made by triggers on `events` and `held`, so that a redaction, a sweep, the deletion of a room
and whatever else comes to delete or redact events need not think of it: they have to set
`redacted`, or delete the row. The bytes are removed later, by `files.Cleaner`, which takes what
is due. Readers get the files from the column `events.files`; a link is made for each read
(`Server.link`), and each download looks at the row again.

A notification does not go along with a send. The server that stored an event remembers the room and
the seq, and once a second makes a row of `notices` for whoever may be concerned, with a time
that it is due at. What it is about is read from the log when it is due, so whatever was read, redacted or hidden
by then is not in it: what says so is `notifiable` in `msg/store/notify.go`, and **a new way to hide a
message has to be there as well**. Push messages wait in `pushes` and are looked at once more
before each attempt.

Usage per day is counted in memory and added to `usage_days` every 10 s, so a send
writes no counter that others wait for. `usage_active` has who was counted today, and
is emptied after two days.

Analytics are made afterwards, from the logs: `stats_cursors` has for each room the seq up to which
it is counted, and moves in the transaction that adds to `stats_days`. So nothing is counted twice,
whoever counts and however often it is interrupted, and no send knows of it.

An original text stays in its row when the message is edited, and nobody can read
it over the protocol but in an export. A redaction erases it, and its edits.

A board that has search is a row of `search_boards`, whose number marks what is of it in the
index. Sends look there, and not in the directory, whether to index, so all servers agree
within 10 s, and `msg/reindex` waits a minute before it fills in what was there before.
Whatever takes a message away has to take its row of `search_messages` as well: redactions,
retention and purges do.

## Tests

`scripts/test.sh` starts a PostgreSQL in Docker (`flux-msg-test-pg`, port 55471; set
`FLUX_TEST_PG_NAME` and `FLUX_TEST_PG_PORT` to change them), runs everything with the
race detector and removes it. A MinIO goes with it, on the port 1000 higher
(`FLUX_TEST_MINIO_PORT`). NATS runs within the tests. Plain `go test ./...` skips what needs a database or a bucket.
