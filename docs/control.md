# The control plane

`control/` is where customers, their boards and the keys their backends sign
with are kept, and where their staff and the deployment's operator sign in. It is
a [payday](https://github.com/lesomnus/payday) application, a Go module of its
own (`github.com/lesomnus/flux/control`), and people come to it through
[roster](https://github.com/lesomnus/roster). It sees no message and no
participant; the message server asks it for settings and is otherwise on its own.

| listener | for | default in `flux.yaml` | in the compose file |
| --- | --- | --- | --- |
| gRPC | programs | `127.0.0.1:50061` | not published |
| HTTP | browsers and anything that speaks JSON: the same services, `/oidc/*`, the [console](console.md), `/healthz`, `/readyz` | `127.0.0.1:18080` | `https://<tenant>.flux.localhost:18443` |
| directory | the message server, and nobody else | `127.0.0.1:18081` | `127.0.0.1:18081` |

## Running it

The whole of it, with PostgreSQL, roster, Hydra and roster's sign-in page:

```sh
docker compose -f deploy/compose.control.yaml up --build -d
deploy/control/check.sh acme alice          # signs in as a browser would, with curl
```

The first build compiles roster and takes some minutes. Then:

| at | as | who is |
| --- | --- | --- |
| https://acme.flux.localhost:18443 | `alice` | an administrator of the tenant `acme` |
| https://acme.flux.localhost:18443 | `mia` | a moderator there |
| https://ops.flux.localhost:18443 | `olga` | an operator of the deployment |

The password is `correct horse battery staple`. A browser warns of the
certificate once per name (`id.` and `login.flux.localhost` too): the stack makes
its own authority. `*.localhost` is loopback to browsers and to curl; where it is
not, put the four names in `/etc/hosts`. `acme` has the board
`00000000-0000-8000-8007-000000000001` and the HS256 key
`00000000-0000-8000-8008-000000000001`, whose secret is
`development-secret-of-the-demo-tenant`. The directory's token is
`development-directory-token-0000000`.

Without roster, from `control/`: `go run ./cmd/flux init` and `go run ./cmd/flux
serve`. `flux.yaml` there has `auth_plain: true`, which believes a caller that
says `Authorization: Plain @acme/admin` and lets it do anything in that tenant.
With it `serve` warns, and refuses to start when `server.addr` or
`server.http.addr` is anything but a loopback address.

Changing it: edit `proto/app/*.proto` (entities, plain services) or
`proto/ext/**` (methods added to a generated service, fields added to payday's
own entities), run `go tool pd gen .`, and commit what it wrote; CI runs `pd gen
--check`. The console's client, `ts/gen`, is written by `pd gen --ts`
([how](console.md#working-on-it)). Tests are `go test ./...` on SQLite; `PDTEST_POSTGRES=<dsn>` puts them
on PostgreSQL, and `FLUX_TEST_ROSTER=<path to a roster binary>` adds the tests of
signing in, which put a real roster up as a process. That is a workaround for
[roster#817](https://github.com/lesomnus/roster/issues/817), its server packages
not building with the current payday: once they do, the tests are to use roster's
own `rostertest` ([#4](https://github.com/lesomnus/flux/issues/4)).

## What is kept

A person sees their own tenant's rows and an operator everybody's. Another
tenant's row is `NotFound`.

- **Tenant**: a customer. Its `id` **is the roster tenant's**, and it appears
  here within a minute of flux being installed in that tenant; there is no call
  that makes one. `TenantService/Close` takes its boards and keys away from the
  message server and `Reopen` gives them back.
- **Holder**: somebody who signed in or used a key at least once, under roster's
  `Holder.id`. Nobody but an operator may write one.
- **Board** (`BoardService`: `Add`, `Get`, `List`, `Update`, `Erase`, `Watch`).
  The board id the SDK is handed is `id` as a UUID string.

  | field | | default |
  | --- | --- | --- |
  | `alias` | unique in the tenant, `[a-z0-9][a-z0-9_-]*` | required |
  | `name`, `desc` | | empty |
  | `preset` | `PRESET_COMMENTS`, `PRESET_CHAT` | comments |
  | `anonymity` | `ANONYMITY_TENANT`, `_BOARD`, `_SESSION`, `_OFF` | board |
  | `public_read` | | false |
  | `write`, `react` | `WHO_ANYONE`, `WHO_USERS`, `WHO_WRITERS` | anyone |
  | `origins.items` | `https://host[:port]`; empty is any | empty |
  | `retention` | `max_age_seconds`, `max_events`, `max_bytes`; 0 is no bound | none |
  | `features` | `typing`, `presence`, `room_list`, `files`, `search` | the first two on for chat and off for comments; the others off. `files` also takes a store at the message server ([files.md](files.md)); `search` about doubles what a message takes on disk ([search.md](search.md)) |
  | `files` | `max_bytes` (5 GiB at most), `max_count` (20 at most), `types` (100 at most: `image/png`, `image/*` or `*/*`), `upload` (`WHO_USERS`, `_WRITERS`, `_ANYONE`) | 10 MiB, 10, images, audio, video, PDF and plain text, `WHO_USERS`: written into the board when left out |
  | `limits` | `participant`, `room`: rates such as `120/m:20`, or `off`; empty is the message server's default ([rates](msg.md#rates)) | empty |
  | `moderation` | `mode` (`MODERATION_MODE_NONE`, `_HOLD_ANONYMOUS`, `_HOLD_ALL`, `_HOLD_LINKS`), `reports` (`REPORTERS_ANYONE`, `_USERS`, `_OFF`), `hide_after`, `max_links` (0 is none), `repeat` (a rate or `off`); see [moderation.md](moderation.md) | nothing waits, anyone reports, `off` |

  `Update` changes the fields it names. `origins`, `retention`, `features`, `limits`,
  `moderation` and `files` are replaced whole, and one sent empty is emptied (`typing` and
  `presence` left out follow the preset). With `date_updated` as it was read, a row written since is refused;
  without, the last write wins.
- **OperatorKey** (`OperatorKeyService`: `Issue`, `Get`, `List`, `Rename`,
  `Erase`, `Watch`). Verifies the user tokens a customer's backend signs. The
  `kid` is the row's id as a UUID string, made by flux, so it is unique in the
  deployment and a tenant can neither choose one nor claim another's. `Issue`
  takes a public key as PEM (`PUBLIC KEY`: Ed25519 for `KEY_ALG_EDDSA`, P-256 for
  `_ES256`, RSA of 2048 to 8192 bits for `_RS256`), or for `KEY_ALG_HS256` makes
  the secret and answers it once. The HMAC key is the bytes of that text, the
  `fxs_` with them. A key's material never changes: to rotate, issue another,
  deploy it, erase the old.
- **Plan**, **TenantPlan** and **UsageDay**: what a tenant may use, which it has, and what
  it used; [below](#plans).
- **TenantSecret**: what anonymous participants are derived with, 32 random bytes
  made with the tenant. No answer to a person holds it, the operator included.
  `TenantSecretService/Rotate {tenant}` replaces it and is the operator's alone:
  every anonymous participant of the tenant becomes somebody else, and cannot
  edit what they wrote before.

Every write is in the trail (`AuditService`), with who made it. `List` answers a tenant
its own, the latest first, and the console shows it as the change history.

Over HTTP a call is `POST /flux.<Service>/<Method>` with a JSON body,
`content-type: application/json` and `connect-protocol-version: 1`. **Without the
last header the answer is a 404 that says there is no such route.** JSON is
protobuf's: `camelCase` names, `bytes` in base64 (so `id` is the 16 bytes of the
UUID in base64), 64-bit integers as strings, times in RFC 3339. An error is
`{"code": "not_found", "message": "…"}` with the HTTP status of the code.

## Plans

A plan is a row that the operator makes: soft quotas, what boards may turn on, and how long
they keep messages. **Without one a tenant has no quota and everything**, so a deployment
that sells nothing never sees any of this. Nothing here takes money.

`PlanService` (`Add`, `Get`, `List`, `Patch`, `Erase`) is the operator's alone:

| field | | 0 or left out |
| --- | --- | --- |
| `alias`, `name`, `desc` | what the tenant's staff see is the name and the description | |
| `quotas` | `month_events`, `stored_bytes` (of messages), `file_bytes`, `boards` | no quota |
| `features` | `files`, `search`, `webhooks`, `holds` (messages that wait for approval) | not in the plan |
| `retention_default` | what a new board gets that does not say | nothing |
| `retention_max` | the most that any board keeps, by `max_age_seconds`, `max_events` and `max_bytes` | no bound |
| `grace_percent` | how much of a quota is far over it | 150 |
| `enforce` | whether a tenant far over becomes read-only | never |
| `initial` | tenants that appear from now on get this one; of one plan at most, the last that said so | |

`month_events` counts messages, reactions, edits and removals, which is what the message
server counts by day. Connections have no quota: it knows them for each server and not for
each tenant.

`TenantPlanService/Assign {tenant, plan, overrides, exempt}`, the operator's as well, gives a
tenant a plan or takes it away. `overrides` are quotas of the tenant alone, each in place of
the plan's; 0 is no quota. An `exempt` tenant is never read-only, though its standing shows
as it is. A plan that tenants have cannot be erased. Tenants that were there before a plan was `initial`
are not given it.

### Standing

| | of a quota | so |
| --- | --- | --- |
| ok | below 80 % | |
| near | 80 % to all of it | the console tells the tenant's administrators, and marks it in the operator's list |
| over | more | the same, in other words. **Nothing is blocked** |
| far over | `grace_percent` | with `enforce`, and unless exempt, the boards are read-only |

The worst of the quotas counts, except that boards never make a tenant read-only: with
`enforce` a board that would be far over is refused when it is added. All the boards of a plan
in use is ok.

Read-only is `restricted` in the directory's answers, and the message server refuses writes with
[a code of its own](protocol.md#5-http). Reading, taking back, moderation, exports and erasing go
on. It ends by itself: when the month does, when enough was deleted, when the plan is another or
the tenant is exempt.

When a standing changes there is a line in the log (`a tenant stands otherwise to its plan`, a
warning when it is worse) and an entry in the trail, once for each change. No mail is sent: payday
has nothing that sends any. Have the log's line watched instead.

### What a plan does not include

A board cannot turn it on: `Add` and `Update` answer `FailedPrecondition` and name the plan. What was on
already does not stand in the way of other changes, and the directory answers it as off, so a
smaller plan is in effect without a board being written, and a bigger one gives it all back.
Two are different:

- `holds`: a board that holds messages goes on holding them, or what waits would be published. The
  rule of a single room and a blocklist that holds are the message server's, and no plan looks at them.
- `webhooks` are the message server's. It refuses to add them, and delivers nothing to those there are.

**`retention_max` deletes.** A tenant that gets a plan with a shorter one loses what is older at
the message server's next sweep, within minutes and for good. The console asks before.

### Usage

```yaml
usage:
  message_server: http://flux:8080   # as this process reaches it; console.message_server if left out
  interval: 5m                       # between two rounds; negative is never
```

One process of the deployment asks the message server's [usage](protocol.md#usage) of each open
tenant, and keeps a row a day for 400 days. It needs the directory's listener, as the pass it
goes with is signed with the first of `directory.tokens`. With several processes on one
PostgreSQL, `spin.lease: postgres` has one of them do it. When a tenant is new to it, it reads
the 90 days before as well.

`UsageService/Get {tenant, days}` answers the plan, what is used of each quota and the days, to
a tenant's administrators for their own; `List {limit}` all tenants, the furthest over first, to
the operator. How far off it all can be is in [limits.md](limits.md), in the rows that begin
with "plans".

### Billing

flux charges nobody. To connect what does:

- **Usage out**: `UsageService/Export {month}`, for the operator, answers a row for each
  tenant that was sampled in the month (the last one if left out): its plan now, `events` and `bytes` written, and
  the most it stored on a day (`stored_bytes_peak`, `file_bytes_peak`, `boards_peak`).
  `days_sampled` tells how many days the peaks are of. The console has it as CSV. For a
  program, make a key at roster for somebody of the operator's tenant:

  ```sh
  curl https://ops.flux.example.com/flux.UsageService/Export \
    -H 'Authorization: Bearer rt_…' -H 'Connect-Protocol-Version: 1' \
    -H 'Content-Type: application/json' -d '{"month": "2026-12"}'
  ```

  Take it a day after the month has ended, when its last day has been read. Numbers are approximate: bill in
  steps that do not mind.
- **Plans in**: whatever hears of a payment calls `TenantPlanService/Assign` with such a key.
  `exempt` is for one who has asked for a week more.

payday has `entitle`, which takes what a tenant may do from a billing service, and `meter`, which hands
readings to one. Neither is used: plans here are rows that an operator can write by hand. They are
where to begin if a billing service that speaks payday's protocol is to decide.

## The directory

What the message server asks. A listener of its own with one service on it, which
the listeners above do not have; and a credential of its own:

```
Authorization: Bearer <one of directory.tokens>
```

Nothing else is looked at there, so a staff session, a staff key or an operator's
is a 401. The tokens are the deployment's (`directory.tokens`, each of 32
characters or more, several while one is replaced) and do not depend on roster:
with roster down the directory still answers. It reads across every tenant and
answers with secrets, so it belongs on a private network, or behind
`directory.tls`.

`POST /flux.DirectoryService/<Method>`. Every field is always present. Ids are UUID
strings here, and not base64.

**`GetBoard`** `{"id": "<board id>"}`

```json
{
  "id": "00000000-0000-8000-8007-000000000001",
  "tenant": "01a2ab09-95f6-8347-b601-6d4d73677de3",
  "preset": "comments",
  "anonymity": "board",
  "publicRead": true,
  "write": "anyone",
  "react": "anyone",
  "origins": ["https://www.example.com"],
  "retention": {"maxAgeSeconds": 0, "maxEvents": 0, "maxBytes": "0"},
  "features": {"typing": false, "presence": false, "roomList": false, "files": false, "search": false},
  "files": {"maxBytes": "10485760", "maxCount": 10, "types": ["image/*", "audio/*", "video/*", "application/pdf", "text/plain"], "upload": "users"},
  "limits": {"participant": "", "room": ""},
  "moderation": {"mode": "none", "reports": "anyone", "hideAfter": 0, "maxLinks": 0, "repeat": "off"},
  "anonymousSecret": "I+QY4+nlQy+vGLIi/8tKmXBOwlCqHZvn88xlyBn4GnQ=",
  "dateUpdated": "2026-12-25T02:31:05.428293Z",
  "restricted": "",
  "webhooks": true
}
```

`preset` is `comments` or `chat`; `anonymity` is `tenant`, `board`, `session` or
`off`; `write` and `react` are `anyone`, `users` or `writers`. An empty rate in `limits`
is for the message server's default; `repeat` is never empty. `mode` is `none`,
`hold_anonymous`, `hold_all` or `hold_links`, and `reports` is `anyone`, `users` or `off`. In `files`, 0, an empty
list and an empty `upload` are the message server's defaults, as of a board from before there
were files; `upload` is one of those of `write` otherwise. **`maxBytes` is a string.** `anonymousSecret` is base64 of the bytes that key the HMAC.
`features` and `retention` are what the [plan](#plans) leaves of the board's. `restricted` is `quota` while
nothing may be written, and empty otherwise; take any other word as read-only too. `webhooks`
is whether the tenant has them.

**`GetTenant`** `{"id": "<tenant id>"}`

```json
{"id": "01a2ab09-…", "alias": "acme", "anonymousSecret": "I+QY…GnQ=", "restricted": "", "webhooks": true}
```

**`GetKey`** `{"kid": "<kid>"}`

```json
{"kid": "01a2ab0a-…", "tenant": "01a2ab09-…", "alg": "EdDSA", "publicKey": "-----BEGIN PUBLIC KEY-----\n…", "secret": ""}
```

`alg` is `EdDSA`, `ES256`, `RS256` or `HS256`. With HS256 `publicKey` is empty and
`secret` is base64 of the HMAC key; with the others it is the other way round.

**`GetChanges`** `{"since": "<next of the answer before>"}`, or `{}` to begin

```json
{"boards": ["…"], "tenants": ["…"], "keys": ["…"], "next": "2026-12-25T02:31:13.07Z", "all": false}
```

What was made, changed or erased at `since` or later, for a cache to drop. For a
tenant listed, drop its boards and keys as well: it may have been closed, or its
secret replaced, or its plan or standing may be another. `all: true` means more than 1000 of a kind changed: drop
everything. `next` is ten seconds before now, so ids repeat for a few polls.

**`GetStaff`** `{"pass": "fxp_…"}`

```json
{"holder": "01a2…", "tenant": "01a2…", "operator": false, "moderate": true, "administer": false, "dateExpired": "2026-12-25T02:36:44Z", "holderAlias": "mia", "holderName": "Mia"}
```

For `/v1/admin` of the message server. A console calls `StaffService/Pass` here
with its session and sends the `pass` to the message server as a bearer token; the
message server reads it with this. Somebody may act in `tenant` alone, unless
`operator`. `holderAlias` and `holderName` (which may be empty) are labels as they were
when the pass was made; `holder` is who it is. `moderate` is redaction, bans and mutes; `administer` the rest.

| status | body's `code` | means |
| --- | --- | --- |
| 200 | | |
| 401 | `unauthenticated` | not a token of the directory's |
| 404 | `not_found` | there is none, it was erased, its tenant is closed, or that is no id |
| 404 | `unimplemented` | the call lacks `connect-protocol-version: 1`, or names no method. **Not an answer about the board** |
| 503 | `unavailable` | the database did not answer. Not a "no" |
| 504 | `deadline_exceeded` | the same |

## Signing in

One roster tenant is one flux tenant, under one id, and each has a hostname
(`Host` at roster). The name a browser came to says which tenant it signs in to.

1. `GET /oidc/login?next=/path` at the tenant's name goes to the issuer, which
   shows roster's sign-in page for that tenant.
2. `GET /oidc/callback` checks the ID token, asks roster about the person **as the
   tenant of that name**, and makes a session. Roster knows nobody else's people
   by that name, so somebody of another tenant is refused.
3. The cookie is of that name alone (`__Host-`), `HttpOnly`, `Secure` and `Lax`.
   Calls carry it; each is held to roster's word on whether the person still is.
4. `POST /oidc/logout`, from a page of that name, ends it here and at the issuer.

What somebody may do is their roles at roster. `control/rosterapp/flux.yaml` is
what roster installs, and ships two:

| role | may |
| --- | --- |
| `flux-admin` | everything in their tenant |
| `flux-moderator` | read boards, the tenant and its people; moderate at the message server. No key, no change to a board |

A tenant may make others at roster of the methods here (`/flux.BoardService/*`)
and of three permissions that are no method: `/flux.Permission/Moderate`,
`/flux.Permission/Administer`, `/flux.Permission/EveryTenant`.

**The operator is the staff of one tenant**, named by `roster.operator`: who in it
holds `/flux.Permission/EveryTenant`, as `flux-admin` does, has what their roles
say over every tenant. In any other tenant that permission says nothing. It is a
tenant, and not roster's own control plane, because roster's issuer signs in
people of tenants only (its `docs/portal.md`).

**For a server**, somebody makes a key at roster for the app `flux` (`roster key
add --tenant acme --holder alice --app flux --allow /flux.BoardService/List`) and
sends it as `Authorization: Bearer rt_…` **to their tenant's name**. It may do
what it lists and its person may.

`StaffService/Me` says who is signed in, whether they are the operator, and what
they may call. Anybody signed in may ask.

### Setting it up

At roster, as its operator (`deploy/control/seed.sh` is this, and runs):

```sh
roster --as admin app install --tenant acme --file control/rosterapp/flux.yaml --administer admin
echo '{"tenant":{"alias":"acme"},"name":"acme.flux.example.com"}' | roster --as admin host add -
roster --as admin control key add \
  --allow /roster.NominationService/List,/roster.FrontService/WhoseHost,/roster.SyncService/Watch flux
```

The key is one for the deployment, whichever tenants there are. The first two are
per customer, and for the operator's own tenant. At the issuer, one confidential
client (`client_secret_basic`, `authorization_code`, scope `openid`) with
`https://<name>/oidc/callback` and, for after signing out, `https://<name>/` of
every name; roster's `login.callbacks` adds those as names are added. Then the
`roster` block of `control/flux.yaml`.

## Limits

| limit | default | checked | how far off |
| --- | --- | --- | --- |
| control replicas | 1 | nobody | sessions are in the process's memory. A second replica signs people out at random; a restart signs everybody out, and the issuer usually lets them back in without asking |
| a new tenant or hostname at roster | seen in 1 minute | a poll | a name that was asked about too early is asked again after 5 s; a name taken away works for up to 1 minute |
| flux uninstalled from a roster tenant, or the tenant closed there | nobody signs in | roster | its boards go on being served. `TenantService/Close` here stops them |
| a role taken away, somebody suspended or signed out everywhere | at once by roster's stream | each call | up to 30 s when the stream is down. An open `Watch` is ended within 1 minute |
| roster unreachable | staff calls are `Unavailable` | each call | answers known already are used up to 30 s. The directory is not affected |
| a staff pass | 5 minutes | the directory | ends by its clock alone: a role taken away or a sign-out is felt when it ends |
| a change of a board, key or tenant | the message server's cache | the message server | however long it caches, or the interval it polls `GetChanges` at |
| `GetChanges` | rows whose transaction ends within 10 s | nobody | one that took longer is not listed; keep a time limit on the cache as well |
| rates of a board, and `repeat` | `N/s`, `N/m` or `N/h` with `:BURST` or without, each number 1,000,000 at most | at a write | the format is exact; the rates are not, being counted by each message server on its own ([limits.md](limits.md)) |
| `hide_after`, `max_links` | 1,000,000 at most | at a write | exact |
| origins | 100 a board | at a write | exact. As a guard it is soft: only browsers send an honest origin |
| aliases and names of tenants and people | as roster had them at first sight | nobody | not followed afterwards. One whose alias is taken here gets part of its id after it |
| HS256 secrets and tenant secrets | in the database as they are | nobody | who reads the database or a backup can sign as a customer's backend. Prefer a public key, which cannot |
| rotating a tenant's secret | at once | the operator | no going back and no overlap: every anonymous participant is somebody new |
| a kid | flux's to choose | | a customer cannot bring their own |
| boards and keys per tenant | none | nobody | |
| plans and usage | sampled every 5 minutes | one process | see the rows that begin with "plans" in [limits.md](limits.md). A deployment with several processes and `spin.lease: local` samples in each, which costs more and is no less right |
| the trail | kept forever | | until `audit` in the configuration says otherwise |
