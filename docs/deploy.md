# Deploying

For who puts the message server where people reach it. What to set in it is in
[msg.md](msg.md#settings), what to see to for safety in
[security.md](security.md#before-anybody-uses-it), and what to do once it runs in
[operations.md](operations.md).

## What it takes

| | | |
| --- | --- | --- |
| **PostgreSQL** | 17 or 18: the tests run on both | all that flux keeps, but for the bytes of files. Without it nothing works |
| **the message server** | one, or several | keeps nothing. Any client may be on any server |
| **NATS** | with more than one server | keeps nothing. Without it messages are stored and come late to who is on another server |
| **a directory** | a file, or the [control plane](control.md) | which boards there are. flux goes on for 24 h without the control plane |
| **a bucket** | for files in messages | [files.md](files.md) |
| **a proxy** | always | TLS, and a limit on reads. flux speaks plain HTTP |

For one site, one server with a directory file is right, and `deploy/compose.yaml` with secrets
of your own shows all of its settings. A second server is for replacing one without a pause,
more than for load.

## Kubernetes

Each push to main becomes `ghcr.io/lesomnus/flux:sha-<commit>` for amd64 and arm64, and `:main`,
which moves; a tag `v1.2.3` becomes `:1.2.3`. The digest is in the summary of
the run of the workflow `image`. The control plane is `ghcr.io/lesomnus/flux-control`, for amd64
alone and without the console.

A tag after `v0.1.0` also publishes the chart, as `oci://ghcr.io/lesomnus/charts/flux`. Its version is
that of the tag without the `v`, and it installs the image of the same version. **`v0.1.0` itself has
images and no chart**, so until the next tag the chart is installed [from a checkout](#from-a-checkout).
GitHub makes a new package private: after the first tag that publishes the chart, its owner has to make it public
once, by hand, in the settings of the package. Until then `helm` is refused without a login.

```sh
kubectl create namespace flux
kubectl -n flux create secret generic flux-directory --from-file=directory.yaml
kubectl -n flux create secret generic flux \
  --from-literal=database-url='postgres://flux:...@db:5432/flux?sslmode=verify-full&pool_max_conns=20' \
  --from-literal=session-secrets="2026a:$(openssl rand -hex 32)" \
  --from-literal=nats-password="$(openssl rand -hex 32)"
helm -n flux upgrade --install flux oci://ghcr.io/lesomnus/charts/flux --version <version> -f values.yaml --wait
```

The password of NATS is put into its configuration between double quotes: one with a `"` or a `\` in it
does not work. Hex, as above, does.

```yaml
# values.yaml
existingSecret: flux
directory: { file: { existingSecret: flux-directory } }
clientIPHeader: X-Forwarded-For # see "The address of the client" below
ingress: { enabled: true, className: traefik, host: flux.example.com, tlsSecret: flux-tls }
# The image is that of the chart's version. To pin it: image: { digest: "sha256:..." }
```

Every value is explained in [`values.yaml`](../deploy/helm/flux/values.yaml). What to know:

- **The chart has the message server and, if you like, a NATS.** PostgreSQL is yours to run. So
  is the control plane, with roster and Hydra: it is one process that people sign in to
  (`control replicas` in [control.md](control.md#limits)), it needs hostnames, an issuer and
  keys of roster's, and the message server does not need it to run. Point the chart at its
  directory listener: `directory: { mode: remote, url: "http://control:18081" }`, and
  `directory-token` in the secret. `directory.keep: true` lets servers start
  while it is away ([operations.md](operations.md#the-control-plane-is-away)).
- **Secrets are by reference.** The chart takes the names of Secrets and no secret. Boards can
  be in a ConfigMap, out of a git repository: [msg.md](msg.md#managing-boards-in-git).
- **An image of your own**: `docker buildx build --platform linux/amd64 --build-arg VERSION=... -t <repository>:<tag> --push .`,
  and `image.repository`. No emulation is needed for another platform.
- **Servers are on different nodes**, as far as there are nodes: `spread.whenUnsatisfiable` is `DoNotSchedule`.
  On one node it changes nothing. With two of which one is full, the second server waits, `Pending`, and
  an update with it, while the old servers go on; `ScheduleAnyway` puts it beside the first instead.
  Nodes with a taint that servers do not tolerate, cordoned ones among them, do not count, and neither do pods of the version before.
- **The CA of the database**, a private one, is mounted by `extraVolumes` and `extraVolumeMounts` and named in
  `database-url`: `sslmode=verify-full&sslrootcert=/etc/db-ca/ca.crt`. `values.yaml` has the lines.
  A CA that is replaced in the ConfigMap is followed without a restart, as the file is read again for each connection.
- **A Prometheus that goes by annotations** takes `podAnnotations: { prometheus.io/scrape: "true", prometheus.io/port: "9464" }`.
- **A NetworkPolicy** tells the pods apart by `app.kubernetes.io/component`, which is `server` or `nats`: only servers
  need the database, and only they need the NATS. `app.kubernetes.io/name` is `flux` for both.
- **On the first install servers may restart a few times**, until the database answers. They do not wait for NATS.
- **The schema is updated by the servers**, at start, one at a time by an advisory lock, so
  replicas may start together. There is no job to run.
- **Retention is the servers' as well.** They take turns by a lock. A CronJob with `flux sweep`
  would do less: it does not drop what waits for staff on boards that are gone.
- **When a server ends** it says so on `/healthz`, serves on for 10 s until the
  ingress has noticed, tells its sockets `bye`, and finishes what is under way
  (`shutdown` in the values). It needs no `preStop`, and has no shell for one.
- **A pod that is not ready** may mean that the database does not answer: all of them are not
  ready then, and the ingress answers instead of flux.
- **The HPA** goes by CPU, and with `targetSockets` by sockets, for which something has to
  serve the metrics of pods to it, prometheus-adapter for one. It does not move sockets: a new
  server gets those that connect from then on. It takes servers away slowly, since each that
  goes has all of its clients connect again. `maxReplicas` times the pool has to fit into the
  database, and more servers do not make a busy room or a slow disk faster.

`deploy/kind/check.sh` puts the chart on a cluster of its own and replaces its servers and its NATS
while clients chat, on one node, or with `WORKERS=2` on two and one that takes no servers. `deploy/helm/check.sh` lints and renders it, without a cluster.

### From a checkout

To run `main`, or a version whose chart was not published, install from the path and name the image,
which the chart in the repository does not do by itself:

```sh
helm -n flux upgrade --install flux deploy/helm/flux -f values.yaml --set image.tag=sha-4cf898a --wait
```

Take the image of the commit that is checked out. That the two belong together is not checked. In the
repository the version of the chart is always `0.0.0`, at a tag too, so `helm list` does not tell which
checkout it was.

### What clients see of an update

Measured by `deploy/kind/check.sh`: three servers in kind on the shared machine of
[bench.md](bench.md), 30 clients of the SDK in one room, 20 messages a second. All servers
were replaced by another version:

| | |
| --- | --- |
| messages sent, acknowledged, lost | 1201, 1201, 0 |
| events that a client did not get, got twice, or got out of order | 0 of 36,030 |
| sockets told `bye: shutdown` and opened anew | 33; some clients met a second server that was about to go |
| time without a socket | half of them 0.6 s, at most 1.1 s |
| time to send, meanwhile | p99 0.2 s, at most 0.6 s |
| time until others had it | p50 9 ms, p99 0.4 s, at most 1.3 s: what they missed they read over HTTP |

NATS replaced alone: nobody lost a socket or a message, but some messages came up to a second
late, and some sends took up to 2 s. With `shutdown.delay: 0` nothing was lost either, but sends took up to 2 s, as clients were
sent to servers that had gone. An update through Traefik lost nothing.
A client that is not the SDK sees the same if it does what
[the protocol](protocol.md#6-websocket) says of `bye`, gaps and sending the same `id` again.


## How large

From [bench.md](bench.md): measured on **one shared arm64 machine** of 8 slow cores, with the
load, flux and PostgreSQL together on it and other work besides. Take it for the order of
magnitude, not for a promise, and measure yours with [`bench/`](../bench/README.md).

| | measured there | so, to begin with |
| --- | --- | --- |
| sends in many rooms | 4,800 to 7,000 a second; PostgreSQL took 3.3 cores, flux 2.0 | the database is what ends first. Give it the cores and the fast disk |
| sends in one room | about 800 a second from one sender, 4,900 from 32 | what waits is committed together. More servers do not add to it; the default rate of a room is 100 a second |
| messages reaching sockets | 100,000 a second for 1.7 cores | a room with 1,000 readers and 10 messages a second is a sixth of a core |
| idle sockets | 42 to 45 KiB each | 1 GiB for 10,000, with room to spare |
| opening sockets | 2,500 a second | when a server with 10,000 ends, the others need seconds for them |
| first pages of 50 messages | 6,400 a second with a session, 1,900 for readers who reacted or voted on the page, 16,000 without a session | 0.3 ms of flux and 0.4 ms of PostgreSQL each with a session, and 1.2 and 2.3 ms for those who reacted, for rooms that nobody read just now 1.0 and 2.0. A CDN takes the public ones |

- **Small**: a few sites, hundreds of readers at once. Two servers of 0.25 CPU and 256 MiB, a
  database of 2 cores and 4 GiB.
- **Middle**: 10,000 sockets, some hundred sends a second. Three servers of 1 CPU and 1 GiB, so
  that two are enough; a database of 4 cores and 16 GiB on NVMe.
- **More**: measure first. Nothing here was tried with more than two servers under load or with
  a log larger than memory.

Disk: a message of 100 bytes takes some 500 with its indexes, and as much again where the
board has [search](search.md#what-it-costs). A million a day is half a GB a day, and more in WAL.

## PostgreSQL

**Connections.** Each server has a pool of `pool_max_conns` (in the URL; 20 without
it). While a new server starts there is one more than replicas:
`(replicas + 1) x pool_max_conns + what else connects < max_connections`. A pool that is too small shows in `flux_db_acquire_waits_total`; one that
is large does not help, since PostgreSQL does the work with as many connections as it has cores.
A busy room holds one of them on each server, and all rooms together three quarters at most, so that
readers find one ([bench.md](bench.md#connections-that-are-left-to-readers)).

**PgBouncer** only with `pool_mode = session`, which gains little. flux takes turns by advisory
locks that belong to a session, and caches prepared statements; transaction pooling breaks the
first without an error.

**WAL.** Each send is a commit, and waits for the disk: a disk with slow `fsync` is slow
sends. `max_wal_size = 8GB` was used for the measurements; with the default of 1GB there are
more checkpoints, and more WAL after each. `synchronous_commit = off` doubles a busy room
([bench.md](bench.md#what-to-do-as-it-was-seen-then)) and breaks a promise: after a crash
the last half second of acknowledged messages is gone and their seqs are given to others. If
that ever happens, do as [after a restore](operations.md#restore).

**Memory.** `shared_buffers` a quarter of the machine. What should fit into memory is the indexes
of the rooms that people read, not all of the log.

**Autovacuum.** `events` mostly grows. By default a table is vacuumed once a fifth of it is
dead or new, which for 100 million rows is late, and then long. For a large deployment:

```sql
ALTER TABLE events SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_insert_scale_factor = 0.05);
ALTER TABLE rooms  SET (autovacuum_vacuum_scale_factor = 0.05); -- a row is written by every send
```

These are kept through updates of flux. If the vacuum does not keep up, raise
`autovacuum_vacuum_cost_limit`.

**What a retention sweep leaves.** It deletes; PostgreSQL makes the space free for new rows once
autovacuum was there, and does not give it back to the disk. In steady state that is right:
the table stays at the size of what is kept and some. After a first limit on an old board the
table stays large and has holes. `REINDEX INDEX CONCURRENTLY` makes an index small
again while people write; for the table it takes `pg_repack`, or `VACUUM FULL events`, which
stops everything while it runs.

**The index of search** (GIN on `search_messages`) gathers new rows in a list, which a send
merges when it is 512 kB, or autovacuum before. Deleted rows leave it only by
vacuum, so with search and retention together give this table its own setting, too:

```sql
ALTER TABLE search_messages SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_insert_scale_factor = 0.02);
```

**Long queries hold vacuum back** for the whole database, as do forgotten transactions and
replication slots that nobody reads. Set `idle_in_transaction_session_timeout`, and watch
`pg_stat_activity` and the size of `pg_wal`; [postgres_exporter] has both for Prometheus. The
dashboard of flux shows only flux's side.

**A replica** is for taking over, not for reading: flux uses one database for everything. If it
is asynchronous, a failover loses the last moments: do as [after a restore](operations.md#restore).

[postgres_exporter]: https://github.com/prometheus-community/postgres_exporter

## TLS and the proxy

Whatever is in front has to pass on WebSockets at `GET /v1/ws` and bodies of 256 KiB
(more with [files in a directory](files.md#a-directory)). No stickiness is needed.

**Idle sockets.** flux pings each every 30 s and gives up on it after 10 s without an answer; the
SDK sends something every 25 s. So a proxy may close what is quiet for a minute, but not for
half of one. Mind those that limit how long a connection lasts, busy or not:

| | default | to do |
| --- | --- | --- |
| nginx, ingress-nginx | 60 s of silence | enough; `proxy_read_timeout` and `proxy_send_timeout` of an hour to be safe. Plain nginx needs `proxy_http_version 1.1` and the `Upgrade` and `Connection` headers. A reload ends old sockets after `worker_shutdown_timeout`, 240 s in ingress-nginx, without a `bye`. Its maintainers have retired ingress-nginx: take another for something new |
| Traefik | none on an open socket | nothing |
| Caddy | none | nothing. A reload closes sockets unless `stream_close_delay` is set |
| HAProxy | `timeout client` and `server` until `timeout tunnel` is set | `timeout tunnel 1h` |
| AWS ALB | 60 s of silence | enough |
| Google Cloud, external Application LB | **30 s in all**, the backend service's timeout | set it to 86400 (a `BackendConfig` in GKE) |
| Cloudflare | 100 s of silence | enough. It ends sockets when it deploys |

Clients come back by themselves from any of these within a second and read what they missed.
Only Traefik and Caddy were tried with flux; the other rows were written from memory and not checked against each proxy's documentation, so confirm them before relying on them.

**The address of the client** is what the rates of sessions, sockets and searches go by. By
default flux takes the address of the connection and **believes no header**. Behind a proxy
name the header that it writes, `FLUX_CLIENT_IP_HEADER`, or all clients share one rate.
Of a list the **last** address counts, the one that the nearest proxy added, so what a client
claims in `X-Forwarded-For` is not believed as long as the proxy appends or overwrites:

- one proxy: `X-Forwarded-For`.
- a CDN or a load balancer before the proxy: the last address is that of the CDN then. Use the
  header that the outer one sets and overwrites: `CF-Connecting-IP`, `True-Client-IP`, or have
  the inner one trust the outer (`use-forwarded-headers` and `proxy-real-ip-cidr` in
  ingress-nginx, `forwardedHeaders.trustedIPs` in Traefik) and pass on one address in
  `X-Real-Ip`.
- **Nobody may get to flux, or to the inner proxy, around the outer one**, as they would choose
  their address.
- In Kubernetes a load balancer that sends to nodes hides the client's address, unless the
  Service of the ingress has `externalTrafficPolicy: Local`.

To see that it is right: with `FLUX_RATE_SESSIONS=5/m:5` for a moment, the sixth session from one
place is refused and one from elsewhere is not.

**Limits of the proxy's own.** flux does not limit reads. Give the proxy a limit of requests per
address, and a time limit for slow bodies. Block `/v1/admin` there if only your backend
uses it. The metrics port must not be reachable; `scripts/smoke.sh` looks.

**HTTP/2 and 3** between browser and proxy are welcome, for pages with many counts. To flux
it is HTTP/1.1.

## A CDN

| what | `Cache-Control` | |
| --- | --- | --- |
| the `GET`s of a room (but `held`), `counts`, `rooms` and `search`, on a board with `public_read`, **without a token** | `public, max-age=2`, `Vary: Authorization` | cache it. A post in the news costs a page every 2 s for each place of the CDN |
| the same with a token, and all other calls | `private, no-store` | never |
| errors | `no-store` | never |
| files, `/v1/boards/{board}/files/...` | `public, max-age=3600` on a public board, else `private`; the redirection to a bucket 5 min | cache the public ones. A file that was removed may be served for that much longer |

- Have the CDN follow the origin's headers, and not "cache everything" with a time of its own:
  a redacted message is shown for as long.
- **The query string is part of the key.** `Vary: Authorization` is honoured by few: for those that
  ignore it (Cloudflare among them) add a rule that requests with an `Authorization` header
  go past the cache.
- `Origin` matters to boards with `origins`: a request with another is refused, and that is not
  cached, but a cached good answer is given to any page. Reads are public there anyway.
- `/v1/ws` goes through or around it; it carries no cookies.

## Files

With several servers use a bucket, `files.s3` in the chart. [files.md](files.md#a-bucket) has the
permissions of the key, the CORS rules, and why the bucket must not expire anything by itself. The
chart does not offer the directory, which would need a volume that all pods share; for a single
server set `env` and add one yourself.

## Not supported

- **Several regions.** A deployment has one primary database, and every send and most reads go to
  it. Servers in another region work and gain nothing: each call crosses to the database,
  several times. There is no replication between deployments, no moving of a board to another
  one, and no reading from replicas. For readers far away use a CDN; for customers that must
  stay in a region, a deployment there, with its own control plane or file.
- **Two deployments on one database or one NATS account.** The subjects are the same. Give each
  its own.
- **Other databases**, and PostgreSQL behind a transaction pooler.
- **An update without the old version for a while beside the new one**, or a schema that goes
  back: see [updating](operations.md#updating).
