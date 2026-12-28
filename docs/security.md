# Security

Who must not be able to do what, what an attack on the code found, what is left, and
what to set before anybody uses a deployment. How far each number may be off is in
[limits.md](limits.md); a limit that is soft on purpose is not a finding here.

## Who is who

| | has | may | must not |
| --- | --- | --- | --- |
| **visitor** | a browser, any seed they like, a user token if the site signed them one | read and write as the policy of the board and the room says, take back what is theirs | see or change anything of another board or tenant, be somebody whose seed or token they do not have, see what is held or hidden, run script on anybody's page through flux, take the server down with cheap requests |
| **another site's page** | the visitor's browser | what a visitor may, on boards that allow its origin | use what the visitor has at your site: there are no cookies at the message server, and seeds and tokens are in the storage of your origin |
| **tenant staff** | a static token or a pass of 5 minutes | moderate; as admin also grants, webhooks, exports, erasure; all in their tenant, or with a static token that has `boards`, on those alone | reach another tenant, or boards that are not in the `boards` of their token, or addresses inside your network through a webhook; as moderator do what is an admin's |
| **tenant backend** | the key that signs user tokens | say who users are, and which are writers and moderators | do so for another tenant's boards, or for boards that are not in the `boards` of its key |
| **operator** | an operator's token, or the role `flux-admin` in the operator's tenant | everything, over all tenants | there is nothing they must not: the database is theirs |
| **on the network** | a place between | | read or change anything, which is TLS's job and not flux's: flux speaks plain HTTP and expects a proxy |

Three things are trusted without a check: the control plane, the database, and NATS. Who
can publish on NATS can put any event in front of any open page and close anybody's
sockets; who holds the directory's token reads every tenant's secrets and can sign
staff passes.

## Findings

A review of the code at `18f4735`. Each was made to happen before it was fixed, and has a
test now, most of them in `msg/api/security_test.go`. Severity is of a public deployment.

| | severity | what was possible | status |
| --- | --- | --- | --- |
| 1 | high | One event with `content` nested some 9,998 levels deep, from anybody who may write, made every page it was on an empty answer, for readers and staff, until it was off that page: Go reads 10,000 levels and writes no more | fixed: 100 levels |
| 2 | medium | A client that asked and never read the answer kept a goroutine and up to 16 MiB for good, without a session on a public board | fixed: 2 minutes |
| 3 | medium | At the control plane, an administrator of one tenant could write a person under the identifier of somebody of another tenant who had not signed in yet. That person then belonged to the wrong tenant and could do nothing. It takes knowing the identifier | fixed: people are the operator's to write |
| 4 | medium | `auth_plain`, which believes any caller, could be served on any address | fixed: `serve` refuses all but loopback |
| 5 | low | Made-up staff passes took all 64 places for calls to the control plane, and boards that were not in memory were `unavailable` | fixed: 8 places of their own |
| 6 | low | A socket whose session had ended was still served, writes included, for up to some 15 s when it did not read its goodbye | fixed |
| 7 | low | A display name could turn the text after it around, or be invisible | fixed |
| 8 | low | The log had signed URLs of the bucket when it could not be reached, good for a minute. A NATS URL with a mistake in it was printed with its password at the start | fixed |
| 9 | low | Webhooks reached `168.63.129.16`, which is a public address and Azure's own to every machine there | fixed |
| 10 | low | A made-up cursor of `order=top`, and a `to` of the year 1 in usage, were answered `unavailable` and logged as errors | fixed |
| 11 | info | Answers did not say `nosniff`; the secrets of the examples were taken without a word | fixed: the header is there, and the server warns at the start |

## What is left as it is

- **Whoever writes has flux ask a page**, on boards with previews. It asks `http` and `https` on ports
  80 and 443, without cookies, credentials or a proxy, and only addresses of the internet: the guard is that of
  webhooks, so private, loopback, link-local and shared ranges and the metadata services it knows are out. It looks
  at the address at the moment of connecting, after the name was resolved and for each redirect again, so a name that
  changes its mind (DNS rebinding) has nothing to gain. That is by how it is made: the tests try
  addresses in many spellings, and none runs a name server that lies. What is left: a page learns the
  address of your server, public addresses of yours that are not meant for strangers need a
  firewall as with webhooks, and 60 pages a minute can be asked of a host by each server. `FLUX_PREVIEWS=false` ends it.
- **Images of previews are loaded from where they are**, by default. A writer can so learn the address and
  browser of all who read, and when. `preview_images: proxy` or `none` prevents it, as leaving
  `images` off does for the markup. The avatar of a message of the site is loaded the same way, but the site chose it.
- **The URL of an image through flux does not end.** It is signed with a key made of the tenant's secret, for one image
  and one board, and gives who has it that image and nothing else, private board or not. Only a new secret of the tenant ends
  them, or `preview_images` set to something else.
- **Messages of the site skip every check**: policies, closed rooms, rates, blocklists, moderation. An
  `admin` token that leaks can so write anything to all, in the site's name. Each one is in the staff log.
- **The name of a `system` sender is free text**, and may be that of a user. No visitor can be the
  sender of one, so the pages have to show `sender.kind`, or a bot named "Ann" looks like Ann.
- **`user_ids` of a board shows your users' ids to every reader**: the `sub` of their tokens, with all that they
  wrote, before it was turned on as well. With `public_read` that is everybody, and what they read they keep, so turning it
  off takes nothing back. It is off by default. Leave it so where that id is an e-mail address, or is
  taken for a secret anywhere. Without it nobody gets from a participant id to the user but who guesses the user's id: `p_...` is a hash without a key.
