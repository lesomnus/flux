# The consoles

One web application, in `console/`, served by the control plane at every tenant's
name. Who signs in decides what it is: a customer's staff see their own tenant, and
the deployment's operator sees all of them as well. It has no server and no
database of its own. It calls two things from the browser:

| what | where | as whom |
| --- | --- | --- |
| boards, keys, tenants, billing, who is signed in | the control plane, same origin, `/flux.<Service>/<Method>` | the session cookie |
| rooms, messages, bans, roles, usage, the staff log | the message server's `/v1/admin`, another origin | a staff pass from `StaffService/Pass` |

A pass is held in the page's memory, for 5 minutes, and is asked for again before
it ends or when it is refused. No token is in the browser's storage; the chosen
theme, the language and the time of the last sign-in are. So is a `flux.seed` once
somebody has tried a board out: it is who they are there as an anonymous visitor.

It is in English and Korean: the first of the browser's languages that it has, or the
one chosen at the bottom left, which that browser remembers. What a server says when it
refuses something is in English in either.

What a person may not do is not shown, going by `StaffService/Me`. That is for
their convenience: the two servers refuse it in any case.

## A customer's staff

![Boards](console/boards.png)

| screen | what for |
| --- | --- |
| Getting started | comes up once when there is no board, and can be skipped: make a board, copy its snippet, add a key if you have users to sign in, write in the very tag that visitors get, comments or chat by the kind of the board, and see the message arrive as staff see it. A board's overview leads back to it |
| Boards | make one, change every setting of it, who may pin, whether [a room tells who is in it](protocol.md#who-is-here) and whether readers get [the ids of your users](security.md), files, search, formatting, previews of links, polls, allowed reactions, [rooms for members and conversations](private-rooms.md) among them, copy its id and the snippet that embeds it (a tag, React or plain JavaScript), delete it |
| Rooms of a board | look one up by the beginning of its name; set one up, for announcements, for members only or neither, before anybody writes; list the conversations alone |
| A room | read it, removed messages as removed; remove a message; ban or mute who wrote it; pin and unpin; open the files of a message; its own rule for who writes, who reacts and what waits, with one button for announcements; its slow mode; close, reopen, delete; close a poll, take the previews off a message, and, for administrators, [write as the site](content.md#messages-of-the-site) |
| Members of a room | who reads it and from where, the name it shows; who is in it, added a line each by the site's own user id or a participant id, or taken out. Administrators only, but moderators see who is in a room for members |
| A conversation | who is in it. Its messages come only after a click, as that is in the staff log, and only what was reported where the board says so. Administrators begin one from the page of a participant or the rooms of the board, between two participants or more: staff are none themselves, so they add their own user id at the site or [write as the site](content.md#messages-of-the-site) |
| Emoji | of one board, or of all boards of the tenant: add one, give it another image, delete it |
| Guard of a board | [what it does against abuse](moderation.md#against-abuse): slow mode, a daily limit, newcomers, flood detection, a challenge for anonymous visitors, a check of your own, each with what it cannot do. Each is saved on its own, says whether it was set here or is the default of the deployment, and goes back to that. The secret of a check is shown once |
| Blocklist of a board | add words, many at once; say what each does; delete them |
| Import | administrators only, from the rooms of a board or a room: takes one room of a file, an export of flux or [lines like it](protocol.md#moving-in), into a room, and says how much was imported, was there already, is about nothing in the room, or is older than the board keeps. The files of Disqus, WordPress and others are read by the [command](import.md) alone, which the page shows |
| Waiting messages | what waits for approval and why; approve or reject one or many; only those of one cause. Under “From a shadow ban” is what shadow-banned participants sent, which waits for nobody and is not in the number |
| Reports | the reported messages with their reasons; dismiss the reports or remove the message |
| Search | find messages by pieces of words, on the boards that have search ([search.md](search.md)), by board, room and who wrote them |
| Webhooks | add one and get its secret, shown once; turn it off and on, send a test, see the deliveries of the last day; how to check a signature |
| Keys | issue one from a public key, or an HS256 secret that is shown once, for all boards or for those chosen, which stays as it is; see which boards each is for; rename, revoke; how to sign a user token |
| Participants | find one by name, by participant id or by the site's own user id; what they wrote, their bans and roles. The page of a user id is there before they ever wrote. Remove everything they wrote, on all boards or one, all of it or the last hour, day or week, and ban or mute them with it. Export what there is about them, or erase it |
| Bans and mutes | make one for all boards, a board or a room, with an end or without; lift it. A [shadow ban](moderation.md#shadow-bans) is for all boards or one, and the dialog says what it does not hide |
| Roles | give or take away writer and moderator, by participant or by the site's own user id |
| Analytics | messages, people, replies, reactions, connections by day, when in the week messages are written, what waited, was reported or removed, the busiest rooms and the users who wrote the most: of all boards, and on a board's own page of that board. 7, 30 or 90 days, or a year. Every chart has a table, and each part is saved as CSV ([analytics.md](analytics.md)) |
| Usage | events, active participants and bytes a day, and totals by board, those of files apart |
| Plan and usage | only where tenants are [billed](billing.md): the plan, use against its limits, what the month comes to so far, the statements before, payments that failed and what follows. From 80 % of a limit, and while a bill is unpaid, a notice is on every page. What is not in the plan is switched off in the board's settings |
| Staff log | who did what at the message server |
| Data | export everything of the tenant |
| Change history | who created, changed or deleted boards and keys, and which settings, from the control plane's trail |
| Staff | the customer's people who have signed in here, and a link to roster, where people are managed |

Beside Waiting messages and Reports is how many there are, up to `100+`, asked for once
a minute.

A moderator (`flux-moderator`) has no keys, no webhooks, nothing of the bill, no staff log, no change history,
no exports and no erasing, and no way to change a
board or a room's rule, to delete a room or to give a role, though they see who has
one. They read, search, approve, reject, remove, pin, ban and mute, remove everything of a participant, keep
the blocklists, set the slow mode of a room, and close and reopen rooms. They see the guard of a board and do not change it.

![Getting started](console/start.png)
![Trying a chat](console/start-chat.png)
![A room](console/room.png)
![Search](console/search.png)
![Waiting messages](console/held.png)
![Guard of a board](console/guard.png)
![A shadow ban](console/shadow.png)
![Removing everything of a participant](console/remove-all.png)
![Reports](console/reports.png)
![Analytics](console/analytics.png)
![Import](console/import.png)
![A poll, and a message of the site](console/poll.png)
![A room for members](console/room-members.png)
![A conversation, as staff see it](console/conversation.png)
![Usage](console/usage.png)
![Plan and usage](console/billing.png)

In Korean:

![요금제와 사용량](console/ko-billing.png)
![보드 설정](console/ko-board-settings.png)
![보호](console/ko-guard.png)
![승인 대기](console/ko-held.png)
![메시지 검색](console/ko-search.png)
![참여자](console/ko-participant.png)

## Personal data, and leaving

- **Export their data**, on a participant's page, saves what the message server has about one
  person as lines of JSON. It is whole only if its last line has the `kind` `end`: the page
  looks, says so when it is not, and puts `incomplete` in the name of that file.
- **Erase this person** asks for their name to be typed and then calls the server until it is
  done, showing how much went. Closing the dialog stops it, and it can be gone on with. The
  dialog lists what stays, as the [protocol](protocol.md) has it: what others quoted, bans and
  roles, the staff log, webhooks that were sent, and backups.
- **Remove everything they wrote** is not that: it takes what they sent, for after an attack, and leaves
  the participant. Closing the dialog stops it as well; gone on with in the same dialog it does not ban a second time.
- **Export everything**, under Data, is the same for the whole tenant. Boards and keys are not
  in it, and files are links.
- **Remove this tenant's messages** is the operator's, by typing the tenant's id. Closing a
  tenant erases nothing and can be undone; this erases what the message server stores for good,
  and leaves the boards and keys. Close the tenant first, or people go on writing.

## The operator

An operator is of the tenant `roster.operator` names (docs/control.md).

| screen | what for |
| --- | --- |
| Tenants | every customer with what it stores and when it was last active, marked when it has reached a limit or a bill is unpaid |
| Billing of tenants | only where they are billed: use and state of all, those that need a look first, and the commands with which prices, plans and payers are set at levyan |
| A tenant | its usage and state; close and reopen it; replace the secret anonymous identities come from; remove all of its messages; and all of the screens above, for that tenant |
| Activity of tenants | the tenants with the most messages, and the analytics of all of them together |
| Usage and servers | usage of the deployment, the figures of the message server that answered, and what the control plane was configured with |

![A tenant](console/tenant.png)
![Billing of tenants](console/accounts.png)
![Usage and servers](console/deployment.png)

## Serving it

Build it and tell the control plane where it is:

```sh
cd console && npm ci && npm run build        # writes console/dist
```

```yaml
# control/flux.yaml
console:
  dir: ../console/dist
  message_server: https://msg.example.com
  roster: https://{tenant}.roster.example.com
  files: [https://acme-files.s3.eu-central-1.amazonaws.com]
```

| setting | environment | |
| --- | --- | --- |
| `console.dir` | `FLUX_CONSOLE_DIR` | the built files. Empty: a page that says there is no console |
| `console.message_server` | `FLUX_CONSOLE_MESSAGE_SERVER` | the message server as a **browser** reaches it. Empty: boards and keys only |
| `console.roster` | `FLUX_CONSOLE_ROSTER` | where people are managed, `{tenant}` being the tenant's alias. Empty: no link there |
| `console.files` | `FLUX_CONSOLE_FILES`, a JSON list | where images of messages come from, if not from the message server: the bucket as browsers reach it, and the host of `FLUX_FILES_URL` if that is its own. Images from elsewhere open by their link only |

The page reads the ones that it needs from `/console.json`, which anybody can read and which holds no
secret. The message server has to ask this control plane (`FLUX_DIRECTORY=remote`,
docs/msg.md), or it does not know the passes.

An image with the console in it, once built:

```sh
docker build -t flux-control --build-context console=console/dist control
docker run -e FLUX_CONSOLE_DIR=/usr/share/flux/console …
```

Without `--build-context` the image has no console.

The page comes with a `Content-Security-Policy` that lets it run its own scripts
only, call its own origin and the message server's, WebSockets included, and show images
of those, of `console.files` and of files about to be sent (`blob:`). It cannot be framed.

The build has the tags in it, `/flux-elements.iife.js` and `/flux-elements.js` with the parts
that these load from next to them, for anybody to load (`Access-Control-Allow-Origin: *` on
`/flux-elements.*` alone), so the snippet of a board works on any page as it was copied. For a
real site, copy `/flux-elements.all.iife.js`, which is all of it in one file, to the site: then the comments do not depend on the control plane being up,
and an upgrade does not change them unasked. `/flux-elements.count.iife.js` is
for pages with [counts alone](../sdk/README.md#counts-alone). A CDN will do once the packages are on npm.

## Working on it

The whole stack with the console in it, then `https://acme.flux.localhost:18443`
as `alice` or `mia`, or `https://ops.flux.localhost:18443` as `olga` (the password
is in docs/control.md):

```sh
(cd console && npm ci && npm run build)
docker compose -f deploy/compose.full.yaml -f console/compose.yaml up --build -d
```

A build is seen after a reload. `npm run dev` has instead a page that changes as you
type; these tell it what to call:

| variable | |
| --- | --- |
| `FLUX_DEV_CONTROL` | the control plane to pass calls on to, `http://127.0.0.1:18080` if not set |
| `FLUX_DEV_AS` | with `auth_plain` there, who to be: `@acme/admin` |
| `FLUX_DEV_COOKIE` | or the cookie of a session, copied from a browser |
| `VITE_FLUX_STAFF_TOKEN` | a token of the message server's own, for one that does not ask a control plane. Not looked at in a build |

`npm test` runs the data layer and the pages against stand-ins. `npm run e2e` puts
the stack up under a project of its own, signs in as `alice`, `mia` and `olga` in a
headless browser, goes through the console in both languages and takes the stack down.
CI runs it at night and when asked to (`console-e2e.yml`), not on every push, as it builds
roster. `SHOTS=dir` keeps pictures; those with Korean need a font that has it, such as
`fonts-noto-cjk`.

What a person reads is in `src/i18n/en.tsx` and `ko.tsx`, and nowhere else. `t` is the
language in use: read it while rendering and not at the top of a module, where it stays
what it was. A message that is missing in Korean does not typecheck, and a test looks for
empty and untranslated ones. Numbers, dates and durations go through `src/format.ts`.

The client of the message server is `@lesomnus/flux-admin`, taken from its source in
`sdk/packages/admin` (an alias in `vite.config.ts` and `paths` in `tsconfig.json`), and
`npm run elements`, which `build` and `dev` run first, builds the tags from
`sdk/packages/elements` into `public/`. Neither needs `npm ci` in `sdk/`. After a change of
the tags while `npm run dev` runs, run `npm run elements` again.

The client of the control plane is generated from `control/proto`:

```sh
cd control && (cd ts && npm ci) && PATH=$PWD/ts/node_modules/.bin:$PATH go tool pd gen --ts .
```

## Limits

| limit | how far off |
| --- | --- |
| a change of a board | the control plane has it at once, the message server when its copy is read again (docs/msg.md) |
| a role taken away at roster | the pass works for up to 5 minutes more |
| usage | about 10 seconds behind; days are of UTC |
| analytics | a minute or two behind, and the page says up to when; days and hours are of UTC. The lists show 20, and the CSV has those 20. The rest is in [analytics.md](analytics.md) |
| plan and usage | use as the control plane last read it, minutes behind ([limits.md](limits.md), the rows that begin with "billing"); amounts are asked of levyan when the page is opened. The notice is asked for once a minute |
| billing of tenants | the 1,000 that need a look most |
| the figures of a server | of the one that answered. Several servers are not added up |
| names of deleted boards | not kept: usage and the log show the beginning of the id |
| two people changing one board | the second is told that it has changed, and starts from what is there now |
| lists | a page at a time, with a button for more. Waiting messages, reports and deliveries load again every 20 s while only the first page is shown and the tab is visible; nothing else refreshes by itself |
| the numbers of waiting messages and reports | up to a minute behind, and `100+` for more than 100 |
| deciding on many messages | 100 a call, one after the other. When one fails the rest are still decided on, and the page says how many were not |
| images in messages | loaded when somebody presses Show, at full size, as flux makes no small ones |
| previews of links | shown as text; their pictures are not loaded, since the pages are strangers' |
| emoji of all boards | their pictures come from the list of the first board, so a tenant without boards sees names alone |
| messages of the site | text alone. Polls, answers and times to go away are in the [API](protocol.md#messages-of-the-site) |
| imports | one room at a time, in calls of up to 1000 lines or 4 MiB. The file is read in the browser, twice, and the page has to stay open; stopped or failed, the same file again goes on where it was. For a whole board use `flux import flux` |
| exports | go through the browser, which has to hold them: for many gigabytes use `flux export` on the server. The page has to stay open |
| erasing a person, removing a tenant's messages | go on while the dialog is open, and stop within a call when it is closed. Somebody who writes meanwhile makes it longer |
| bans on a board with a new identity each session | an anonymous visitor is somebody else after a reload. The page says so where one bans |
| search | what waits, was hidden or was removed is not found; a page may be short with more to come. The rest is in [search.md](search.md) |
| the script of the tag | loaded from the console by the snippet. It is asked for again on each page (`no-cache`, answered 304), and comments are missing while the control plane is away |
| trying a board out | leaves a room `try-it` with what was written. It cannot be sent where the board does not allow the console's address or anonymous writing |
| change history | which settings, not from what to what. Of the plan it says that a grant changed or ended, one line for each, and not which: the trail does not keep that. Plan and usage shows what is granted now |
| notifications of a board | whether the message server can send push messages (`FLUX_PUSH_CONTACT`) is not known here; the page says that it has to be set |
| what waits on a deleted board | stays in the list until it is decided on or 30 days old |

## Not here

- Making a tenant, inviting people, giving them their staff roles: at roster.
- Writing a message, but for trying a board out. Staff take part through the site like anybody else.
- Changing the configuration of a server: it is shown and is changed in its file.
- Graphs of a server over time.
- Changing the address, the kinds or the secret of a webhook: add another and delete it.
- Languages other than English and Korean.
