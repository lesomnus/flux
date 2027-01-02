# Running it

A runbook for the message server and what is around it: what to watch, what to do when it goes
wrong, and how to change things while people talk. [deploy.md](deploy.md) is how it gets there.
Commands with `kubectl` are for the chart in the namespace `flux`; elsewhere restart servers
one after the other, each once the one before says 200 on `/healthz`.

To see whether a deployment works, as a visitor would:

```sh
BOARD=<a board> scripts/smoke.sh https://flux.example.com    # its head says what else may be set
```

## What to watch

`FLUX_METRICS_LISTEN` has the [metrics](msg.md#metrics-and-profiles), the
[dashboard](../deploy/grafana/flux.json) shows them, and the
[alerts](../deploy/prometheus/alerts.yaml) say what to do. To look at both here:

```sh
docker compose -f deploy/compose.yaml -f deploy/compose.observe.yaml up --build
```

In a Grafana of your own import the JSON and choose the data source. The job has to be called `flux`,
as the chart's PodMonitor does. For the Prometheus operator make a PrometheusRule of the
alerts: `kubectl create -f` of a file with `spec:` and the `groups` under it.

flux sees only itself. **Have alerts of your own** for the disk, the memory and the connections of
PostgreSQL, its replication if it has any, the age of the last good backup, and the
certificate.

### The alerts

| alert | what is happening | what to do |
| --- | --- | --- |
| `FluxDown` | no server answers Prometheus | the log of one that ended: it does not start without the database and a readable directory file. If they run, it is Prometheus that does not reach them |
| `FluxServerDown`, `FluxRestarts` | one does not | its clients are with the others. `OOMKilled` is too little memory for its sockets |
| `FluxSendsFail`, `FluxErrors` | `unavailable`, or errors | [the database](#the-database-is-slow-or-away), or [the control plane](#the-control-plane-is-away) for boards that are not in memory |
| `FluxSlow`, `FluxPoolFull` | sends and pages wait | [a hot room](#a-hot-room) first, then [the database](#the-database-is-slow-or-away) |
| `FluxBusDown`, `FluxBusGaps` | servers do not hear each other | [NATS](#nats-is-away) |
| `FluxSlowClients` | sockets closed since they did not read fast enough | a room with more traffic than its readers' connections take, or too little CPU. They come back by themselves |
| `FluxDirectoryAway`, `FluxDirectoryEnds` | boards are as they were | [the control plane](#the-control-plane-is-away), or a directory file with a mistake: the log names it, and the last good one counts until the server restarts, **which it then does not** |
| `FluxRetentionStopped` | rooms keep more than they should | "sweep" in the logs. A transaction that waits for a room that is being deleted, or more rooms than `FLUX_SWEEP_ROOMS` gets around |
| `FluxWebhooksWait` | an endpoint of a tenant is down | the query [below](#an-abusive-tenant) says whose. It ends by itself after 6 h of failures |
| `FluxFilesStay` | the bucket does not delete | the key's rights, or the bucket is away. Links to these files have stopped already |
| `FluxSearchBehind` | the index is being filled in, or cannot be | the log. `flux reindex` does it without pauses |

## Backup and restore

What there is to back up, and what goes together:

| | has | if it is lost |
| --- | --- | --- |
| **the message database** | all messages, bans, moderation, webhooks and their secrets | all is lost |
| **the directory**: the file, or the control plane's database | boards, keys, and **the secret of each tenant**, which anonymous people are derived from | boards are made again under new ids, whose rooms are empty. With another secret every anonymous visitor is somebody new, and cannot change what they wrote |
| **the bucket or directory of files** | the bytes | messages show files that are not there |
| roster's and Hydra's databases | who your staff are | nobody signs in to the consoles |
| `FLUX_SESSION_SECRETS` | | nothing but sessions, which open again |

NATS keeps nothing. The three first belong to each other, but need not be of the same second: a
board that is in one and not in the other is `not_found` or empty, and nothing breaks. Back up the
directory more often than it changes, and the messages by continuous archiving (WAL, with
pgBackRest, WAL-G or what your provider has), so that a restore loses seconds and not a day.
**All of these have secrets and people's words in them**, those too that were erased since.

`pg_dump` is fine for a small deployment. It reads for as long as it takes, which holds vacuum back,
and **an update of flux cannot begin meanwhile**: its migration gives up after 10 s, and the
new server tries again.

### Restore

1. **Stop all servers** (`kubectl -n flux scale deployment/flux --replicas 0`; with an HPA delete it
   first). They remember rooms and people by ids that may not exist after.
2. Restore the database, with the version of flux in mind: a newer server updates an older schema by
   itself, and an older one must not get a newer.
3. **If the restore is of an earlier point**, give all rooms a new `generation`, which this does:

   ```sql
   UPDATE rooms SET created_at = created_at + (extract(epoch FROM now())::bigint % 1000000) * interval '1 microsecond';
   ```

4. Start the servers, and try `scripts/smoke.sh`.

**Why the third step.** The head of each room is back where it was, and the seqs after it are
given to other messages. A page that is still open has the old ones. `generation` is what tells a
client that a room is another one than it knew
([protocol](protocol.md#6-websocket)), and it is made of `rooms.created_at`, which the backup has as
well. So without the step:

- a client whose seq is above the head sees that something is wrong, and the SDK reads the room anew;
- a client that comes back **after the room has grown past its seq sees nothing wrong**. It keeps
  showing the messages that no longer exist, and never shows those that took their seqs, until
  the page is loaded again.

Both were tried. With the step every client drops what it has and reads the room again, all at
once: expect a rush of reads. The time that rooms say they were made is off by up to a second.
For a restore of everything there was, to the last commit, leave it out.

What else is different after a restore to an earlier point:

- Messages since then are gone, though they were acknowledged. A client does not send them again.
- `read_seq` may be past the head: a room has nothing unread until it has caught up.
- **Erasures and redactions since then are undone.** Do the erasures again; keep a list
  of them outside the database.
- Bans and closed rooms are as they were. Webhooks that were waiting then are delivered again.
- Files that were removed since are missing, and their links say `not_found`. Those sent since stay
  in the bucket; [files.md](files.md#when-files-are-removed) says how to find them.
- Sessions go on: they are in no database.
- The daily usage is that of the backup.

**After restoring the control plane's database** restart the message servers. They ask it what
changed since, and what was undone does not count as a change; without a restart they are up to
5 minutes behind. A secret of a tenant that was rotated since the backup is the old one
again, and so are its anonymous people.

Try a restore before you need one: into another database, with a server of its own on it and
`FLUX_BUS=local`, `FLUX_SWEEP=false`. **That server delivers the webhooks that wait**, so empty the
table `deliveries` before it starts.

## Changing secrets

Servers read secrets when they start; "restart" is
`kubectl -n flux rollout restart deployment/flux`, during which nobody loses more than a socket for
a second.

| what | is anybody signed out | how |
| --- | --- | --- |
| **`FLUX_SESSION_SECRETS`** | no | three restarts, below |
| **a tenant's signing key**, file | no | add the new key with a `kid` of its own; have the backend sign with it; after an hour take the old one out. No restart |
| the same, control plane | no | Keys, New key; deploy; erase the old one |
| **staff and operator tokens** in the file | no | add another entry under a new `name`, hand it out, take the old one out: it stops within 5 s |
| **the directory's token** | no | add the new one to `directory.tokens` of the control plane and restart that, which signs staff out of the consoles; change `FLUX_DIRECTORY_TOKEN` and restart flux; take the old one out |
| **a tenant's secret** | **every anonymous visitor of the tenant becomes somebody else**, once their session ends | so only when it leaked and you mind: it does not let anybody in, as that takes the visitor's seed as well. File: change it. Control plane: `TenantSecretService/Rotate`. No overlap and no way back but a backup. Signed-in users do not notice |
| **the secret of a webhook** | | `PATCH T/webhooks/{id}` or `B/webhooks/{id}` with `secret`. One at a time: the endpoint has to take both for a moment |
| **the password of the database** | no | a second role with the same rights (`GRANT flux TO flux_b`, and `ALTER ROLE flux_b SET role flux`), change the URL, restart, drop the first |
| **the password of NATS** | no | in an account of yours add a second user first. That of the chart: change the secret, restart the NATS, then flux at once. In between servers do not hear each other |
| **the key of the bucket** | no | make a second, change, restart, delete the first. Links to files that were given out before stop with the old key, within 15 min anyway |

**The session secret.** It is a list, `kid:secret,...`: the first signs, all are believed. The links to
files on private boards go by the same list.

1. `old:...,new:...` and restart: every server believes the new one.
2. `new:...,old:...` and restart: sessions are signed with the new one.
3. After a session's life, `FLUX_SESSION_TTL`, 1 h: `new:...` and restart.

If the first step is left out, servers that were not restarted yet refuse the sessions of those
that were, and clients open others in vain until it is over. **If the secret leaked**, whoever has it
can be anybody, moderators included, so do not go slowly: put the new one alone and
restart. All sessions end, and clients open new ones by themselves: nobody who has a seed or a
user token notices more than a moment.

## Updating

**Servers update the database when they start**, one of them under a lock, all in one transaction:
it is done or it is not. Start the new version, and that is the update. To see what is new in
the schema: `git diff <old>..<new> -- msg/store/migrations`.

1. Read the rows "update of the database to" in [limits.md](limits.md) that are new to you. Some
   take a minute for a million events, **while which nobody can write or read**. Take a quiet hour
   for those, and give the update more time: `helm upgrade --timeout 30m`.
2. See that no `pg_dump`, `VACUUM FULL` or other long query is at work. If a table cannot be locked
   within 10 s the new server gives up, and starts over; the old ones serve on.
3. Order: **the control plane first, then the message servers**. A message server takes what an
   older control plane does not say for the default.
4. `helm upgrade`, or replace servers one at a time. Of a release the chart has the version of its image,
   so `--version` is all there is to choose, as long as your values set no `image.tag` or `image.digest`:
   those win, and would keep the old image. `v0.1.0` has no chart; before the next tag, and for `main`, both
   are yours to match ([deploy.md](deploy.md#from-a-checkout)). For the minutes in which both versions run:

   | an old server, beside new ones | |
   | --- | --- |
   | before 0003 | its messages are never counted in `messages` |
   | before 0004 | shows the text of messages that reports have hidden |
   | before 0005 | does not index what it takes in, nor erases from the index what is redacted there. **Turn `search` on for a board only once all are new**; if you did before: `flux reindex -board <id>` |
   | before 0006 | shows messages without their files |

   A later migration says in limits.md what is true of it. Signals on NATS that a server does
   not know are ignored.
5. `scripts/smoke.sh`, and the version of each: `flux_build_info`.

**Going back.** Migrations only go forward. The version before runs on the newer schema as far as the
table above says, which is what lets both run beside each other; `helm rollback` does it.
Versions further back were not tried. To undo a migration is to restore a backup.

`flux sweep`, `reindex`, `rollup`, `export` and `purge` update the schema like a server: run them from the
version that the servers have.

### payday v0.2.1 in the control plane

The control plane is built with payday v0.2.1 and the client of roster `afa43773`. **Its database does
not change**: there is nothing to migrate, and the version before runs on it as well.

A roster that runs already need not be updated for it; signing in was tried with roster `e0ef794` too.
When you do go from that to `afa43773`, roster's own two databases get a table, `storemark`, and **roster
does not serve until both are migrated**: let it, with `ROSTER_DB_MIGRATE` and
`ROSTER_CONTROL_DB_MIGRATE` as in `deploy/compose.control.yaml`, or migrate them first.

### Renamed in v0.1.0: `content` of a board is `render`

The settings of a board for `format`, `images`, `previews`, `preview_images`, `polls`, `vote` and `reactions` were called
`content`, as is the data that a site sends along with a message. They are `render` now. **The `content` of a message
is what it was.** Only scripts that call the control plane have to change with the update:

| where | the old name |
| --- | --- |
| the directory file | taken for `render` until v0.2.0. A board with both is an error |
| the answer to `POST /v1/session` and `GET R` | there beside `render`, with the same in it, until v0.2.0: pages with an older SDK go on as they were |
| what the control plane tells message servers | both, until v0.2.0, and a message server takes either. So the two may be updated one after the other |
| the SDK | gone: `board.content`, `room.info().content` and the `content` of `useRoom` are `render`. It reads the old name from an older server. The type `BoardContent` is an alias until v0.2.0 |
| `BoardService` of the control plane | gone: scripts say `render` in `Add` and `Update` and read it in `Get` and `List`. **A `content` that is sent is ignored, without an error**, as any field that it does not know. So load a console again that was open during the update |

The control plane renames the column `content` of its table `board` when it migrates, and keeps what is in it. One of
the version before cannot read boards after that, so do not run both for long: message servers go on with what they
know meanwhile. **To go back** to the version before, stop the control plane and first run
`ALTER TABLE board RENAME COLUMN render TO content`. Without that the older one makes an empty
`content`, and all its boards have the default settings.

**PostgreSQL's own major versions**: stop the servers, `pg_upgrade`, start. Nothing is lost, and the
third step of a restore is not needed. The same with logical replication: seqs of identity
columns are not replicated, so set them before you go over.

## When something is away

### NATS is away

`FluxBusDown`. Messages are taken in, stored, and heard at once by the sockets of the server that
took them in. Sockets of others hear nothing until the next event that does come, or NATS is
back. Bans and closed rooms are noticed by other servers up to 30 s later.

- Servers may be restarted and updated, and an HPA gets its servers: flux starts without NATS and
  serves. `/healthz` is 200 with `"bus": "away"`, since a server without NATS is better than
  none. But a restart moves clients to other servers, and the more servers the fewer hear each other.
- **After changing the address or the password of NATS look at `flux_bus_connected`**: a rollout with a wrong
  one goes through, and the log says "NATS is not reached" with the reason. `scripts/smoke.sh` warns,
  and with several servers it may fail as well, since its socket then hears nothing of what another server took in.
- Bring NATS back; there is nothing to restore in it. Within some 2 s every server is back,
  and tells its sockets where their rooms are, and clients read what they missed. Expect a rush of
  reads.
- If it takes long: one server alone, if it can carry all, hears everything.

### The control plane is away

`FluxDirectoryAway`. Boards, tenants and keys that a server has used go on as they were, for 24 h
(`FLUX_DIRECTORY_STALE`). What does not work: boards that a server has not used since it
started, new staff passes, and any change. The consoles are down; static tokens of a
`FLUX_DIRECTORY_FILE` work, which is a reason to have one.

- **Do not restart servers, unless `FLUX_DIRECTORY_KEEP` is on** (`directory.keep` in the chart):
  without it a new one knows no boards, and everything is `unavailable` there.
  That holds for an update and for the HPA as well. With it a new server takes what any server was told in
  the last 24 h from the database. It has to be on before the outage.
- Bring it back. Servers ask every 5 s, and need nothing done.
- When it will not be back within 24 h: raising `FLUX_DIRECTORY_STALE` takes a restart, which forgets without `FLUX_DIRECTORY_KEEP`.
  Write the boards that matter into a directory file, with **the same ids, tenants, and secrets**
  from a backup of its database, and run with `FLUX_DIRECTORY=file` until it is back.

### The database is slow or away

Everything that is not in memory is `unavailable`, `/healthz` says so, and in Kubernetes all pods
are "not ready". The server keeps sockets open, and they are quiet. The SDK keeps its own as well, and
its rooms wait for their turn. It connects again only after 50 to 75 s without any frame, and then ever later, up to 30 s apart
([limits.md](limits.md)). The server answers a frame within 10 s, `unavailable` if need be, and a `send` within 30 s, so many reconnects while
the database is slow are not its doing alone: look whether the server itself hangs, or whether it is an SDK from before, which
came back every 10 s. Clients try again by themselves with each message, for some 5 to 15 s when they are refused at once
and up to some 75 s when nothing answers, then show it as failed with a button.

- **Away**: bring it back. Servers need nothing done. After a failover to an asynchronous replica see
  [Restore](#restore), step 3.
- **Slow**: who waits, and for what:

  ```sql
  SELECT wait_event_type, wait_event, state, count(*), left(query, 60) FROM pg_stat_activity
  WHERE datname = current_database() GROUP BY 1, 2, 3, 5 ORDER BY 4 DESC;
  ```

  `Lock` on `UPDATE rooms` is a [hot room](#a-hot-room). `LWLock:WALWrite` or `IO:WALSync` is the disk.
  A connection `idle in transaction` for long is somebody's shell: end it.
- **Too many connections**: more servers times `pool_max_conns` than there are. Lower one.

### A full disk

PostgreSQL stops, or refuses writes. Reads may work.

1. **Make room without deleting anything of PostgreSQL's.** Never touch `pg_wal`. Enlarge the volume if
   you can: that is all there is to do then.
2. `pg_wal` is what is large? A replication slot that nobody reads
   (`SELECT slot_name, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) FROM pg_replication_slots`)
   or an archive that does not take files. Mend that; dropping the slot loses the replica.
3. The tables are?

   ```sql
   SELECT relname, pg_size_pretty(pg_total_relation_size(relid)) AS size, n_live_tup, n_dead_tup, last_autovacuum
   FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 10;
   ```

   Who wrote it is in [usage](protocol.md#usage). A `retention` for the board stops the growth: the space
   is used again but **not given back to the disk**. Deleting needs space itself, for WAL, so make some
   first. An index that is large for its table shrinks with `REINDEX INDEX CONCURRENTLY`, which
   needs room for a second one.
4. A full disk of a server with `FLUX_FILES=dir` stops uploads only. Unsent uploads go after a day.

## Too much of something

### An abusive tenant

Who it is, by what was stored in two days, and by the webhooks that wait:

```sql
SELECT tenant, sum(events) AS events, pg_size_pretty(sum(bytes)) AS bytes FROM usage_days
WHERE day > now() - interval '2 days' AND board <> '' GROUP BY 1 ORDER BY 2 DESC LIMIT 10;

SELECT w.tenant, w.id, w.url, count(*), min(d.created_at) FROM deliveries d JOIN webhooks w ON w.id = d.webhook_id
WHERE d.state = 'pending' GROUP BY 1, 2, 3 ORDER BY 4 DESC LIMIT 10;
```

From mild to hard, each in effect within some 5 s, or a minute or two for a file in a
Secret of Kubernetes, which takes that long to get to the pods:

1. **Lower the rates of its boards**: `limits: { participant: "20/m:5", room: "300/m:50" }`. They count
   on each server, so N servers let through N times as much.
2. `write: users` stops anonymous floods, where each new seed is a new participant.
   `moderation: { mode: hold_all }` keeps what comes from being seen; 10,000 wait at most.
3. `retention` bounds what is stored. Turn `features.search` and `files` off.
4. **Stop it**: `TenantService/Close` at the control plane, or take the tenant and its boards out of the
   file. Everything is `not_found`, and what is stored stays. `Reopen` gives it back. Do not leave it
   closed for more than an hour if messages wait for its staff: those are dropped then.
5. For good: close it, then `flux purge` ([msg.md](msg.md#personal-data-and-tenants-that-leave)).

Many sessions or sockets from few addresses are held back by `FLUX_RATE_SESSIONS` and
`FLUX_RATE_SOCKETS`, if [the address is right](deploy.md#tls-and-the-proxy). Reads are the proxy's to limit.

### A hot room

One room takes one commit at a time, with all that waited for it: some 4,900 sends a second. It holds one
connection on each server, so other tenants notice it by the CPU and the disk that it takes, not by waiting
for its row ([bench.md](bench.md)).

Which one: in the database, twice, some seconds apart,

```sql
SELECT tenant, board, key, head_seq FROM rooms ORDER BY updated_at DESC LIMIT 20;
```

and look at whose `head_seq` runs.

- Lower the `room` rate of its board. By default it is 100 a second on each server.
- Close it for a while: `PATCH /v1/admin/boards/{board}/rooms/{room}` with `{"closed": true}`. It can still
  be read.
- More servers or a larger pool do not help the room. A larger pool helps the others a little.
- Many readers and few writers are another matter: that is CPU of the servers and their network, and
  more servers do help, once clients come to them.