- **`presence.list` of a board shows who is in a room to every reader of it**, by name and at the moment they come and go, also to
  scripts that keep a record of it. With `public_read` that is everybody, with no token. `required` shows who is connected to flux with a user token, and proves
  nothing about who saw what the room is about: anonymous visitors are only counted, and whoever gets the content another way is
  not there at all. Put the content behind the same check that opens the session.
- **Spoilers are for politeness.** The text is in every read, webhook and export; only notifications leave it out.
- **Messages are not end-to-end encrypted**, direct ones neither: the operator, exports, webhooks and
  backups have them as text. What staff see of them is a setting ([private-rooms.md](private-rooms.md)).
- **Somebody let in to a private room by their user token** stays until their session ends.
- **A file can be replaced for 15 minutes** by its sender, with a bucket: also after staff
  approved the message. The upload link is the bucket's and cannot be taken back. With a
  directory it ends with the message.
- **An upload link of a directory can be used many times at once**, each with its own
  temporary file, so the disk needs room for more than the sizes that were asked for.
- **Secrets that are kept as they are**, since they are needed as they are: a tenant's
  secret and its HS256 keys (in the control plane's database or the directory file, and in
  the memory of the message server), the secrets of webhooks and the VAPID keys of tenants (in the
  message database). Who has a VAPID key and the address of a browser can push to it.
  Prefer EdDSA, ES256 or RS256 keys, of which flux has the public half alone. Static tokens
  can be given as `token_sha256`.
- **A key with `boards` is of a tenant still.** On its boards it can say that somebody is any user of the tenant, so
  the app that has it can see and change whom that user blocks, which counts on all boards.
- **A `staff` token with `boards` is of a tenant still**, though all calls about the whole tenant are refused. On its
  boards an `admin` can put any user of the tenant in a room, begin conversations between them, and import messages in
  the name of any of them. It sees the tenant's emoji. What apps of one tenant still share with such tokens:
  - *Names.* Whoever bans, grants a role to or adds a user of the tenant gets the display name that flux has of them, though they were
    never on that board. Whether and when they were on others is not told.
  - *Bans from the whole tenant* hold on every board, and the token can neither see nor lift them.
  - *Webhooks* are 20 for the tenant, so one app can leave none to the others. An `admin` with `boards` can have flux `POST` to whatever
    `FLUX_WEBHOOKS_ALLOW` allows, as with a hook of the guard.
  - *The staff log* has what each did, and is for admins of the whole tenant.

  Without `boards`, a token is over the boards of all apps of the
  tenant, and so is a pass of the control plane.
- **A user token and a session are bearer tokens.** Who has one is that person until it ends:
  an hour for a session, and nothing takes back a single one. Rotating
  `FLUX_SESSION_SECRETS` ends all.
- **Script on your page is the visitor.** The seed and the session are in reach of whatever
  runs there.
- **An empty `origins` lets any page use the board.** Origins stop pages, and not programs,
  which send whichever they like or none.
- **The address of a push subscription is taken from the browser**, so flux sends only to hosts it knows
  ([msg.md](msg.md#notifications)). Who knows an address can unregister it, or have their own notifications go there.
- **Bans hold back nobody who makes a new seed**, and do not stop reading.
- **Ids that count up** (`id` of bans, grants, held messages, webhooks, and within cursors)
  are counted over all tenants and tell roughly how much goes on at the deployment. None
  of them is good for anything in another tenant.
- **Names of rooms** are compared byte by byte: two that look the same may be two rooms.
- **Guesses at staff tokens** are not slowed down, which is why they have 32 characters or
  more.
- **The control plane's listeners** bound the time for the head of a request and not for its
  body or the answer, since streams go over them. Its proxy should.

## Not confirmed

- Random UUIDs as board ids each cost a call to the control plane. With a slow control plane,
  enough of them should fill its 64 places as passes did in finding 5. The rate of sessions
  per address and the proxy hold it back; it was not measured.
- Payday's and roster's own code, sign-in included, was read where flux depends on it and not
  attacked.

## Before anybody uses it

1. **Make every secret anew.** `openssl rand -hex 32` for `FLUX_SESSION_SECRETS`
   (`2026a:<secret>`), the directory's token, tenants' secrets and staff tokens. Nothing from
   `deploy/` is for production. The server logs `NOT FOR PRODUCTION` for what it recognizes:
   see that it does not.
2. **Give secrets by the environment**, not by flags, which other users of the machine and
   `/debug/pprof/cmdline` show.
3. **TLS in front of everything**, by a proxy that also limits reads and slow clients. Set
   `FLUX_CLIENT_IP_HEADER` to a header that this proxy overwrites or appends to, and let
   nobody reach flux around it.
4. **Keep inside**: PostgreSQL, NATS (with a user and a password, or credentials),
   the directory's listener (`directory.addr`, with `directory.tls` when the network is not
   yours alone), and `FLUX_DEBUG_LISTEN`, which asks nobody who they are.
5. **`/v1/admin`**: block it in the proxy where only your backend uses it. Leave it open when
   the console is used from the internet.
6. **No `auth_plain`**; `roster` with `origin: https://{name}`, without which cookies go over
   plain HTTP. `roster.insecure` only on a network of your own.
7. **`FLUX_WEBHOOKS_PRIVATE` off.** The guard knows private addresses; public ones of yours
   that are not meant for customers need a firewall. For apps of your own on private addresses
   set `FLUX_WEBHOOKS_ALLOW`, as narrow as it goes: the admins of every tenant, those of some boards included, can have flux
   `POST` to all that is there, and see the status of the answer.
8. **Files on a host of their own**, `FLUX_FILES_URL`, and a private bucket whose key may do
   only what [files.md](files.md) lists.
9. **Set `origins`** on every board, `upload: users` unless visitors must upload, and a
   `moderation.mode` where strangers write.
10. **Back up** the database as something that holds secrets and people's words.
