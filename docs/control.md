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
own `rostertest` ([#4](https://github.com/lesomnus/flux/issues/4)). On PostgreSQL,
`FLUX_TEST_MESSAGE_SERVER=<path to a build of the root's ./cmd/flux>` adds one in which a real
message server asks the directory for its boards and keys.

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
  | `user_ids` | whether whoever reads the board gets your own ids of your users, the `sub` of their tokens, with what they write. With `public_read` that is everybody: read [security.md](security.md) first | false |
  | `write`, `react` | `WHO_ANYONE`, `WHO_USERS`, `WHO_WRITERS` | anyone |
  | `pin` | who pins, of those who may write: `PINNERS_WRITERS` (moderators too), `PINNERS_MODERATORS` | writers |
  | `presence_list` | whether whoever reads a room is told who is in it, by name: `PRESENCE_LIST_OFF`, `_OPTIONAL` (a participant may stay out of it), `_REQUIRED` (nobody can hide). The last two bring `features.presence`, the count, with them ([protocol.md](protocol.md#who-is-here)). Tell your visitors | off |
  | `origins.items` | `https://host[:port]`; empty is any | empty |
  | `retention` | `max_age_seconds`, `max_events`, `max_bytes`; 0 is no bound | none |
  | `features` | `typing`, `presence`, `room_list`, `files`, `search`, `notifications` | the first two on for chat and off for comments; the others off. `files` also takes a store at the message server ([files.md](files.md)); `search` about doubles what a message takes on disk ([search.md](search.md)) |
  | `files` | `max_bytes` (5 GiB at most), `max_count` (20 at most), `types` (100 at most: `image/png`, `image/*` or `*/*`), `upload` (`WHO_USERS`, `_WRITERS`, `_ANYONE`) | 10 MiB, 10, images, audio, video, PDF and plain text, `WHO_USERS`: written into the board when left out |
  | `notifications` | `level` (`NOTIFY_LEVEL_OFF`, `_MENTIONS`, `_ALL`), `auto_follow`, `window_seconds` (3600 at most), `pause_seconds` (86400 at most), `daily` (1000 at most), `snippet`, `digest_hour` (0 to 23, UTC); see [notifications.md](notifications.md) | `NOTIFY_LEVEL_ALL`, false, 60, 600, 20, false, 0: written into the board when left out |
  | `render` | `format` (`BODY_FORMAT_PLAIN`, `_MARKDOWN`), `images`, `previews` (5 at most), `preview_images` (`PREVIEW_IMAGES_LINK`, `_PROXY`, `_NONE`), `polls` (`POLLERS_OFF`, `_ANYONE`, `_USERS`, `_WRITERS`), `vote` (as `write`), `reactions` (100 at most, of 64 bytes); see [content.md](content.md) | Markdown, false, 0, link, off, `WHO_USERS`, empty, which is any. All but the format are written into the board when left out; a format that is left out stays `BODY_FORMAT_UNSPECIFIED`, which is Markdown |
  | `member_rooms` | `access` of rooms that do not say (`ROOM_ACCESS_OPEN`, `_MEMBERS`), `create` (`ROOM_MAKERS_OFF`, `_ANYONE`, `_USERS`, `_WRITERS`), `max` that one participant owns (10,000 at most); see [private-rooms.md](private-rooms.md) | open, off, 20: written into the board when left out |
  | `direct` | `from` (`DIRECT_FROM_OFF`, `_USERS`, `_SHARED`, `_STAFF`), `anonymous`, `max_people` (2 to 20), `staff` (`DIRECT_STAFF_REPORTED`, `_ALL`). Conversations are not end-to-end encrypted, whatever is set | off, false, 8, reported: written into the board when left out |
  | `limits` | `participant`, `room`: rates such as `120/m:20`, or `off`; empty is the message server's default ([rates](msg.md#rates)) | empty |
  | `moderation` | `mode` (`MODERATION_MODE_NONE`, `_HOLD_ANONYMOUS`, `_HOLD_ALL`, `_HOLD_LINKS`), `reports` (`REPORTERS_ANYONE`, `_USERS`, `_OFF`), `hide_after`, `max_links` (0 is none), `repeat` (a rate or `off`); see [moderation.md](moderation.md) | nothing waits, anyone reports, `off` |

  `Update` changes the fields it names. `origins`, `retention`, `features`, `limits`,
  `moderation`, `files`, `notifications`, `render`, `member_rooms` and `direct` are replaced whole, and one sent empty is emptied (`typing` and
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

  `boards` of `Issue` limits a key to boards of its tenant, by their ids, 100 at most; what is not
  the id of a board that the tenant has is refused, and so is a prefix with a `*`, which the directory file takes:
  ids here are UUIDs, whose beginnings group nothing. **None is every board**, those made later too, so a program that
  means to limit a key must see to it that its list is not empty. It cannot be changed: issue another key.
  An erased board stays in the list, and a key whose boards are all erased signs in to none.
- **Entitlement** and **TenantUsage**: what levyan granted a tenant, copied, and what the
  tenant used when it was last asked ([billing.md](billing.md)). Nobody writes them by hand.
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

## Billing

flux charges nobody and has no plans of its own. Where `billing.levyan` is filled in, the control
plane reports what each tenant uses to [levyan](https://github.com/lesomnus/levyan) and lets it
do what levyan grants; [billing.md](billing.md) has all of it. **Without it a tenant may do
everything**, and nobody is asked what it uses.

`BillingService/Get {tenant}` answers a tenant's administrators for their own, and an operator for
any: what it was granted, what it uses, and from levyan its plan, what the month comes to so far and
the statements before. `List {limit}`, the operator's, is all tenants, those that need a look first.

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
  "userIds": false,
  "write": "anyone",
  "react": "anyone",
  "pin": "writers",
  "presenceList": "off",
  "origins": ["https://www.example.com"],
  "retention": {"maxAgeSeconds": 0, "maxEvents": 0, "maxBytes": "0"},
  "features": {"typing": false, "presence": false, "roomList": false, "files": false, "search": false, "notifications": false},
  "files": {"maxBytes": "10485760", "maxCount": 10, "types": ["image/*", "audio/*", "video/*", "application/pdf", "text/plain"], "upload": "users"},
  "notifications": {"level": "all", "autoFollow": false, "windowSeconds": 60, "pauseSeconds": 600, "daily": 20, "snippet": false, "digestHour": 0},
  "render": {"format": "markdown", "images": false, "previews": 0, "previewImages": "link", "polls": "off", "vote": "users", "reactions": []},
  "access": "open",
  "memberRooms": {"create": "off", "max": 20},
  "direct": {"from": "off", "anonymous": false, "maxPeople": 8, "staff": "reported"},
  "limits": {"participant": "", "room": ""},
  "moderation": {"mode": "none", "reports": "anyone", "hideAfter": 0, "maxLinks": 0, "repeat": "off"},
  "anonymousSecret": "I+QY4+nlQy+vGLIi/8tKmXBOwlCqHZvn88xlyBn4GnQ=",
  "dateUpdated": "2026-12-25T02:31:05.428293Z",
  "restricted": "",
  "webhooks": true
}
```

`preset` is `comments` or `chat`; `anonymity` is `tenant`, `board`, `session` or
`off`; `write` and `react` are `anyone`, `users` or `writers`, and `pin` is `writers` or `moderators`,
an empty one being `writers`. `presenceList` is `off`, `optional` or `required`, and empty is `off`. An empty rate in `limits`
is for the message server's default; `repeat` is never empty. `mode` is `none`,
`hold_anonymous`, `hold_all` or `hold_links`, and `reports` is `anyone`, `users` or `off`. In `files`, 0, an empty
list and an empty `upload` are the message server's defaults, as of a board from before there
were files; `upload` is one of those of `write` otherwise. **`maxBytes` is a string.** `anonymousSecret` is base64 of the bytes that key the HMAC.
In `notifications` `level` is `off`, `mentions` or `all`, and an empty one or 0 is the message server's default as well.
In `render` `format` is `plain` or `markdown`, `previewImages` is `link`, `proxy` or `none`, and `polls` is `off` or one of those of
`write`, as is `vote`; an empty one is the default, which is `markdown` for `format`: a board whose format nobody chose has it empty. It is not a matter of the plan.
The answer has the same object as `content` too, its name before v0.1.0, for message servers from before that; it is to be removed in v0.2.0.
`access` is `open` or `members`; here it stands by itself, and in the board it is in `member_rooms`. `create` is `off` or one of
those of `write`, `from` is `off`, `users`, `shared` or `staff`, and `staff` is `reported` or `all`. Empty and 0 are the defaults
here, too, and none of it is a matter of the plan.
`features` are the board's that are [granted](billing.md#grants) to the tenant. `restricted` is `billing` while
nothing may be written, and empty otherwise; take any other word as read-only too. `webhooks`
is whether the tenant has them.

**`GetTenant`** `{"id": "<tenant id>"}`

```json
{"id": "01a2ab09-…", "alias": "acme", "anonymousSecret": "I+QY…GnQ=", "restricted": "", "webhooks": true}
```

**`GetKey`** `{"kid": "<kid>"}`

```json
{"kid": "01a2ab0a-…", "tenant": "01a2ab09-…", "alg": "EdDSA", "publicKey": "-----BEGIN PUBLIC KEY-----\n…", "secret": "", "boards": []}
```

`alg` is `EdDSA`, `ES256`, `RS256` or `HS256`. With HS256 `publicKey` is empty and
`secret` is base64 of the HMAC key; with the others it is the other way round.
`boards` are the ids of the boards that it is for, and empty is every board of the tenant.

**`GetChanges`** `{"since": "<next of the answer before>"}`, or `{}` to begin

```json
{"boards": ["…"], "tenants": ["…"], "keys": ["…"], "next": "2026-12-25T02:31:13.07Z", "all": false}
```

What was made, changed or erased at `since` or later, for a cache to drop. For a
tenant listed, drop its boards and keys as well: it may have been closed, or its
secret replaced, or what it is granted may be another. `all: true` means more than 1000 of a kind changed: drop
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
