# The flux protocol, v1

What a client says to the message server and what it hears back. The server
(`msg/`), the SDK (`sdk/`) and the bench (`bench/`) are all written against this
page; when one of them needs something that is not here, this page changes first.

Everything is JSON. Times are RFC 3339 UTC strings. Unknown fields are ignored
by both sides.

## 1. Names

| name | what it is | shape |
| --- | --- | --- |
| board | a group of rooms sharing one policy, issued by flux to a tenant | `[A-Za-z0-9_-]{1,64}` |
| room | one event log, named by the site that embeds it (a post id, `lobby`, ...) | 1..200 bytes of UTF-8 without NUL, path-escaped in URLs; not `.` or `..` |
| event id | chosen by the client, the idempotency key of a send | a UUID, lowercase canonical; UUIDv7 recommended |
| seq | the position of an event in its room, assigned by the server | integer, 1.., gapless as written, see section 7 |
| generation | which life of a room it is, see section 6 | an opaque string, or null while the room does not exist |
| participant id | who wrote | `p_` + 26 chars, derived from (tenant, kind, subject) |

A room does not exist until something is written to it. Reading a room nobody
wrote to answers an empty room with `head_seq: 0` and `floor_seq: 1`, and stores
nothing. Names that begin with `~` are flux's own, for the rooms of section 10: writing does not
make such a room. Staff may set a room up before anybody writes (section 9). `floor_seq > head_seq` always means that nothing is kept.

## 2. Sessions

```
POST /v1/session
{ "board": "demo", "seed": "<secret kept by the browser>", "user_token": "<jwt>", "name": "hint",
  "session": "<the token before this one>" }

200
{ "token": "...", "expires_at": "...", "expires_in": 3600,
  "participant": { "id": "p_...", "kind": "anon" | "user", "name": "...", "roles": [] },
  "can_write": true,
  "board": { "id": "demo", "preset": "comments" | "chat", "write": "...", "react": "...", "pin": "writers" | "moderators",
             "features": { "typing": true, "presence": true, "room_list": false, "search": false, "files": true, "notifications": false },
             "files": { "max_bytes": 10485760, "max_count": 10, "types": ["image/*", "application/pdf"] },
             "presence": { "list": "off" | "optional" | "required" },
             "access": "open" | "members", "member_rooms": { "max": 20 },
             "direct": { "from": "users", "max_people": 8, "staff": "reported" } },
  "challenge": null }
```

- `seed` and `user_token` are both optional. With neither, the session is a
  reader: `participant` is null and `can_write` is false, unless the board's
  anonymity is `session`.
- The token is opaque to clients and is sent as `Authorization: Bearer <token>`.
  It lives one hour by default; a client asks again with the same inputs before
  it ends. No token is revoked early. A ban does not wait for it: it refuses sends and
  renewals, and closes sockets, as soon as a process hears of it (section 9).
- `expires_in` is the life left in whole seconds, as is that of `ready` (section 6).
  Count from it: the visitor's clock may be wrong, and `expires_at` is by the server's.
- A participant who is banned from the board gets 403 `banned` instead of a session.
  Asking again without `seed` and `user_token` answers one that reads.
- `roles` and `can_write` count what staff granted on the whole board, next to what
  the user token says.

- `user_token` wins over `seed` when both are given. A `user_token` that does not
  verify is 401, as is one whose key is not for the board; one that says itself that it is for
  another board, or is of another tenant, is 403.
- `can_write` answers for the board's own policy. A room may override it, so what
  a room allows is in `GET R`.
- `render` says how messages of the board are drawn and what they may have in them:
  `{ "format": "markdown" | "plain", "images": false, "previews": 0, "polls": { "create": true, "vote": true } | null,
  "reactions": ["👍", ":*:"] | null }`. "Richer messages" in section 5 has them all.
  It has nothing to do with the `content` of a message, which is the site's own data (section 5).
- `content` is **deprecated**: the same object as `render`, by the name it had before v0.1.0. It is to be
  removed in v0.2.0, here and in `GET R`. Read `render`, and `content` only where `render` is absent, which
  is a server from before v0.1.0.
- `features.files` says whether messages of the board may carry files, and `files` what
  this participant may attach; it is null when that is nothing. "Files" in section 5.
- `features.notifications` says whether participants can be told of what they miss.
  "Notifications" in section 5.
- `challenge` is null, or what an anonymous participant has to prove before it writes:
  "Challenges" below. `can_write` does not count it.
- `session` in the request is optional: the token that this one follows. What was proven
  with it stays proven, if it is good still and of the same participant on the same board.
- `presence.list` says whether whoever reads a room is told who is in it: `off`, `optional`, where one may
  stay out of it, or `required`, where nobody may. **Tell your visitors that they are seen** where it is not `off`. "Who is
  here" in section 6. `features.presence` is the count alone; a board with a list has it too. A server that does not
  send `presence` has no lists.
- `access` is that of rooms which do not say. `member_rooms` and `direct` are null where this
  participant can make no rooms and begin no conversations. Section 10.
- `name` names an anonymous participant only. Without it the server makes one from
  the subject (`anon-7f3a`). A participant the site vouches for is named by the
  token's `name` claim, or `user-7f3a`. Names are cut at 80 characters, and lose
  control characters and those that turn the direction of the text. One with nothing to
  see in it is no name.

### Anonymous participants

The subject is `HMAC-SHA256(tenant secret, scope || 0x00 || seed)`, and the
board's `anonymity` says what the scope is:

| anonymity | scope | so |
| --- | --- | --- |
| `tenant` | empty | one seed is the same participant on every board of the tenant |
| `board` | the board id | the same seed is a different participant on each board |
| `session` | random, per call; the seed is ignored | a different participant every session. **A ban or a mute holds until they ask for another session**, which makes them somebody new |
| `off` | | anonymous sessions only read |

Whoever holds a seed is that participant. The SDK makes one at random and keeps
it in the browser's storage; a site may hand its own.

### Challenges

A board may ask anonymous participants to prove something once a session. Reading needs
none, and neither do users the site vouches for, nor those with a role. Until it is done
everything they send but redactions is `forbidden` with the `reason` `challenge`, and so
are reports and requests to upload; their typing signals are dropped. `challenge` in the
answer to `POST /v1/session` is one of

```json
{ "kind": "pow", "puzzle": "v1.1790000000.18.K7...", "difficulty": 18, "expires_in": 600 }
{ "kind": "captcha", "provider": "turnstile", "site_key": "..." }
```

- **`pow`**: find a text, 64 bytes at most, for which SHA-256 of `puzzle`, a `.` and the
  text begins with `difficulty` zero bits; counting up from 0 is as good as anything. Each
  bit doubles the work: 18 are 260,000 hashes on average, and by chance several times that.
  The puzzle is good for this participant alone, until it expires.
- **`captcha`**: show the widget of `provider` with `site_key`, and take the token it
  gives. `provider` is `turnstile`, `hcaptcha`, or whatever the board calls another one.

```
POST /v1/session/proof                 with the session's token
{ "puzzle": "...", "solution": "184467" }  or  { "captcha": "<token>" }
```

answers what `POST /v1/session` does, with a new `token` that ends when the old one would
have, and `challenge` null. Use that token from then on, in a new `hello` as well. A wrong
or late proof is `invalid` with the `reason` `proof`; `unavailable` is a captcha service
that does not answer: try again.

`POST /v1/session/challenge`, with the session's token and no body, answers
`{ "challenge" }` anew: for a puzzle that expired, or a session from before the board asked
for any. Both calls count against the address like opening a session.

### Participants the site vouches for

`user_token` is a JWT signed with a key the tenant registered. The header's `kid`
finds the key, and the key finds the tenant: a tenant named inside the token is
never read. Algorithms: `EdDSA`, `ES256`, `RS256`, `HS256`.

A key signs users in to every board of its tenant, or to some alone if it was registered so
([msg.md](msg.md#managing-boards-in-git)). On any other board its tokens are `unauthenticated`,
whatever they claim, when a session is opened and when it is renewed. A key signs nothing but user
tokens: `/v1/admin` takes credentials of its own (section 9).

| claim | |
| --- | --- |
| `sub` | required; the site's own user id. One participant per (tenant, sub), on every board |
| `exp` | required |
| `name` | display name |
| `roles` | any of `writer`, `moderator` |
| `board` | optional; when present the token is good for that board only |
| `rooms` | optional; names of rooms for members that the user is let in to for as long as the session lives, section 10. 50 at most, of 2048 bytes together, or the token is `invalid` |

## 3. Policy

A board says who may write, and a room may override it.

| value | who |
| --- | --- |
| `anyone` | every participant, anonymous ones included |
| `users` | participants the site vouched for |
| `writers` | participants with the role `writer` or `moderator`, from the user token or granted by staff (section 9) |

`react` governs `m.reaction` and `m.vote`; `write` governs every other type, except that either
one is enough for `m.redaction`, so that whoever may react can take it back. An announcement
room is `write: writers` with `react: anyone`. A moderator may redact anybody's
event; everybody else only their own.

`m.pin` and `m.unpin` take the role `writer` or `moderator` whatever the policy is, and
that the participant may write in the room. A board with `pin: moderators` takes `moderator` alone for
them; the default is `writers`, and no room overrides it. `can_pin` in `GET R` is what comes of it for
the caller, and `pin` in the session's answer is the setting; a server that does not send it has `writers`.

## 4. Events

```json
{ "id": "0199c3f4-...", "seq": 42, "type": "m.message", "ts": "...",
  "sender": { "id": "p_...", "kind": "anon", "name": "..." },
  "body": "plain text", "content": { },
  "target": null, "thread": null, "reply_to": null, "key": null, "relates_to": null,
  "mentions": [], "edited_seq": null, "redacted": false,
  "reactions": { "👍": 3 }, "reply_count": 0, "score": 0 }
```

| type | fields a client sends | effect |
| --- | --- | --- |
| `m.message` | `body` (<= 16 KiB), `content` (any JSON, <= 64 KiB, at most 100 levels of arrays and objects), `thread` (root id), `reply_to`, `mentions`, `mention_users`, `files`, `poll`, `silent`, `expires_in`, `previews` | a message; "Richer messages" in section 5 has the last four |
| `m.reaction` | `target`, `key` (<= 64 bytes) | one per (sender, target, key); a second is `already` |
| `m.edit` | `target` (the sender's own message), `body`, `content` | replaces what the target shows; the target's `edited_seq` is this event's seq |
| `m.redaction` | `target` | the target shows nothing and is `redacted`; redacting a reaction takes it back |
| `m.pin`, `m.unpin` | `target` (a message) | the target is among the room's `pins` (section 5), or is not any more |
| `m.vote` | `target` (a poll), `options` (numbers, from 0) | one per (sender, poll); a second is `already` |
| `m.poll_close` | `target` (the sender's own poll) | the poll takes no votes any more |
| `m.preview` | none: only the server writes it | what is behind the links of the target is its `content.previews` now |
| `m.hold`, `m.release` | none: only the server writes them | the target is hidden until staff look at it, or shown again; "Held messages" in section 5 |
| anything else, with a dot in it | `body`, `content`, `target` | stored and delivered as it is; flux reads no meaning into it |

The log is append-only: an edit, a reaction and a redaction are events of their
own with their own seq, so a client that follows the log by seq hears of every
change. `reactions`, `reply_count`, `score`, `edited_seq` and `redacted` on a
message are the server's summary of those events, current as of the read.
`score` is the number of reactions.

`target`, `thread` and `reply_to` are event ids. Details of the effects:

- `sender.name` is the name at the time of writing. `sender.kind` is `anon`, `user`,
  `staff` for what staff and the server do, or `system` for what the site's backend says
  (section 9). The last two are no participants. Only `system` may have `sender.avatar`. Of a participant whose data
  was erased (section 9) `id` and `name` are `erased`, whoever it was.
- `sender.user` is the site's own id of a `user`, the `sub` of its token, **on boards with `user_ids`**, which
  is off by default since everybody who reads the board reads it then. It is for a page to look up who wrote, as for
  a picture. It is on every event that is answered or told, of whatever age, and the same for every reader. It is absent where the
  board does not say so, and for every other `kind`, somebody whose data was erased, and the `voter` of a secret poll. The same
  boards have `user` on the `participant` of a session, of `ready`, of `typing` and of `votes`, and on members and the
  people of conversations (section 10). It may be missing from an answer when the server could not read it.
- `thread` names a top-level message; threads do not nest. `reply_count` counts
  the replies written, redacted ones included, since those are still listed.
  `reply_to` is stored without looking at what it names.
- An edit replaces `body` and `content` together: what it leaves out is gone.
- `m.reaction` targets a message or an event of a custom type. One target shows
  about 50 different keys at most; a new key past that is `too_large`.
- `m.redaction` targets anything but an edit or a redaction. The content of a
  redacted event and of its edits is erased from the log: `body` and `content` are null
  in every read from then on. Its reactions are
  dropped from the summary, and nothing can target it any more (`already` for a
  second redaction, `invalid` for the rest). A target that is not in the room is
  `not_found`. When it comes of an erasure its own `content` is `{ "reason": "erased" }`,
  and null otherwise: a client takes the sender's name off the target as well then.
- The server fills two fields on the redaction of a reaction, so that a client that
  never saw the reaction can still lower the count: `relates_to` is the event the
  reaction was on and `key` is the reaction's key.
- `mentions` lists participant ids, and `mention_users` the site's own ids of users it
  vouches for. The event has both as participant ids in `mentions`, without the sender
  and without repetitions; it is `[]` on what mentions nobody. A message names 20 at
  most, counted as sent; more is `too_large`. Nobody checks that they exist. An edit
  does not change them. What the mentioned hear is in sections 5 and 6.
- Pinning a message that is pinned, and unpinning one that is not, is `already`. A room
  has 10 pins at most, and one more is `too_large`. A redacted message is pinned no
  longer, nor is one that retention removed, without an `m.unpin` of its own. Pins and
  unpins can be neither redacted nor reacted to.
- `files` are what a message carries, absent on one that carries nothing. A message with
  files needs no `body` or `content`. An edit does not change them, and a redaction removes
  them. "Files" in section 5.
- `held` is `true` on an event that waits for staff, and absent on all others. Section 5,
  "Held messages", says who sees what of it.
- `poll`, `my_vote`, `options`, `previews`, `silent` and `expires_at` are absent where there is
  nothing to say. "Richer messages" in section 5.
- An event of a type nobody defined here is stored with whatever `target` it has. A
  type is at most 64 bytes.

## 5. HTTP

`R` is `/v1/boards/{board}/rooms/{room}`.

| | |
| --- | --- |
| `GET R` | `{ "head_seq", "floor_seq", "generation", "messages", "last_activity", "pins", "write", "react", "moderation", "closed", "render", "content", "can_write", "can_react", "can_pin", "read_seq", "refused", "slow_mode", "slow_wait", "access", "history", "title", "role", "direct" }`. `access` and what follows it are in section 10. From `can_write` to `refused` they are about the caller: what it can do counts its roles, bans and mutes, and is false without a participant. `refused` is `{ "code": "muted" \| "banned", "until": "..." }` for one who is muted or banned in the room, with `until` null when it is for good, and null for everybody else. `slow_mode` is how many seconds everybody waits between two messages in the room, 0 for not at all, and `slow_wait` how many the caller still has to, 0 for those who are exempt. `render` is that of the session's answer (section 3), so that a reader without a session knows how to show the messages; its `polls` then say what an anonymous participant may do. `content` is the same by its old name, deprecated as it is there. `pins` are messages like those of a list, without `my_reactions`, the last pinned first. `messages` and `last_activity` are as in `counts` below |
| `GET R/events?view=log&after=&before=&limit=` | every event, relations included, ascending after `after` or descending before `before`. What a client fills a gap with |
| `GET R/events?view=messages&order=new\|old\|top&thread=&cursor=&limit=` | messages only, with their summaries; top level, or the replies of `thread`. `next` is the cursor of the next page, absent at the end |
| `GET R/events/{event}/relations?type=&key=&cursor=&limit=` | who reacted to an event, its edits, and what else is about it, below |
| `POST R/events` | body is an event's client fields plus `id` and `type`; answers `{ "event", "duplicate" }`. The same `id` again answers the first event and `duplicate: true`; "Sending an id again" below |
| `GET R/held` | `{ "events" }`: what the caller sent to the room and is not in its log, the latest 50 first; below |
| `POST R/events/{event}/report` | `{ "reason" }`, optional, 1000 bytes at most: asks staff to look at the event; below. Answers `{ "reported": true }` |
| `POST R/files` | asks to upload a file, for a message to carry; "Files" below |
| `GET R/files/{file}` | `{ "file" }`: a file of a message, with a new `url` |
| `GET R/presence` | `{ "count", "participants", "truncated" }`: who is in the room now, "Who is here" in section 6 |
| `PUT R/read` | `{ "seq" }`; a participant's read-through position, which only moves forward and never past the head. Answers `{ "read_seq" }` |
| `GET /v1/boards/{board}/counts?room=&room=` | how much is in each of the rooms named, below |
| `GET /v1/boards/{board}/rooms?mine=1&order=recent\|name&cursor=&limit=` | rooms, below |
| `POST`, `PATCH`, `DELETE` and more | rooms for members, conversations and blocks: section 10 |
| `GET /v1/boards/{board}/unread?cursor=&limit=` | the caller's rooms with something new in them, below |
| `GET /v1/boards/{board}/mentions?cursor=&limit=` | the messages that mention the caller, below |
| `GET /v1/boards/{board}/notifications`, `PUT` | what the caller wants to be told of, below |
| `GET /v1/boards/{board}/follows?cursor=&limit=` | the rooms the caller follows, below |
| `GET R/follow`, `PUT` | `{ "following" }`: whether the caller follows the room, below |
| `POST /v1/boards/{board}/push`, `DELETE` | a browser to push to, or no more, below |
| `GET R/search?q=&before=&limit=` | the messages of the room with certain words, below |
| `GET /v1/boards/{board}/search?q=&room=&before=&limit=` | the same over the board, or in the room named |

Both lists of events answer `{ "events": [...], "head_seq": 42 }`. `view=log` adds the room's
`floor_seq` and `generation`, and takes `after` or `before`, not both; with neither it starts at the
oldest. `view=messages` adds `generation` and `next`, and is the default view, with `order=new` the
default order. A cursor is good only for the `order` and `thread` it came from.
With a session that has a participant, each event of `view=messages` also has
`my_reactions`, `{ "👍": "<id of the reaction>" }`: what the caller put there and
the ids to redact to take it back; absent when there are none. `read_seq` is null without a participant.

`head_seq` of `view=messages` is of the same moment as the page: the summaries on it
count every event up to that seq and none after it. So a client that hears of a
reaction while the page is on its way adds it when its seq is higher, and not
otherwise. The same goes for `my_reactions`.
With a session the page is that of the moment it was asked for, with all that was
answered before; without one it may be some seconds old, below.

`limit` is 50 when absent and at most 200. `floor_seq` is the oldest seq still
kept (section 8); a reader asking below it gets what is left.

A board with `public_read` answers the `GET`s of a room but `held`, `counts`, `search` and `rooms`
without `mine` with no token, and marks them
cacheable for a few seconds (`Cache-Control: public, max-age=2`). Nothing else is ever
cacheable: a `GET` with a token is answered with `Cache-Control: private, no-store`,
on a public board as well, and an error with `no-store`. These `GET`s have
`Vary: Authorization`, so a cache does not hand the one to who asks for the other.
Every other call needs a session, and a session is good
for the board it was opened for (403 elsewhere).

A board with `origins` refuses a request that carries any other `Origin` (403).

Errors are the HTTP status and `{ "error": { "code", "message" } }`:
`invalid` 400, `unauthenticated` 401, `forbidden` 403, `not_found` 404,
`already` 409, `too_large` 413, `rate_limited` 429, `unavailable` 503. `not_member` is 403: the
room is for its members (section 10). `banned` and
`muted` are 403, and have `until`, a time, unless it is for good. When `already`
is about a reaction the caller has already made, the error has `event_id`, the id of
that reaction; the same goes for a vote. Sending an id that another participant used in the room is `already`.

`restricted` is 403 as well, over HTTP and in the `err` of a socket: the board is read-only
for everybody for now, whatever their role, and nobody did anything wrong. Its `reason` says
why; there is one, `billing`: the bill of the tenant has long gone unpaid
([billing.md](billing.md)). It is answered to every event but `m.redaction`, and to
asking to upload a file; reading, taking back, reports and all of `/v1/admin` go on. It has no
`until` and no `retry_after`, as nobody knows when it ends: do not send again by itself, and
read `GET R` now and then: `can_write`, `can_react` and `can_pin` are false while it lasts. No
event tells of its beginning or its end. A later server may have other reasons. A client that
does not know the code takes it as the `forbidden` that its status is.

`rate_limited` for the pace of the caller alone has a `reason`: `slow_mode`, or `daily`
for as many messages as the board takes of one participant in a day. Count down to
`retry_after` instead of trying again. Both are about `m.message` only, so votes, reactions and edits take no turn, and participants
with the role `writer` or `moderator` are exempt.

`rate_limited` and `unavailable` have `retry_after`, in whole seconds, which over HTTP
is the `Retry-After` header as well; pages of other origins may read the header. For
`unavailable` it is a guess of 1 to 3 seconds, so that clients do not all come back at
once: wait longer each time. What is limited is what a participant sends to a board,
what everybody sends to a room, the sessions and the sockets opened from an address,
the typing signals of a socket, and searches. A refused send stored nothing, and is sent again
with the same `id`. A redaction does not count against its room, so that a flooded
one can be cleaned.

When a message is refused for what it says, the code is `invalid` and the error has a
`reason` to tell the writer: `blocked_word`, `too_many_links`, `repeated`, `newcomer_link`
(somebody new here sends no links yet) or `rejected`, for which `message` is what the site
has to say and may be shown as it is; for files `file_type` or `not_uploaded`; for a reaction `reaction_not_allowed`. Sending the same again is refused again.

### What relates to an event

A message says how many reactions it has. Whose they are is answered by

```
GET R/events/{event}/relations?type=m.reaction&key=👍&limit=50
{ "events": [ { "type": "m.reaction", "sender": { }, "target": "<event>", "key": "👍", ... } ], "next": "..." }
```

the events that have `{event}` as their `target`, the newest first by `seq`. `next` is the cursor of the
next page, absent at the end, and good only for the same `{event}`, `type` and `key`.

- `m.reaction`, `m.edit` and events of custom types are listed. `type` takes one of these alone, and `key`
  the reactions with that key; with another `type` it is `invalid`. Every edit is there, with the text it gave.
- **Only what still holds**: a reaction that was taken back is not listed, nor any other event that is redacted.
- **An event that is redacted has none**, as nothing can target it any more: it is `not_found`, like one that is not in the
  room, one of another room, and one from before a member joined who reads from there (section 10).
- Who may read the log of the room may read this, and gets of each event what `view=log` has of it: the edits of a hidden
  message have `held` and no text, and `sender.user` is there where the board shows it. Like the log it has the
  events of those whom the caller blocks, for the client to hide.
- **Votes are not listed**, of no poll, since who voted may be secret: `GET R/events/{id}/votes` has those of a `named`
  one. Neither are the other types that begin with `m.`: what they do shows on the message, as `poll`, `previews`,
  `held` and `redacted`, or in `pins`. To ask for one by `type` is `invalid`.
- Replies are not listed, for a `thread` or `reply_to` is no `target`: `view=messages&thread=` has those of a thread.

Staff have no such call; `view=log` of section 9 has all of it.

### Sending an id again

A client that does not know whether a send arrived sends it again with the same `id`, over
HTTP or a socket. One that the server knows in the room is answered with 200 (`ack`) and
`duplicate: true`, as it is now, and what came with it this time is not looked at:

| what became of the first | `event` |
| --- | --- |
| it is in the log | as it is now: with its `seq`, edited, or `redacted: true` without its text |
| it waits for staff | `held: true`, `seq: 0`, with its text |
| staff rejected it | `held: true`, `seq: 0`, `redacted: true`, without its text |
| nothing is known of it: it was never here, its sender withdrew it from the queue, or it is no longer kept (section 8) | it is a new event, `duplicate: false` |

An id that another participant used in the room is `already`.

**Whether the caller may send now is asked first**, so these are answered to a repeat too, and
do not say that the first was not stored:

- `invalid` or `too_large` for a request that is malformed, or for a reaction that the board does not take;
- `unauthenticated`, `not_member`, `banned`, `muted`, `restricted`, and `forbidden` in a closed room, by the policy of
  the room or of the board, by a block, or for want of a proof (`challenge`);
- `rate_limited` for sending too fast, or to a room that is too busy.

A client keeps the message and sends it again when that is over, or looks for its `id` in the
log and in `GET R/held`. What is asked after that does not refuse a repeat: slow mode, `daily`, blocklists and the other rules for
what is in a message, and its files.

### Held messages

A board may have messages wait for staff: all, those of anonymous participants, those
with links, or those with certain words. `moderation` in `GET R` is what is in effect in
the room: `none`, `hold_anonymous`, `hold_all` or `hold_links`; words are held whatever it
says, and it does not tell of them. Participants with the role `writer` or `moderator`
never wait.

**A message that waits is not in the log.** It has no seq, so nothing else on this page
changes for it: no list, count, mention or socket knows of it. It gets its seq when staff
approve it, and is an ordinary new event of that moment, `ts` included.

- `POST R/events` and `ack` answer the event with `"held": true` and `"seq": 0`, which is
  no seq. It is accepted: a client shows it to its writer as waiting, and does not send it
  again. The same `id` again answers it with `duplicate: true`, whatever the room holds back by then:
  what waits goes on waiting, as staff decide, and what was rejected stays so. Turning the
  moderation off, or giving the sender a role, posts nothing that waits already.
- `GET R/held` lists what the caller has waiting there. Once approved a message leaves
  that list and arrives as an `event` with the `id` it was sent with, by which the client
  replaces its own copy. One that staff rejected stays in the list for up to 30 days, with
  `redacted: true` and without its text. Nothing is pushed for a rejection.
- An edit and an event of a custom type wait like a message. What an edit is about shows
  its old text meanwhile. Reactions, redactions and pins never wait, but a reaction with a
  blocked word as its key is refused.
- An `m.redaction` by the sender whose `target` waits takes it back. The answer has
  `seq: 0` as nothing is written.
- 20 of one participant wait in a room at most, and 10,000 on a board; more is
  `rate_limited`.
- Words may be masked instead, or the text be replaced by the site: it comes back with `*`
  for each character, or as another, and the
  answer has what was stored. So a client shows the event it was answered, not what it sent.

**A message that was reported often may be hidden** until staff look, if the board says
so. It is in the log already, so the log says what happens to it:

- `m.hold` with the message as its `target` hides it. From then on every read gives the
  message, and its edits, with `held: true` and with `body` and `content` null. Only its
  sender and staff get the text. A client blanks what it shows of the target.
- `m.release` shows it again. The event does not have the text: read the message anew,
  `view=log&after=<its seq - 1>&limit=1`. If it is redacted instead, that is an
  `m.redaction` as always.
- Both have the sender `{ "id": "staff", "kind": "staff", "name": "staff" }`. Clients can
  not send them (`invalid`).
- A hidden message cannot be edited (`forbidden`) or pinned (`invalid`), is not in `pins`
  or `messages` for as long, and can be reacted to and replied to.

### Reports

`POST R/events/{event}/report` takes a session with a participant. A participant reports
an event once; a second time is `already`. A reaction, an edit, a redaction, a pin, one's
own message and one that is redacted are `invalid`. The board says who may report, and
the rest are `forbidden`. A report counts as something sent, and there may be 20 an hour
of one participant on a board, 10 at once.

Nobody but staff hears of a report. What they do about it is a redaction, an `m.release`,
or nothing that anybody sees.

### Files

A message may carry files where the board has the feature. Sending one takes three steps:

```
POST R/files
{ "name": "cat.png", "size": 48213, "type": "image/png", "width": 640, "height": 480 }

200
{ "file": { "id": "5b1e...", "name": "cat.png", "size": 48213, "type": "image/png", "width": 640, "height": 480 },
  "upload": { "method": "PUT", "url": "https://...", "headers": { "Content-Type": "image/png" },
              "expires_at": "...", "expires_in": 900 } }
```

1. **Ask**, with the `size` in bytes. It takes a session that may write in the room.
2. **Upload**: send the bytes, and nothing else, to `upload.url` with that `method` and exactly
   those `headers`, and without the session token. Any 2xx is a success. The `url` is often
   not of this server, so its errors may be of another form. It takes no other size than was
   asked for. For another try ask anew, or use the same `url` until it expires.
3. **Send** the message with `"files": [{ "id": "5b1e..." }]`, in the order to show them. Other
   fields of the entries are ignored.

The event has them in full, wherever it is read:

```json
"files": [ { "id": "5b1e...", "name": "cat.png", "size": 48213, "type": "image/png",
             "width": 640, "height": 480, "url": "https://..." } ]
```

- **`url` is for a `src` or an `href`** as it is, and needs no token. On a board with
  `public_read` it stays the same for as long as the message is there. On others **it
  expires**, after half an hour to an hour by default, and whoever has it may use it until
  then: somebody who was banned meanwhile, too, or somebody it was passed on to. Every read
  has a fresh one, and so has `GET R/files/{file}`: ask that when an image does not load.
  Do not keep a `url`, nor compare two. It is absent when the server has no place for files
  any more.
- It stops working when the message is redacted or removed. While the message is hidden,
  `files` is absent for everybody but its sender and staff, and a `url` that others have
  does not work.
- It may answer with a redirect. Images (PNG, JPEG, GIF, WebP, AVIF), audio and video of the usual
  types are shown by a browser; **everything else is downloaded**, as `application/octet-stream`.
  That includes SVG, HTML and PDF, so an SVG does not show in an `<img>`.
- `width` and `height` are to reserve the space of an image, and absent when nobody knew.
  `type` and, as a rule, both of those **are what the sender said**: a hint, not a fact.
- `name` is cut to its last path segment, and loses control characters. 255 bytes at most.
- A file is good for one message, of the participant that asked and in the room it asked in;
  anything else is `not_found`, or `already` when another message has it. One that was not
  uploaded is `invalid` with the `reason` `not_uploaded`.
- An upload that no message carries within a day is removed.
- `too_large` is a file over `max_bytes` or a message with more than `max_count`; `invalid` with
  the `reason` `file_type` a type that the board does not take; `forbidden` a board without the
  feature, or a participant who may not; `rate_limited` too many of them, or 50 uploads
  that no message carries yet. **Unless the board says otherwise only participants with the kind
  `user` may**, so a visitor who did not sign in gets `forbidden` where they may write. Go by
  `files` in the session.
- The words of the blocklist are looked for in names. A file is never masked: it is refused
  or held.

flux stores the bytes as they come. It makes no thumbnails, does not take the place out of a
photo, and looks for no viruses ([files.md](files.md)).

### Richer messages

[content.md](content.md) says how to show them, and what each costs. What a board allows is in
`render` of the session's answer.

**Formatting.** `body` is stored as it was sent, and the server reads nothing into it. `format`
says what the board's bodies are written in: `markdown` for the small markup in
[content.md](content.md#the-markup), which a board has that does not say, or `plain`. The answer always has one of
the two; take one without it for `markdown`. `images` lets that show images by their URL. In both,
`:name:` may be an emoji and `<@p_...>` the name of a participant. The latter mentions nobody:
`mentions` does.

**Polls.** A message may have a poll, whose question is its `body`:

```json
{ "id": "...", "type": "m.message", "body": "Lunch?",
  "poll": { "options": ["noodles", "rice"], "multiple": false, "named": false,
            "results": "always" | "voted" | "closed", "closes_in": 3600 } }
```

```json
{ "type": "m.message", "body": "Lunch?",
  "poll": { "options": ["noodles", "rice"], "multiple": false, "named": false, "results": "voted",
            "closes_at": "..." | null, "closed": false, "votes": [3, 1] | null, "voters": 4 },
  "my_vote": { "id": "0199...", "options": [0] } }
```

- 2 to 20 different options of a line and 200 bytes each. `closes_in` is in seconds, 10 to 366
  days' worth, or left out; it counts from when the message is written to the log, so from its
  approval where it waited for staff. A poll cannot be edited: `invalid`.
- `polls.create` and `polls.vote` of the session say whether the participant may; `forbidden`
  otherwise. Voting takes `can_react` as well.
- `{ "type": "m.vote", "target": "<poll>", "options": [0] }` votes, for several options where
  `multiple`. A second vote is `already`, with the `event_id` of the first. To vote again, redact
  that one first. On a closed poll both are `forbidden`.
- `votes` is by option. It is null for who may not see it yet: `results` is `voted` for those
  who voted, and `closed` for nobody until the poll is closed; staff always see it.
  `voters` always shows. `my_vote` is in `GET R/events` without `view=log`, with a session.
- An `m.vote` in the log, and the `m.redaction` of one, have `options`, so that a client counts
  along. They are left out where `results` is not `always`: ask `GET R/events/{id}/poll` then,
  a few seconds later and once for several votes. It answers `{ "poll", "my_vote" }`.
- Unless the poll is `named`, the `sender` of both is `{ "id": "voter", "kind": "anon", "name": "voter" }`
  to everybody but the sender, staff included, over a socket to the sender's own as well: the answer to the
  send has it in full.
- `GET R/events/{id}/votes?limit=&cursor=` lists the votes of a `named` poll whose results the
  reader may see: `{ "votes": [ { "participant": { }, "options": [0], "at": "..." } ], "next" }`, the
  latest first. `forbidden` otherwise.
- `m.poll_close` is for the poll's sender and moderators; `already` when it is closed. A poll whose
  time is over is closed without an event.

**Previews.** Where `previews` is over 0, the server looks at that many of the first links of a
message a moment after it was sent, or edited, and appends an `m.preview` by `staff`:

```json
{ "type": "m.preview", "target": "<message>", "sender": { "id": "staff", "kind": "staff", "name": "staff" },
  "content": { "previews": [ { "url": "https://...", "title": "...", "description": "...", "site_name": "...",
                               "image": { "url": "https://...", "width": 1200, "height": 630 } } ] } }
```

The message has the same list as `previews` in every read from then on. The latest `m.preview` of
a message is what counts, an empty list is none, and the `content` of those before is null.
`url` is the link as the body has it. Only `url` and `title` are always there, and `width` and `height` are the page's word.
All of it is plain text by strangers: escape it. Links have to begin with `http://` or `https://`;
on a `markdown` board those in code and in spoilers are left alone. A message sent with
`"previews": false` is never looked at. A redaction of the message takes its previews along.

**Emoji.** `GET /v1/boards/{board}/emoji`, which needs what reading the board does, answers

```json
{ "emoji": [ { "name": "party", "url": "https://...", "type": "image/png", "size": 2048,
               "width": 64, "height": 64, "shared": false, "created_at": "..." } ] }
```

by name, 400 at most. `shared` ones are of all boards of the tenant; one of the board's own goes
before one of the same name. The `url` takes no token, and another image has another `url`.
A reaction has `:party:` for its `key`. One that was removed stays in reactions and bodies as its
name: show that.

`reactions` of the session, when it is not null, are the only keys that the board takes, from
anybody; `:*:` stands for all of its emoji. Any other is `invalid` with the reason `reaction_not_allowed`. What was
reacted before stays.

**Quiet and short-lived ones.** A message sent with `"silent": true` has `silent`, and the
mentioned get no `mention` frame, nor anybody a notification; `mentions` and `unread` count it as any other. A message sent
with `"expires_in": 3600`, 10 seconds to 366 days, has `expires_at`. The server redacts it some
time after that, with an `m.redaction` by `staff` whose `content` is `{ "reason": "expired" }`.
Hide it at `expires_at` without waiting. An edit changes neither.

### Counts

```
GET /v1/boards/demo/counts?room=post-1&room=post-2
{ "rooms": [ { "room": "post-1", "messages": 12, "head_seq": 42, "last_activity": "..." },
             { "room": "post-2", "messages": 0, "head_seq": 0, "last_activity": null } ] }
```

For the "12 comments" next to each of many posts. It answers every name once, in the
order asked, those of rooms that do not exist as well. `messages` counts the messages
that are kept and not redacted, replies included, and nothing else. `last_activity` is
the time of the last event of any type, null when nothing was ever written. A call names
100 rooms at most; more is `too_large`. Ask with the names in the same order each time,
and a cache can answer.

### Lists of rooms

```json
{ "rooms": [ { "room": "lobby", "messages": 12, "head_seq": 42, "last_activity": "...",
               "write": "anyone", "react": "anyone", "closed": false,
               "can_write": true, "can_react": true,
               "read_seq": 40, "unread": 2,
               "access": "open", "history": "all", "title": "", "role": null, "direct": null } ],
  "next": "..." }
```

- With `mine=1` they are the rooms the caller is in: those it wrote a message in or has a
  read position in. A reaction or a redaction is not enough. It needs a participant (403).
- Without, they are all rooms of the board, where the board has the feature `room_list`;
  403 elsewhere. A room that staff set up is there before anybody writes.
- `direct=1` lists only conversations, and `direct=0` none of them, here and in `unread`. A room
  for members is only listed to those who are in it. Section 10.
- `order=recent`, the default, has the last active first, and `name` goes by the name.
  Rooms move while they are written to, so between pages of `recent` one may come twice
  or be missed.
- `read_seq` and `unread` are null where the caller is not in the room.
- **`unread` is a difference of seqs**: how many seqs are kept past `read_seq`. It counts
  reactions, edits, redactions, the caller's own events and the holes of section 8, so it
  is never less than the unread messages, and may be more. Show "9+", or a dot.
- Whoever writes a message in a room without a read position gets one there, at that
  message.

`GET /v1/boards/{board}/unread` is `mine=1` in the order `recent`, of only the rooms
whose `unread` is not 0. Nothing is pushed for a room that the client is not subscribed
to, other than mentions: ask again now and then.

### Mentions

```json
{ "mentions": [ { "room": "lobby", "read": false, "event": { ... } } ], "next": "..." }
```

The messages of the board that mention the caller, the newest first, for as long as they
are kept and not redacted. `read` says whether the caller's read position is past it. It
needs a participant (403).

### Notifications

For who is not looking at the page. Where the board has the feature `notifications`; 403
elsewhere. All of it needs a participant (403), and one that lasts: an anonymous one of a board
with the anonymity `session` gets 403. Only `DELETE .../push` is for every session, a reader's too, and on every board.

A participant is told of a message of somebody else that

| `reason` | |
| --- | --- |
| `mention` | mentions them |
| `reply` | has a message of theirs as its `reply_to` or its `thread` |
| `direct` | is in a conversation of theirs (section 10) |
| `follow` | is in a room they follow |

and of nothing else: no reactions, edits or pins. Never of one that waits, is hidden or is
redacted, nor in a room they are banned from, nor in a room for members that they are not in. Whoever is let in
to one by the `rooms` of their user token alone counts as not in it here.

```
GET /v1/boards/demo/notifications
{ "level": "off" | "mentions" | "all", "default": "all", "auto_follow": false,
  "push": { "key": "BNcRd..." } }
```

- `level` is what they are told of: nothing; `mentions`, replies and conversations; or also the rooms they follow.
  `PUT` with `{ "level": "mentions" }` changes it, and `{ "level": null }` goes back to the
  board's `default`. Both answer what `GET` does.
- `push.key` is the `applicationServerKey` for `PushManager.subscribe`, in base64url. It is of the
  tenant: the same on all of its boards, and never that of another tenant. `push` is null when the
  server sends no push messages; the rest works, for the site's webhooks (section 9).
- `PUT R/follow` with `{ "following": true }` follows a room, which need not exist yet, and
  `false` stops. A participant follows 1000 rooms of a board at most (`too_large`). With
  `auto_follow` whoever writes a message in a room follows it from then on, unless they stopped
  following it before. A room for members takes a member to follow it (`not_member`), and nobody to stop. Who leaves one, or
  is removed, does not follow it any more, and is not told of what waited for them.
- `GET .../follows` answers `{ "follows": [ { "room": "post-1", "since": "..." } ], "next" }` by name.

**Several become one.** A participant hears of a room once some time after the first
message (a minute, or as the board says), with all that came until then. As long as they do
not read the room, the next comes 10 minutes after that at the earliest, with what is new since. What they have read by then does
not count, and there is none when nothing is left, or when a socket of theirs is subscribed
to the room at that moment. There are 20 a day on a board at most. All of this is approximate:
[limits.md](limits.md).

```
POST /v1/boards/demo/push
{ "endpoint": "https://fcm.googleapis.com/...", "keys": { "p256dh": "...", "auth": "..." } }

200
{ "subscribed": true }
```

The body is a browser's `PushSubscription` as JSON. The same `endpoint` again is no second one, and belongs to
whoever registered it last: register it again after signing in or out, and whenever a
page is opened, as browsers replace theirs now and then. A participant has 10 on a board; one more takes the place of
the one registered longest ago. An endpoint of a push service that the server does not
know is `invalid`. `DELETE` with `{ "endpoint" }` removes it, whoever it belongs to, as after signing out, and answers
`{ "subscribed": false }`, also when it was not there.

A push message is encrypted to the browser (RFC 8291) and has this JSON:

```json
{ "v": 1, "board": "demo", "room": "post-1", "event": "0199c3f4-...", "seq": 42,
  "reason": "mention" | "reply" | "direct" | "follow", "count": 3, "from": "Ann", "text": "Did you ..." }
```

`event` is the latest message of the strongest reason, in the order of the table above, and `count`
how many messages there are, 200 at most. `from` and `text`, the first 200 characters, are there only
when the board says so. On a `markdown` board `text` is without its marks: a spoiler is `▒▒▒`, and a participant `@…`. A client ignores a `v` it does not know. It may be lost, come late, by a day at most, or come twice.

### Search

```
GET /v1/boards/demo/search?q=의자 meeting
{ "results": [ { "room": "lobby", "matches": [[6, 8], [10, 17]], "event": { ... } } ],
  "complete": true, "next": "..." }
```

Where the board has the feature `search`; 403 elsewhere. Whoever reads the board may
search it, and one with `public_read` answers without a token. The messages come the
newest first, those of threads among them, with their summaries and without `my_reactions`.

- `q` is words, all of which have to be there, in any order. Words in double quotes have
  to follow each other. **A word is found inside others**: `의자` in `회의실의자를`, and `art`
  in `party`. Case, full width and how a syllable of Hangul was typed make no difference.
- One character will do. 100 characters and 10 words are the most (`too_large`); nothing
  to look for is `invalid`.
- What is looked at is the `body` as it is now, after edits, and the names of `files`. Not
  `content`, nor names of people.
- Redacted, held and hidden messages are not found, by their sender and by staff neither.
- `matches` are where in `body` the first 20 matches are, from and to, for
  `body.slice(from, to)`: they count as JavaScript does, in UTF-16. The list is empty
  when only the name of a file matched.
- `before` is the `next` of the page before. Messages written meanwhile do not move the
  pages. **A page may have fewer results than `limit`, or none, and still have a `next`**:
  only its absence is the end.
- `complete` is `false` while messages from before the board turned search on are still
  being added; for a minute at least.
- A search that takes too long is `unavailable`. Asking the same again rarely helps: ask
  for a longer word, or in one room. `rate_limited` is as for sends, but counted apart.

## 6. WebSocket

`GET /v1/ws`, then one JSON object per text frame, each with an `op`.

Client to server:

| op | fields | answer |
| --- | --- | --- |
| `hello` | `token` | `ready`. Must be first. Sent again later, it renews the session |
| `sub` | `ref`, `board`, `room`, `typing` if it is `false`, and `presence` as in "Who is here" | `sub` with `ref`, `board`, `room`, `head_seq`, `floor_seq`, `generation`, and `present` and `present_truncated` where there is a list |
| `unsub` | `board`, `room` | |
| `send` | `ref`, `board`, `room`, `event` | `ack` with `ref`, `event` and `duplicate`, or `err` |
| `typing` | `board`, `room`, `on` | |
| `read` | `board`, `room`, `seq` | |
| `ping` | | `pong` |

Frames of a socket are handled one after another, so an answer, a `pong` too, waits for the frames before it.
One whose answer takes the server over 10 s is refused with `unavailable`, a `send` after 30 s at most; the connection stays, unless
it was the first `hello`. A `send` that is refused so may be stored all the same: send it again with the same `id`.

Server to client:

| op | fields |
| --- | --- |
| `ready` | `participant`, `expires_at`, `expires_in` |
| `event` | `board`, `room`, `event` |
| `typing` | `board`, `room`, `participant`, `on` |
| `presence` | `board`, `room`, `count`, and `joined`, `left`, `present` or `truncated` when the list changed |
| `read` | `board`, `room`, `read_seq`: the participant's read position moved, by this socket, another one or over HTTP |
| `mention` | `board`, `room`, `event`: a message that mentions the participant |
| `room` | `board`, `room`, `write`, `react`, `closed`, `slow_mode`, `deleted`: staff changed the room |
| `standing` | `board`, `room`: staff changed what the participant may do, there or, with `room` null, on the whole board. Also a block, section 10 |
| `membership` | `board`, `room`, `role`, `direct`: the participant is in the room now, as `member` or `owner`, or with `role` null not any more; section 10 |
| `unsub` | `board`, `room`, `code`: the server ended the subscription, for `not_member`; section 10 |
| `err` | `ref` when it answers one, `code`, `reason`, `message`, `event_id`, `retry_after` and `until` as in section 5 |
| `bye` | `code`: `expired`, `slow`, `banned`, `shutdown`; the server closes after it. `banned` has `room`, null for a ban from the whole board, and `until`, null when it is for good |

**The socket never replays.** `sub` answers where the room's head is; a client
that is behind reads `(its seq, head_seq]` over HTTP, and does the same when an
`event` arrives whose seq is not the next one. Reconnecting is the same thing.
With several servers what is missing before an `event` is most often on its way, so give it
150 ms, and by chance up to half as much again so that not all readers of a room ask at
once. Each gap has a time of its own: if what was missing came and something else is missing
now, wait anew. What the server says was missed, by the `head_seq` of a `sub` with or without
a `ref`, is not on its way: read it at once.
Events may arrive before the `sub` that answers the subscription, and the sender's
own sockets hear its events like any other.
The server also sends a `sub` without a `ref`, unasked, when it may have missed
events of a room that the connection is subscribed to: it says where the head is
now, and a client that is behind reads the rest. One that is not behind ignores it, also
when it says less than the client has: the sockets of a large room are told over 2 s, to
spread what they read.
An `event` for a message's summary changing is not sent: the reaction, edit or
redaction that changed it is.

**A room may be deleted and written again** while a client is away, and its seqs start
over then: the new head may well be past the client's. `generation` tells. It stays the
same for as long as the room exists, and no two lives of a room have the same.

- It comes with `sub`, `GET R` and both lists of events. A client that has one and is told
  another, null included, drops what it has of the room and reads it anew.
- Null is a room that nobody wrote to or set up. Going from null to a value is no
  change: the room was created. Events do not carry it, so a client that subscribed
  before that asks `GET R` once after the first event, or it could not tell this life
  from the next.

`room` says what became of a room: `write` and `react` are in effect from now on, so a
client asks `GET R` again for what it may do itself. With `deleted` the room is empty
and its next event has seq 1: a client drops what it has. The subscription stays.
Like any frame it may be lost. A client ignores ops it does not know.

`standing` goes to every socket of the participant on the board when staff grant or revoke
a role, mute, lift a mute or a ban, or ban from a room that the socket is not subscribed
to; sockets that a ban closes get their `bye` alone. It does not say what changed: ask
`GET R` of the rooms on screen, whose `can_write` and `refused` do. A mute that ends by
itself is not told, so ask again at its `until`. The frame may be lost, and a client that
missed it learns from its next refusal.

`read` and `mention` go to every socket of the participant on the board, whether it is
subscribed to the room or not; one that is gets the message as an `event` as well. They
may be lost like any frame: `GET R`, `unread` and `mentions` have what they said. A `read`
may come late, so a client keeps the higher `read_seq`. No other way of telling somebody
who is not there is on the socket: that is what "Notifications" in section 5 is for.

`typing` and `presence` are not stored and may be lost. `presence.count` is how
many sockets are subscribed to the room, as counted by the process the client is
connected to plus what it last heard from the others: an estimate.

`typing` is not sent to the participant who is typing, and is dropped silently when
the board has the feature off, or the sender may not write in the room or is not
subscribed to it. Its `participant` is `{ "id", "kind", "name" }`, and `user` where the board
has `user_ids`. Too many signals
are answered with `err: rate_limited`, without a `ref` unless the signal had one.

**A client that has no use for them asks for none**: with `"typing": false` in its `sub` the server
sends no `typing` of that room on that socket, and all else as before. Without the field
they are sent. Another `sub` for a room that is subscribed says it anew, either way, and
is answered like the first; without a `ref` its answer looks like one that comes unasked, which a client
that is not behind ignores. It takes no second subscription. Such a client may still send `typing`.
A server from before the field sends them all the same, so a client that wants none ignores what comes.

Where more than 200 sockets of one server want the typing of a room, that server passes none of it on.

The server keeps no time for `typing`: it passes signals on, and does not take one back
for somebody who left. The clients do, all by the same numbers:

| | |
| --- | --- |
| at a keystroke | `on: true`, unless one was sent in the last 8 s. After a message was sent, at the next one in any case |
| after a pause, when the text is emptied, when the message is sent | nothing |
| an `m.message` of somebody comes | the others take them for having stopped |
| nothing heard of somebody for 10 s | the same |

So somebody who types without a pause costs 8 signals a minute at most, and a short message one. They
are hints: somebody who stopped shows for up to 10 s more, and one lost signal leaves them out for 8 s.

`on: false` says that somebody stopped. Clients need not send it, and the SDK does not any more; the server
passes it on, and a client that hears it takes them for having stopped at once. Clients
from before send it, repeat `on: true` every 3 s, and forget after 6 s, so there somebody with a
newer client goes away and comes back while they type.

By default a socket may send 2 signals a second, 10 at once, over all its rooms.

### Who is here

`presence.count` says how many sockets a room has. A board with `presence.list` also says **who**, to whoever may
read the room; a room for members tells its members alone. "Here" is a socket subscribed to the room, and not that somebody looks
at the screen. Nothing of it is stored, so nobody can ask who was here earlier.

| `presence.list` | |
| --- | --- |
| `off` | the count only. The default |
| `optional` | the list; a participant may choose not to be in it |
| `required` | the list, and nobody can hide: whatever a client asks for, the server lists them. For rooms whose content is itself sensitive, a camera say, where everybody has to see who else looks |

- A participant with one socket subscribed is in the list, once, however many they have. An entry is a participant as in
  `typing`: `{ "id", "kind", "name" }`, and `user` where the board has `user_ids`. The order means nothing.
- **Anonymous participants are not in it**, nor are sessions without one. They are in `count`, as everybody is, also with `required`.
- Somebody whom staff shadow banned is in the list for themselves alone. Whom the reader blocks is in it: a client
  leaves them out, as with their messages.

The answer to a `sub` has the list, and what changes is told **at once**, in a `presence` with more than a count:

```
{ "op": "sub", "ref": "1", ..., "present": [ { "id": "p_...", "kind": "user", "name": "Ann" } ] }
{ "op": "presence", "board": "demo", "room": "r", "count": 3, "joined": [ { "id": "p_...", ... } ] }
{ "op": "presence", "board": "demo", "room": "r", "count": 2, "left": [ "p_..." ] }
```

- `joined` are those whose first socket subscribed; one who is there already has a new name, and replaces the entry. `left` are the ids of those
  whose last one is gone, by `unsub` or since it closed. The server does not wait to see whether they come back, so somebody
  who reloads a page leaves and joins: a page that does not want the flicker waits a moment before it takes them away.
- `present` in a `presence` is the whole list and replaces what there was, as when the board changed its setting.
- **More than 200 are not listed**: the `sub` has `"present": []` and `"present_truncated": true`, or a `presence` says `"truncated": true`
  when the room gets that full. The list is unknown from then on, and nothing is told of who comes and goes, until a
  `presence` has `present` again without `truncated`: when there are 180.
- `present` is absent where the board has no list, and for who asked for none. A `sub` that comes unasked has none either, and that says nothing.
- Right after its server began to have sockets in the room, the first answer may lack those at other servers; they come as `joined` some ms later.
- An older client reads the `count` of these frames, which is right.

What a client wants is in its `sub`, both `true` when absent:

```
{ "op": "sub", "ref": "1", "board": "demo", "room": "r", "presence": { "show": false, "receive": false } }
```

- `"show": false` asks not to be listed. It holds with `optional` alone, and is **ignored without a word** with `required`: tell by the
  board's setting. One is still counted, and staff see them. Whoever has another socket in the room that shows them is listed.
- `"receive": false` asks for no list and no changes of it, to save the traffic. The counts come as before. It does not hide anybody.
- Another `sub` for the room says both anew, and what it does not have is back to `true`: a client that hides
  says so in every `sub`. With `"show": false` on a room where they were listed, the others hear `left`.
- On a board with a list a socket may subscribe 120 times a minute, 100 at once; more are `rate_limited`, and are not subscribed.

`GET R/presence` answers the same without a socket: `{ "count": 3, "participants": [ ... ], "truncated": false }`. `participants` is null where the board has no
list, and `count` where it has no `features.presence`. A server with no sockets in the room asks the others, which takes 0.3 s. With `public_read` it takes no
token, like the messages: then **everybody may read who is there**.

A frame may be lost, and a client that missed one is wrong until it reads again: by the next `sub`, or this call. The SDK
does so every 2 minutes while something shows the list.

A session is for one board, so one connection is too. A renewing `hello` names the
same board; the participant may change, as it does when a visitor signs in. A first
frame that is not a good `hello` gets `err` and the connection closes.

`ref` is any JSON of 256 bytes at most; a longer one is `invalid`, without a `ref`. A
frame over 256 KiB closes the connection. An upgrade refused for the rate of its
address is an HTTP 429, which a browser shows only as a connection that failed.

A connection may hold 50 subscriptions. A `sub` for one more is answered with `err`
and the code `too_large`; those that are there stay, and `unsub` makes room. A client that does not read is sent
`bye: slow` once 256 frames wait for it.

## 7. What is promised

- An event answered by `POST` or `ack` is stored. Its seq is larger than that of
  every event stored in the room before it.
- Seqs in a room have no gaps when written. Retention (section 8) removes from
  the old end, and a room deleted and written again starts over.
- Delivery over the socket is at most once and in no promised order. Order and
  completeness come from seq, and a client that follows section 6 ends up with
  the log. A server sends the events it took in itself in the order of their seqs;
  with several servers those of one may overtake those of another by some ms.
- An event is sent to sockets only once it is stored. Whoever sent it is answered without
  waiting for that, so its `ack` may come before or after its `event`.
- Limits are soft unless this page says otherwise: they are checked without
  locks, by the process that happens to serve the call, and can be exceeded for
  a while. [limits.md](limits.md) lists each one and how far off it can be.

## 8. Retention

A board may keep at most so much of a room: an age, a number of events, a number
of bytes of `body` and `content`. A sweep goes around the rooms, removes the oldest
events past any of them, of whatever type, and moves the room's `floor_seq`.
Between sweeps a room holds more than its limit.

- `floor_seq` is the oldest seq still kept, or `head_seq + 1` when nothing is.
  `head_seq` never goes back.
- A message removed this way takes the reactions to it, its edits, votes and previews with it,
  wherever they are in the log, however young. So **the log has holes above
  `floor_seq`**: seqs between it and `head_seq` that no read answers, ever, and the
  one at `head_seq` itself may be such a hole. A missing seq in what was read is not
  a loss. A client that asked for `(its seq,
  head_seq]` and read to the end has all there is and goes on from `head_seq`; it
  must not ask again for what did not come. A page of `view=log` with fewer than
  `limit` events is the last one.
- What else named the message stays until its own turn: replies, redactions,
  reactions taken back, and events of custom types. They name an event nobody can
  read any more.
- The replies of a thread whose root is gone are still listed by `thread=`. Nothing
  new can name the root: a reply, a reaction, an edit or a redaction is `not_found`.
- A message that is kept has a whole summary, since what it sums up is younger.
- Asking below the floor is no error. `after` starts at what is left, `before`
  answers an empty page, and an old cursor goes on with what is left.
- Nobody is told of a sweep. A client hears of the new floor from its next `sub`,
  `GET R` or `view=log`, and what it already shows stays until it reads again.
- An event is remembered for the idempotency of its id for as long as it is kept.
  The same `id` sent after that is a new event. One that waits for staff or was rejected is
  remembered for 30 days from when it was sent.

## 9. Administration

`/v1/admin/...` is for a tenant's staff, their backends, and the operator of the
deployment. It is called with `Authorization: Bearer <credential>`, where the
credential is one that the server knows ([msg.md](msg.md)), not a session token. Any
web origin may call it; there are no cookies.

| caller | may |
| --- | --- |
| staff, role `moderator` | read everything of its tenant but the log, close and reopen rooms, redact, ban and mute |
| staff, role `admin` | that, and set policies, delete rooms, grant roles, read the log |
| operator | the same over every tenant, by its role, which is `admin` for most; with `admin`, what is marked *operator* as well |

These roles are not the `writer` and `moderator` of participants (section 3).

A credential of staff may be **for some boards of its tenant alone** ([msg.md](msg.md#managing-boards-in-git)).
With it every call `B/...` of those boards works, by its role. Another board is `not_found`, whether there is
one or not. **Every call `T/...` is `forbidden`**, as they are about the whole tenant, also where a `board` could
narrow them down. Bans, grants, what waits, reports, search, webhooks and one participant are there as `B/...` too:
[For one board](#for-one-board). Only `T/...` has the list of participants, their purge, export and erasure, the export of the
tenant, the log and the tenant's emoji. `GET B/emoji` has those still, as it does for visitors. An operator is always for all.

Below, `T` is `/v1/admin/tenants/{tenant}` and `B` is `/v1/admin/boards/{board}`.
A tenant or a board that is not the caller's is `not_found`, as if it did not exist;
a role that does not suffice is `forbidden`. Errors look like those of section 5 and
have the same codes: `invalid`, `unauthenticated`, `forbidden`, `not_found`,
`already`, `too_large`, `unavailable`. Paths that are not listed here answer 404
without a JSON body.

Lists take `limit` (50 when absent, at most 200) and `cursor`, and answer
`{ "<name>": [...], "next": "<cursor>" }` with `next` absent at the end. A field that
does not apply is null rather than absent, unless it says otherwise. Ids of bans,
grants and log entries are integers.

| call | role | answers |
| --- | --- | --- |
| `GET /v1/admin/me` | moderator | who the credential is |
| `GET B/rooms` | moderator | `rooms` |
| `GET B/rooms/{room}` | moderator | a room, and its `pins` |
| `PATCH B/rooms/{room}` | moderator for `closed` and `slow_mode`, admin for the rest | the room |
| `DELETE B/rooms/{room}` | admin | 204 |
| `GET B/rooms/{room}/events` | moderator | as `GET R/events` in section 5, without `my_reactions`; of a conversation see section 10 |
| `GET B/rooms/{room}/members` | moderator | `members`; section 10 |
| `GET B/rooms/{room}/presence` | moderator | `{ "count", "participants", "truncated" }`: who is in the room now, below |
| `POST B/rooms/{room}/members` | admin | `{ "added", "removed" }`; section 10 |
| `POST B/direct` | admin | a conversation; section 10 |
| `POST B/rooms/{room}/import` | admin | how much of the lines was written; "Moving in" |
| `POST B/rooms/{room}/messages` | admin | `{ "event", "duplicate" }`; "Messages of the site" |
| `POST B/rooms/{room}/events/{event}/redact` | moderator | `{ "event" }` |
| `POST B/rooms/{room}/events/{event}/dismiss` | moderator | `{ "event" }`, the `m.release` or null |
| `POST B/rooms/{room}/events/{event}/pin`, `.../unpin` | moderator | `{ "event" }`, the `m.pin` or `m.unpin` |
| `POST B/rooms/{room}/events/{event}/remove_previews`, `.../close_poll` | moderator | `{ "event" }`, the `m.preview` or `m.poll_close` |
| `GET B/emoji`, `GET T/emoji` | moderator | `emoji`, all of them |
| `PUT B/emoji/{name}`, `PUT T/emoji/{name}` | moderator | the emoji |
| `DELETE B/emoji/{name}`, `DELETE T/emoji/{name}` | moderator | 204 |
| `GET B/filters` | moderator | `filters`, all of them |
| `POST B/filters` | moderator | `filters`, those added |
| `DELETE B/filters/{id}` | moderator | 204 |
| `GET B/guard` | moderator | what the board does against abuse |
| `PATCH B/guard` | admin | the same |
| `GET B/usage` | moderator | usage |
| `GET T/usage` | moderator | usage |
| `GET B/analytics`, `GET T/analytics` | moderator | [analytics](#analytics) by day and hour |
| `GET B/analytics/rooms`, `GET T/analytics/rooms` | moderator | `rooms`, the busiest |
| `GET B/analytics/writers`, `GET T/analytics/writers` | moderator | `writers`, the users who wrote the most |
| `GET B/grants`, `GET T/grants` | moderator | `grants` |
| `POST B/grants`, `POST T/grants` | admin | the grant |
| `DELETE B/grants/{id}`, `DELETE T/grants/{id}` | admin | 204 |
| `GET B/bans`, `GET T/bans` | moderator | `bans`, mutes included |
| `POST B/bans`, `POST T/bans` | moderator | the ban |
| `DELETE B/bans/{id}`, `DELETE T/bans/{id}` | moderator | 204 |
| `GET T/participants` | moderator | `participants` |
| `GET B/participants/{participant}`, `GET T/participants/{participant}` | moderator | one, with what is known of it |
| `GET B/participants/{participant}/events`, `GET T/participants/{participant}/events` | moderator | `events` |
| `POST T/participants/{participant}/purge` | moderator | how far it got |
| `POST T/participants/{participant}/export` | admin | lines of JSON, everything about one |
| `POST T/participants/{participant}/erase` | admin | how far it got |
| `POST T/export` | admin | lines of JSON, the rooms and events of the tenant |
| `GET B/search`, `GET T/search` | moderator | `results` |
| `GET B/reports`, `GET T/reports` | moderator | `reports` |
| `GET B/held`, `GET T/held` | moderator | `held` |
| `POST B/held/approve`, `POST T/held/approve` | moderator | `results` |
| `POST B/held/reject`, `POST T/held/reject` | moderator | `results` |
| `GET B/webhooks`, `GET T/webhooks` | admin | `webhooks`, all of them |
| `POST B/webhooks`, `POST T/webhooks` | admin | the webhook, with its `secret` this once |
| `PATCH B/webhooks/{id}`, `PATCH T/webhooks/{id}` | admin | the webhook |
| `DELETE B/webhooks/{id}`, `DELETE T/webhooks/{id}` | admin | 204 |
| `POST B/webhooks/{id}/test`, `POST T/webhooks/{id}/test` | admin | the delivery |
| `GET B/webhooks/{id}/deliveries`, `GET T/webhooks/{id}/deliveries` | admin | `deliveries` |
| `GET T/log` | admin | `log` |
| `GET /v1/admin/tenants` | *operator* | `tenants` |
| `GET /v1/admin/usage` | *operator* | usage of the deployment |
| `GET /v1/admin/analytics` | *operator* | analytics of the deployment |
| `GET /v1/admin/analytics/tenants` | *operator* | `tenants`, the busiest |
| `GET /v1/admin/stats` | *operator* | the process that answers |
| `DELETE T/data` | *operator* | how far it got |

```
GET /v1/admin/me
{ "id": "ann", "operator": false, "tenant": "acme", "role": "admin", "boards": null }
```

`boards` is null for a credential of the whole tenant. One of some boards has them as they were set,
`["acme-blog", "shop-*"]`, where a `*` at the end stands for all that begin so.

An operator has `"operator": true` and `"tenant": null`. Its `role` is `admin`, or
`moderator` for one that the control plane lets moderate only.

Where there is a control plane, the credential of its staff is a pass, which its
`StaffService/Pass` gives ([control.md](control.md)) and which ends after 5 minutes:
get another when a call answers `unauthenticated`. `id` is their holder id then.

### For one board

Where the table has a call as `B/...` and as `T/...`, both take and answer the same, and the sections below that describe `T/...`
hold for `B/...` but for this. Whoever is staff of the whole tenant may use either.

- **It is about the board in its path alone.** `board` in a query or a body may be left out. Naming another is `invalid`,
  whether there is one or not. `room` needs no `board` beside it.
- **`B/bans` and `B/grants`** have those of the board and of its rooms, whoever made them, and make no others. A ban from the
  whole tenant is not among them, though it holds on the board too, and cannot be lifted there: `not_found`, as for the id of
  one of another board. So somebody may be `banned` where `B/bans` shows nothing.
- **`B/held/approve` and `B/held/reject`** answer `not_found` for the id of a message of another board, and decide on the others.
- **`B/search`** is `forbidden` on a board without the feature `search`.
- **`GET B/participants/{participant}`** has the bans, grants and events of the board. `participant` is null
  for who did nothing on it: wrote nothing that is still there, has nothing that waits or was rejected, and is in no room by membership.
  A rejected message counts until 30 days after it was sent, so that staff can still look up whose it was; it is not among the `events`. `first_seen` and `last_seen` are
  null always, since they are kept for the tenant as a whole. `not_found` when the board knows nothing of them, though others may.
- **`B/webhooks`** has the webhooks made for that board, those that `T/webhooks` made with its `board` included, and makes no others.
  One for all boards is not among them, though it hears of this board as well: its URL and its deliveries are the tenant's business.
  The 20 are of the tenant, so what other boards have counts.
- **A purge, an export and an erasure of a participant are the tenant's.** They are for the person, who is the same on
  all boards.

### Rooms

```json
{ "board": "acme-blog", "room": "post-1",
  "head_seq": 42, "floor_seq": 1, "events": 42, "messages": 12, "bytes": 5120,
  "write": "writers", "react": null, "moderation": null, "slow_mode": null, "closed": false,
  "access": "members", "history": "since_join", "title": "Plans", "direct": null,
  "effective": { "write": "writers", "react": "anyone", "moderation": "none", "slow_mode": 0, "access": "members" },
  "created_at": "...", "last_activity": "..." }
```

`write`, `react`, `moderation`, `slow_mode` and `access` are the room's overrides of its board's policy, null when it
follows the board; `effective` is what comes of both. `events` counts everything in
the log, reactions and redactions included; it is taken from the seqs, so where
retention removed reactions and edits with their messages it is somewhat too high. `messages` is as in `counts` of section 5. `last_activity` is null when nothing was
written.

- `GET B/rooms/{room}` has `pins` as well: the pinned messages in full, the last pinned first, as in
  `GET R` of section 5. The other calls that answer rooms do not.
- `GET B/rooms?order=name|recent&prefix=&limit=&cursor=`. `order=name` is the
  default; `recent` has the last active first. `prefix` is of the name, in its case.
- `PATCH` takes any of `{ "write": "anyone"|"users"|"writers"|null, "react": ..., "moderation": "none"|"hold_anonymous"|"hold_all"|"hold_links"|null, "slow_mode": <seconds>|null, "access": "open"|"members"|null, "history": "all"|"since_join", "title": "...", "closed": true|false }`.
  `slow_mode` is 0 to 21600.
  A field that is absent stays as it is, and null goes back to the board's. A room
  that does not exist is created, so that it can be set up before anybody writes.
  An announcement room is `{ "write": "writers" }`.
- `GET B/rooms/{room}/presence` has who has a socket in the room, **whatever `presence.list` of the board says**:
  `{ "id", "kind", "name", "hidden", "shadowed" }`, and `user` with `user_ids`. Anonymous participants are among them, after the others. `hidden` is one
  whom nobody else sees since they asked for it, and `shadowed` one who is shadow banned. A room that nobody is in, or that does not exist, has none. Each
  server tells of 200 at most, users first; `truncated` says that there are more. It is about now, and asks every server: 0.3 s.
- A closed room can be read, and takes nothing but redactions, and what staff do.
- `DELETE` removes the room with its events, its overrides and its read positions.
  Bans and grants that name it stay. Whoever writes to it again starts it over.

### Messages that wait

`GET T/held?board=&room=&participant=|user=` lists what waits, the oldest first:

```json
{ "id": 12, "board": "acme-blog", "room": "post-1", "cause": "policy" | "links" | "filter" | "newcomer" | "flood" | "hook",
  "event": { "id": "0199c3f4-...", "seq": 0, "held": true, "ts": "<when it was sent>", ... } }
```

`POST T/held/approve` and `POST T/held/reject` take `{ "ids": [12, 13], "reason": "..." }`,
100 at most, and answer
`{ "results": [ { "id": 12, "event": { ... } }, { "id": 13, "error": { "code", "message" } } ] }`
in the order of the ids. `event` is what was written, on approval only. Each is decided
on its own: `not_found` for one that does not wait any more, `already` when a colleague
was faster by a moment, `forbidden` in a closed room, and what a send may be answered when
the message is about something that is gone meanwhile, such as the root of its thread.

- Approval writes the message with the name its sender had, now, and does not look at
  policies, bans or filters again.
- Rejection erases the text. The reason is only in the log, 1000 bytes at most.
- What waits for 30 days is dropped. Deleting its room drops it, too, and so does deleting its
  board, after an hour or more.
- A message hidden by reports is not in this list, but in the next.
- `cause=` lists one cause only. **`cause=shadow`** has what shadow banned participants sent,
  which does not wait and is not listed otherwise. It can be approved, which publishes it,
  or rejected, which makes it go for its sender, too. Those of conversations are not among them, unless
  the board has `direct.staff: all`; what waits in one is listed as always.

### Search by staff

`GET T/search?q=&board=&room=&participant=|user=&limit=&cursor=` is the search of section
5 over all boards of the tenant that have the feature `search`, or less. The answer is the
same with a `board` in each result, but as in other lists here the `next` of a page is the
`cursor` of the one after it. A `board` without the feature is `forbidden`. No rate is
kept, but common words over a large tenant may take too long: name a board then.

### Reports

`GET T/reports?board=&room=` lists the events with open reports, the last to be reported
for the first time first:

```json
{ "board": "acme-blog", "room": "post-1", "count": 3, "first_at": "...", "last_at": "...",
  "reports": [ { "participant": "p_...", "name": "...", "reason": "...", "at": "..." } ],
  "event": { ... } }
```

`reports` has the latest 20. `event` is as it is now, with its text, and `held: true` when
the reports hid it. Two calls resolve all of its reports:

- `.../dismiss` with an optional `{ "reason" }`: nothing is wrong with it. A hidden one is
  shown again, and the reports so far do not count towards hiding it once more. `already`
  when there is nothing to dismiss.
- `.../redact`, as below. A redaction by its sender resolves them as well.

### Blocklists

```
POST B/filters
{ "patterns": ["바보", "free*money"], "action": "reject" | "hold" | "mask" }

{ "filters": [ { "id": 5, "pattern": "바보", "action": "mask", "created_by": "staff/moe", "created_at": "..." }, ... ] }
```

A pattern is found anywhere in a text, inside other words as well. `*` stands for any
characters of one line, or none. Upper and lower case, full and half width, and how a
syllable of Hangul was typed make no difference. The same pattern again gets the new
action. A board has 500 patterns at most (`too_large`), of 100 characters and 4 `*` each.
What each action does, and where it looks, is in [moderation.md](moderation.md).

### Guard

What a board does against abuse; [moderation.md](moderation.md#against-abuse) says what comes of
each. All of it is off by default. The directory may set it, and what staff set here wins.

```
GET B/guard
{ "set": ["slow_mode", "hook"],
  "guard": {
    "slow_mode": 10, "daily_messages": 0,
    "newcomers": { "minutes": 0, "anonymous": false, "links": "reject", "messages": "allow" },
    "flood": { "writers": 0, "seconds": 60 },
    "challenge": { "kind": "none", "difficulty": 18, "provider": "", "verify_url": "", "site_key": "", "has_secret": false },
    "hook": { "url": "https://example.com/check", "timeout_ms": 800, "on_failure": "allow", "has_secret": true, "down": false } } }
```

`guard` is what is in effect, and `set` names what is from here rather than from the directory.
`PATCH` takes any of the six fields. **Each is replaced as a whole**, with the default for what
is left out, and null goes back to the directory's.

| field | |
| --- | --- |
| `slow_mode` | seconds between two messages of a participant in a room, 0 to 21600; rooms may differ |
| `daily_messages` | messages of a participant on the board in a UTC day; 0 is any number |
| `newcomers` | who wrote for the first time less than `minutes` ago is new, and with `anonymous` everybody who did not sign in. `links`: `reject`, `hold` or `allow` a text of theirs with a link; `messages`: `hold` or `allow` the rest |
| `flood` | hold a text once so many `writers` (2 to 20) sent it to a room within `seconds` (1 to 3600) |
| `challenge` | `kind` is `none`, `pow` with a `difficulty` of 1 to 24, or `captcha` with `site_key`, `secret`, and a `provider` that is `turnstile` or `hcaptcha`, or else a `verify_url` |
| `hook` | `url` is asked about each message, below; an empty one is none. `timeout_ms` is 50 to 3000, and `on_failure` is `allow` or `hold` |

- `secret` of a `challenge` or a `hook` is never answered. Left out it stays as it is, that of a
  captcha only for the same `verify_url`. A `hook` that has none gets one, which this one answer shows.
- URLs are `https`, and lead to the internet or where the operator allows, as those of webhooks do.
- `down` says that the server that answers does not ask the hook for now.

**The hook** is asked before a message, an edit or an event of a custom type is stored, once
everything else on this page let it pass. Participants with a role are not asked about, nor are votes or messages of the site. The options of a
poll are in `event.poll`, and cannot be replaced; its question can. It gets a
`POST`, signed and with the headers of a webhook, of `kind` `message.check`:

```json
{ "id": "...", "kind": "message.check", "at": "...", "tenant": "acme", "board": "acme-blog", "room": "post-1",
  "data": { "event": { "id": "...", "type": "m.message", "seq": 0, "sender": { ... }, "body": "...", ... }, "user": "42" } }
```

where `user` is the site's own id of the sender, or null, whatever `user_ids` of the board says. As in webhooks, `data` has `"private": true` for a room
for members, and `"direct": true` as well for a conversation: **the hook gets what is written there, too**. It answers with a 2xx and

```json
{ "action": "allow" }
{ "action": "hold" }
{ "action": "reject", "reason": "Be nice." }
{ "action": "replace", "body": "another text" }
```

An empty answer allows. `reason` is told to the writer, 200 characters at most. Anything else, or
nothing within `timeout_ms`, is a failure, and `on_failure` says what becomes of the message. It is not asked
again. A message that is stored was asked about at least once; one that was asked about
need not have been stored.

### Webhooks

```
POST T/webhooks
{ "url": "https://example.com/flux", "board": "acme-blog", "secret": "16 to 200 bytes",
  "kinds": ["message.created", "report.opened"] }

{ "id": 4, "url": "...", "board": "acme-blog", "kinds": [...], "created_by": "staff/ann", "created_at": "...",
  "failing_since": null, "disabled": false, "disabled_by": null, "dropped": 0, "secret": "..." }
```

Without `board` it hears of all boards of the tenant. Without `secret` one is made. The
URL is `https`. `PATCH` takes any of `url`, `secret`, `kinds` and `disabled`. A tenant has
20 at most. Where the plan of the tenant has no webhooks, adding one and turning one on is
`forbidden`, and those there are hear of nothing; they can be read, turned off and deleted.

| kind | when | `data` |
| --- | --- | --- |
| `message.created` | an `m.message` is in the log; for one that waited, when it is approved | `event` |
| `message.held` | a message waits, or was hidden | `event`, `cause`: as above, or `reports`; or `shadow` for one of somebody who is shadow banned, which nobody waits for |
| `report.opened` | the first report of an event since staff last looked | `event`, `participant`, `reason` |
| `mention.created` | a message that mentions somebody is in the log; one for the message | `event` |
| `ban.created` | staff banned, muted or shadow banned somebody. One for the whole tenant is only told to webhooks without a board | `ban` |
| `room.closed` | staff closed a room | `room` |
| `room.deleted` | staff deleted a room | |
| `notify` | a participant that the site vouched for is told of messages they missed, as in "Notifications" of section 5 | `participant`, `reason`, `count`, `text`, `event` |
| `notify.digest` | once a day for each such participant with unread mentions and replies | `participant`, `count`, `items` |
| `webhook.test` | staff asked for it; not for `kinds` | |

Of a room for members `data` has `"private": true` as well, and of a conversation `"direct": true` too.
Both are absent otherwise. **The text is in them**: do not pass it on to who is not in the room.

flux sends a `POST` with this JSON, where `board` and `room` may be null:

```json
{ "id": "7b0c...", "kind": "message.created", "at": "...", "tenant": "acme",
  "board": "acme-blog", "room": "post-1", "data": { "event": { ... } } }
```

`notify` and `notify.digest` are for a site to send mail or push messages to its app:

```json
{ "kind": "notify", "board": "acme-blog", "room": "post-1", "data": {
  "participant": { "id": "p_...", "user": "42", "name": "Ann" },
  "reason": "reply", "count": 3, "text": "Did you ...", "event": { ... } } }
{ "kind": "notify.digest", "board": "acme-blog", "room": null, "data": {
  "participant": { "id": "p_...", "user": "42", "name": "Ann" }, "count": 25,
  "items": [ { "room": "post-1", "reason": "mention", "text": "...", "event": { ... } } ] } }
```

- `user` is the site's own id of them. There are none for anonymous participants, nor for a
  user who was only mentioned, and never wrote, followed or chose a `level`: flux does not know
  whose id that is.
- They are for boards with the feature `notifications`, and only for who wants them: a `level`
  of `off` ends both. `notify` is the same notification that a browser gets, by the same rules
  and out of the same 20 a day.
- `text` is what a push message has: 200 characters, without markup and spoilers. The `body` of `event` is
  as it was sent, so on a `markdown` board show `text`, or render the body yourself.
- `data`, and each of the `items`, has `private` and `direct` of a room for members as above.
- A digest has mentions, replies and conversations only, at the hour the board says, in UTC. It leaves out what was read, and each message is in one digest at most.
  `items` are the latest 20 and `count` how many there are. It is not told whether
  `notify` told of them before.

| header | |
| --- | --- |
| `Flux-Delivery` | the `id`, the same when it is tried again. Remember those of the last hours to take each once |
| `Flux-Kind` | the `kind` |
| `Flux-Timestamp` | seconds since 1970, when this attempt was made |
| `Flux-Signature` | `v1=` and the hex of HMAC-SHA256, keyed with the secret, over the timestamp, a `.`, and the body as it came |

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(secret, headers, rawBody) { // the bytes, before any JSON.parse
  const at = headers["flux-timestamp"];
  if (Math.abs(Date.now() / 1000 - at) > 300) return false; // an old one, replayed
  const want = Buffer.from("v1=" + createHmac("sha256", secret).update(at + ".").update(rawBody).digest("hex"));
  const got = Buffer.from(headers["flux-signature"] ?? "");
  return got.length === want.length && timingSafeEqual(got, want);
}
```

- Any 2xx within 5 seconds is a success. Anything else, a redirect included, is a failure,
  and is tried again after 10 s, 1 min, 10 min and 1 h. Then it is given up.
- **At least once, in no order.** The same delivery may come twice, and a later event before
  an earlier one: go by `seq`.
- The `url` of a file in an event may have expired when a delivery comes late.
- When 2000 wait for a webhook, further ones are dropped and counted in `dropped`.
- A webhook that did nothing but fail for 6 hours is turned off: `disabled` with
  `disabled_by: "failing"`. `{ "disabled": false }` turns it on again. What waits for one
  that is off is dropped.
- `POST .../test` sends a `webhook.test` at once, also to one that is off, and answers how
  it went. `GET .../deliveries` lists those of the last day, the latest first:

```json
{ "id": "7b0c...", "kind": "message.created", "board": "acme-blog", "room": "post-1", "created_at": "...",
  "state": "pending" | "delivered" | "failed" | "dropped", "attempts": 2,
  "next_at": "...", "finished_at": null, "status": 500, "error": "answered 500" }
```

`status` and `error` are of the last attempt; `status` is null when there was no answer.

### Redaction by staff

`POST B/rooms/{room}/events/{event}/redact` with an optional `{ "reason": "..." }`
appends an `m.redaction` whose sender is `{ "id": "staff", "kind": "staff", "name": "staff" }`.
Who it was and the reason, 1000 bytes at most, are only in the log. `already` when it
is redacted.

`.../remove_previews` takes the previews off a message, and no later edit brings any. `.../close_poll`
closes a poll. Both take no body and answer `{ "event" }`.

### Messages of the site

```
POST B/rooms/{room}/messages
{ "id": "0199...", "body": "Ann joined", "silent": true,
  "as": { "id": "greeter", "name": "Greeter", "avatar": "https://..." } }

{ "event": { "sender": { "id": "system:greeter", "kind": "system", "name": "Greeter", "avatar": "https://..." }, ... },
  "duplicate": false }
```

For notices and bots, with the role `admin`. The body is that of a message in section 4, without
`files`, and `as`, all of which may be left out: the sender is `system` then. `as.id` is 1 to 32 of
`a-z`, `0-9`, `_` and `-`. No policy, rate, closed room, blocklist or moderation is in the way. Nobody is
`joined` by it, and it does not count as an active participant. Such a message is redacted as any other by staff, and not edited.

### Emoji by staff

`B/emoji` is about one board and `T/emoji` about all of the tenant; both take a moderator.

- `GET` lists them as section 5 does, with `created_by`. `B/emoji` has the tenant's as well, and `T/emoji` has no `url`s.
- `PUT .../emoji/{name}` with the bytes of an image as its body adds one, or gives the one of the
  name another image. `name` is 2 to 32 of `a-z`, `0-9` and `_`. PNG, JPEG, GIF or WebP by what is in
  it, whatever the `Content-Type` says (`invalid`, reason `file_type`), 256 KiB and 1024 pixels a side at most.
  200 for each board and 200 for the tenant; more is `too_large`. `forbidden` when the server keeps no files.
- `DELETE .../emoji/{name}` answers 204.

### Pins by staff

`.../pin` and `.../unpin` take no body, and append an `m.pin` or `m.unpin` with the sender
that redactions by staff have, in a closed room as well. What a pin may be on, how many
there are and when it is `already` is as in section 4.

### Roles

```
POST T/grants
{ "participant": "p_...", "role": "writer" | "moderator", "board": "acme-blog", "room": "post-1" }

{ "id": 7, "participant": "p_...", "name": "...", "role": "writer",
  "board": "acme-blog", "room": "post-1", "created_by": "staff/ann", "created_at": "..." }
```

- `room` may be left out, for the whole board. A granted role adds to those in the
  participant's user token, and works in sessions that are open already.
- Instead of `participant`, `"user": "<sub>"` names a user the way the site does in
  its user tokens. The user need not have been here yet. The same goes for bans, and
  for `user=` in the queries below.
- `name` is null for a participant who never wrote.
- Granting the same again keeps the grant and its `id`, and sets `created_by` and
  `created_at` anew.
- `GET T/grants?participant=|user=&board=&room=&role=`, the latest first.
  `board` and `room` match grants that name exactly them.

### Bans and mutes

```
POST T/bans
{ "participant": "p_...", "kind": "ban" | "mute" | "shadow", "board": "acme-blog", "room": "post-1",
  "reason": "spam", "expires_at": "2027-01-01T00:00:00Z" }

{ "id": 3, "participant": "p_...", "name": "...", "kind": "ban", "board": "acme-blog", "room": "post-1",
  "reason": "spam", "created_by": "staff/moe", "created_at": "...", "expires_at": "..." }
```

- Without `room` it is for the whole board, and without `board` for the whole tenant;
  both are null in the answer then. Without `expires_at` it lasts until it is deleted.
  `reason` is optional, 1000 bytes at most, and not shown to the participant.
- A **mute** refuses every event the participant sends, with `muted`.
- A **ban** refuses them with `banned`, refuses a new session on the board, and closes
  the participant's sockets with `bye: banned`. A ban from one room closes those that
  are subscribed to it, and refuses the subscription from then on; the other rooms of
  the board stay open. A ban does not keep anybody from reading over HTTP with the
  session they have, or without one where the board is public.
- A **shadow** ban is of a board or of the tenant, and takes no `room`. What the participant sends
  is answered as ever, with a seq, and is shown to them alone, in the lists of a room and on
  their own sockets. It is in no log: nobody else gets it by any call or frame, nor is told of it by a
  notification, and it counts nowhere. Votes are the same: polls count them for their sender alone, and staff are not told of them;
  one from before the ban stays, and is taken off for all when it is taken back. Their pins are `forbidden`, their reports and typing signals dropped. No frame tells
  them, neither when it begins nor when it ends. What was sent meanwhile stays unseen after that.
  How it can be found out is in [moderation.md](moderation.md#shadow-bans). It is the same in rooms for members and
  in conversations (section 10). It is about events alone: rooms that they make, titles they give, people they add and
  conversations they begin are there for the others, without what they write.
- Another of the same kind for the same participant and scope replaces the first and
  keeps its `id`.
- `GET T/bans?participant=|user=&board=&room=&kind=ban|mute|shadow` lists those in force, the
  latest first.

### Participants

```json
{ "id": "p_...", "kind": "anon", "name": "...", "user": null,
  "first_seen": "...", "last_seen": "..." }
```

`user` is the site's own id of a participant it vouched for. Those who only read, and
asked for no notifications, are not known. `{participant}` in a path is an id, or `user:` and the site's own id of a user,
path-escaped: `T/participants/user:42/export`.

- `GET T/participants?id=|user=&name=&kind=anon|user`. `name` is a prefix, in any case,
  and lists in the order of names; without it the last seen come first.
- `GET T/participants/{participant}` answers
  `{ "participant": {...}, "bans": [...], "grants": [...], "events": [...] }` with the
  20 latest events. `participant` is null for somebody who was banned or granted a role
  and never wrote; `not_found` when nothing is known at all.
- `GET T/participants/{participant}/events` lists
  `{ "board": "...", "room": "...", "event": { ... } }`, the latest first, with events of
  every type but reactions.

`POST T/participants/{participant}/purge` removes what somebody sent, all at once:

```
{ "board": "acme-blog", "since": "2026-12-25T00:00:00Z", "reason": "spam",
  "ban": { "kind": "ban", "board": "acme-blog", "reason": "spam", "expires_at": null } }

{ "participant_id": "p_...", "done": true, "events": 120, "ban": { ... } }
```

- All of it is optional, and so is the body: without `board` it is all boards of the tenant,
  and without `since` everything. `ban` is as in `POST T/bans`, without the participant, and
  comes first.
- Each event, reactions included, is redacted as by staff, the latest first, and what waits is
  dropped. It works for some 20 seconds. **Call it again until `done`**; `events` are those
  of this call.
- Unlike an erasure it leaves the participant, and who sent what was removed.
- Rooms for members and conversations are **included**, also where staff do not read conversations. The answer
  and the log name no room; but `events` counts all, so it may be more than staff could see. `read_direct` is not
  logged, as nothing is read.

### Personal data

For a visitor who asks for what a site has of them, or wants it gone.

`POST T/participants/{participant}/export` has no body and answers
`application/x-ndjson`, one JSON object in each line, told apart by `kind`:

```
{ "kind": "export", "tenant": "acme", "participant_id": "p_...", "at": "..." }
{ "kind": "participant", "participant": { "id": "p_...", ... } }
{ "kind": "ban", "ban": { ... } }
{ "kind": "grant", "grant": { ... } }
{ "kind": "block", "participant_id": "p_...", "blocked_id": "p_...", "at": "..." }
{ "kind": "member", "board": "...", "room": "...", "participant_id": "p_...", "role": "member", "joined_at": "..." }
{ "kind": "event", "board": "...", "room": "...", "event": { ... }, "original": { "body", "content" } }
{ "kind": "held", "board": "...", "room": "...", "cause": "policy", "event": { ... } }
{ "kind": "file", "board": "...", "room": "...", "file": { "id": "5b1e...", "name": "cat.png", ... }, "at": "..." }
{ "kind": "read", "board": "...", "room": "...", "read_seq": 40, "at": "..." }
{ "kind": "mention", "board": "...", "room": "...", "event_id": "0199c3f4-...", "seq": 12, "at": "..." }
{ "kind": "notifications", "board": "...", "level": "mentions", "at": "..." }
{ "kind": "follow", "board": "...", "room": "...", "following": true, "at": "..." }
{ "kind": "push", "board": "...", "service": "fcm.googleapis.com", "at": "...", "seen_at": "..." }
{ "kind": "report", "board": "...", "room": "...", "event_id": "...", "reason": "...", "at": "...", "resolved_at": null }
{ "kind": "end", "lines": 1234 }
```

- **Without the line `end` it is not whole**: something failed after the answer had
  begun. Ask again. `lines` counts those before it.
- `event` lines are what the participant wrote, wherever, of every type: messages, edits
  and reactions as well. `original` is there for a message that was edited, with the text
  from before the first edit. `event` in `held` has `redacted: true` where staff rejected it.
- The `files` of an event have a `url` each, as everywhere, for the bytes: **fetch them while the
  export is fresh**, since on a board without `public_read` it expires. `GET B/rooms/{room}/events` has new ones.
  `file` lines are uploads that no message carries, which cannot be fetched and are gone
  in a day.
- `mention` names a message by somebody else that mentions them, without its text, which
  is not theirs. Bans and grants are those in force, and bans include mutes with the
  reasons that staff gave: read it before you hand it on.
- `push` is a browser that push messages go to, by the host of its push service: the
  rest of the endpoint is what lets somebody send there. `follow` with `following: false` is a room they
  stopped following.
- For one of whom nothing is known, only the first line and the last come.
- What is not in it: the log of what staff did, and in which events of others the
  participant is mentioned, replied to or quoted beyond the `mention` lines.

`POST T/participants/{participant}/erase` has no body, works for some 20 seconds, and
answers

```json
{ "participant_id": "p_...", "done": true, "events": 120 }
```

**Call it again until `done` is true.** `events` are those erased by this call. Calling it
again after that is harmless, and erases what was written since.

- Every message, reaction and custom event of theirs is redacted by an `m.redaction` of
  staff with the `content` `{ "reason": "erased" }`, so counts and open pages follow, and the text goes
  as with any redaction. Everything they wrote, their own redactions and pins included,
  gets the sender `{ "id": "erased", "name": "erased" }` with the `kind` it had.
- Their read positions, memberships, blocks in either direction, mentions, reports, follows, browsers to push to, the level they chose, waiting messages, uploads and the participant itself are
  deleted. The bytes of files, sent or not, go within a minute. The same user or visitor who writes again is somebody new to flux, under the same id, which is
  derived: nothing of before is theirs.
- **What stays**: replies to them and quotes of them, which others wrote, with the names
  and ids in the text and in `mentions`; the staff log, which has their id and the reasons staff gave;
  bans, mutes and grants, since a ban must not end this way (delete them by their own
  calls); for two days that they were active, as an id; the numbers of the analytics, which name nobody; what a webhook was sent or still has waiting;
  what browsers and caches have; and the backups of the database. After a backup is
  restored, erase again.
- Sessions stay good, and whoever goes on writing meanwhile keeps it from being done. Ban them first,
  if they are not to.

### Leaving with the data

`POST T/export` has no body and streams lines as above: an `export`, a `participant`, a
`ban`, a `block` or a `grant` for each there is, and then each room, followed by its members and its
events by seq. Conversations are in it in full, whatever `direct.staff` says:

```
{ "kind": "room", "board": "...", "room": "post-1", "head_seq": 42, ... }
{ "kind": "event", "board": "...", "room": "post-1", "event": { ... } }
```

A `room` has the fields of a room above, but for `effective`. Files are listed by the events that
carry them, with a `url` as in the export of a participant; the bytes are not in it. It is no snapshot: what is
written while it runs may be in it or not. Not in it are read positions, mentions, follows, browsers to push to,
reports, messages that wait, blocklists, webhooks, usage, analytics and the staff log. There is no
going on from the middle: one that broke off is started over.

### Moving in

`POST B/rooms/{room}/import` writes history into a room, with the times and the authors it
had elsewhere. Its body is `application/x-ndjson`, lines of the form that `POST T/export`
answers, so what one flux exported another takes. [import.md](import.md) has a command that
does all of it, from flux and from other systems.

```
{ "kind": "participant", "participant": { "id": "p_...", "kind": "user", "user": "42" } }
{ "kind": "event", "event": { "id": "0199c3f4-...", "type": "m.message", "ts": "2019-05-01T10:00:00Z",
    "sender": { "kind": "user", "user": "42", "name": "Ada" }, "body": "First!" } }
{ "kind": "event", "event": { "id": "0199c3f5-...", "type": "m.message", "ts": "2019-05-01T11:00:00Z",
    "sender": { "kind": "anon", "id": "disqus:grace", "name": "Grace" }, "body": "Second.", "thread": "0199c3f4-..." } }

200
{ "imported": 2, "duplicates": 0, "dangling": 0, "expiring": 0, "head_seq": 2 }
```

- **All lines of a call are written, or none.** A refusal names the line in its `message`. 1000
  lines and 4 MiB are the most (`too_large`); send the rest with the next call, in order.
- **Seqs are given in the order of the lines**, after what is in the room. `ts` may not go back from
  one event to the next (`invalid`), nor before the last event of the room (`already`), nor lie in
  the future: nothing can be put in between or in front of what is there. So import into a room
  before anybody writes to it.
- **The same `id` in the same room is written once.** Those that are there are counted as
  `duplicates` and change nothing, so a call may be made again, and so may a whole import.
- `event` takes `id`, `type`, `ts`, `sender`, `body`, `content`, `target`, `thread`, `reply_to`, `key`,
  `mentions` and `redacted`, within the limits of a send. What the server sums up, `seq`,
  `reactions`, `reply_count`, `edited_seq` and so on, is made anew from the events and ignored here.
  Of a message that has an `original` next to its `event`, that is the text, and the `m.edit` brings
  the later one.
- `redacted: true` writes a message without its text, with or without an `m.redaction` that
  follows. It keeps the place of one that has replies.
- An event about one that is not in the room is written and has no effect, as where retention
  removed the other. `dangling` counts them: when it is not 0 for a source other than flux, the lines
  are in the wrong order.
- `m.hold`, `m.release` and the redactions of staff are taken, too.
- A poll comes in as a message with its options in the text. Votes, `m.poll_close` and
  `m.preview` are passed over, and `silent` and `expires_at` are ignored.
- A room that the call makes is `access: members` when a line `room` says so of it, or when its name begins
  with `~`. It has no members then: add them with `POST B/rooms/{room}/members`. A room that is there stays as it is.
- Lines of the kinds `export`, `member`, `block`, `ban`, `grant` and `end` are passed over, and all else of `room`. Events of more than
  one room in a call are `invalid`; the room they name need not be the one of the call.

`sender` is one of these:

| `kind` | with | is |
| --- | --- | --- |
| `user` | `user`, the site's own id | that user: who signs in with the same `sub` can edit and delete it |
| `user` | `id`, a participant id | the user whom a `participant` line of the same call has with that id, whatever tenant it is from; else one that the tenant knows |
| `anon` | `id`, a participant id | an anonymous participant with the same id. Who moves to a tenant with another id or `secret` is somebody new there |
| `anon` | `id`, any other text to 255 bytes | somebody who is nobody here, the same one for the same text. The text is not told to anybody, and nobody can become them |
| `staff`, or `id` `erased` | | as in section 4 |
| `system` | `id`, `name` | as in section 9, without the avatar |

Participant ids in `mentions` are looked up in the `participant` lines as well.

**Nobody is told of an import.** There are no webhooks, no frames to sockets, no mentions in anybody's
list, no read positions and no held messages; policies, bans, blocklists, limits of links and rates are not
looked at, and closed rooms take it.
`files` do not come along: a message without a `body` gets their names as one. It is not in `days` of the usage, but in the totals.

**Retention applies afterwards.** Where the board has an age limit, the next sweep removes what is
older; `expiring` says how many of the lines are.

`DELETE T/data` with `{ "tenant": "acme" }`, the same id as in the path once more, removes
**everything** that the message server stores for the tenant: rooms, events, participants, bans, grants, blocklists,
webhooks, usage, analytics and the staff log. It cannot be undone. It works for some 40 seconds and
answers `{ "tenant": "acme", "done": false, "rooms": 1200, "events": 340000, "files": 50 }`, with what this
call removed; call it again until `done`. `files` is different: it is how many files are yet to be
removed from their store, which the servers do on their own, in turns of 30 s. The tenant need not be in the directory any
more, and its boards and keys there are left alone. While it is there people can go on
writing, so take it out, or close it, first. Nobody's sockets are told.

### Usage

`from` and `to` are UTC days, `YYYY-MM-DD`, both included: the last 30 days when absent,
366 at most.

```
GET T/usage?from=&to=
{ "tenant": "acme", "from": "2026-12-01", "to": "2026-12-30",
  "totals": { "rooms": 12, "events": 340, "bytes": 51200, "files": 9, "file_bytes": 812000, "last_activity": "..." },
  "boards": [ { "board": "acme-blog", "rooms": 12, "events": 340, "bytes": 51200, "files": 9, "file_bytes": 812000, "last_activity": "..." } ],
  "days": [ { "day": "2026-12-25", "events": 20, "bytes": 3000, "active": 7 } ] }
```

`totals` and `boards` are what is stored now, `days` what was written on each day, up to
10 seconds behind:
`active` is how many different participants wrote, and a day without events is left
out. `files` and `file_bytes` are the files that messages carry, by the size they were asked for
with; `bytes` and `days` do not count them. `boards` has the boards with rooms, and is absent when there are none.
`GET B/usage` is the same of one board, with `board` next to `tenant` and
without `boards`.
`GET /v1/admin/usage` has `from`, `to` and `days` only, summed over all tenants.

`GET /v1/admin/tenants` lists
`{ "tenant": "acme", "rooms", "events", "bytes", "files", "file_bytes", "last_activity" }` by id. A tenant
without rooms is not in it, whatever the directory knows: the control plane's
`TenantService/List` has them all.

### Analytics

What was written by day, counted from the logs about once a minute, and kept for 400 days.
[analytics.md](analytics.md) says what each number is and how far off it can be. `from` and
`to` are as for usage, and days and hours are of **UTC**.

```
GET T/analytics?from=&to=
{ "tenant": "acme", "from": "2026-12-01", "to": "2026-12-30", "as_of": "2026-12-30T09:00:12Z",
  "days": [ { "day": "2026-12-25",
    "messages": 120, "anonymous_messages": 90, "replies": 40, "reactions": 55,
    "polls": 2, "votes": 31, "files": 3, "file_bytes": 812000,
    "users": 12, "anonymous": 30, "new_users": 2, "new_anonymous": 25,
    "held": 9, "approved": 6, "rejected": 2, "reported": 4, "dismissed": 1,
    "removed": 5, "withdrawn": 3, "peak_sockets": 41 } ],
  "hours": [ [0, 0, 3, ...], ... ] }
```

- `as_of`: everything written before then is counted, or null when nothing was ever counted. A
  day on which nothing was counted is left out.
- `messages` has the replies, the polls, those of the site and those removed since. `votes` are as cast: one
  that is changed is two. `users` and `anonymous` are how many
  different people wrote a message, whom the site vouched for or not; the `new_` ones wrote
  for the first time ever on that day.
- `held` are messages that began to wait for staff, `approved` and `rejected` what staff decided on that
  day, `reported` the reports made, `dismissed` the messages whose reports staff set aside.
  `removed` were redacted by somebody else than who wrote them, `withdrawn` by who did or at
  their request; one that came to its `expires_at` is neither.
- `peak_sockets` is the most sockets there were at the beginning of any minute.
- `hours` has 7 days, Monday first, of 24 hours each, with the messages of the whole range.
- `GET B/analytics` is the same of one board, with `board`. The people of a tenant are **not** the
  sum of those of its boards, nor those of a month the sum of its days.
- `GET /v1/admin/analytics` has no `tenant` and sums over all tenants, `peak_sockets` too, though the
  peaks of two may be at different times.

The lists below take `from`, `to` and `limit` (50 when absent, at most 200), have no `next`, and
answer with the same `tenant`, `board`, `from`, `to` and `as_of` beside the list. They are made of the first 50 of
each day and board.

```
GET T/analytics/rooms     "rooms":   [ { "board": "acme-blog", "room": "post-1", "messages": 80, "reactions": 20 } ]
GET T/analytics/writers   "writers": [ { "participant": "p_...", "user": "42", "name": "Ann", "messages": 31 } ]
GET /v1/admin/analytics/tenants
                          "tenants": [ { "tenant": "acme", "messages": 120, ... } ]
```

`writers` are users of the site only: anonymous people are in the numbers of the days and
nowhere by themselves. Deleted rooms and erased participants are not listed. A tenant has all the fields of a
day, summed, with `peak_sockets` the highest of its days.

### The log

`GET T/log` lists every change staff made, and every export, the latest first:

```json
{ "id": 9, "at": "...", "by": "staff/moe", "by_name": "Moe", "action": "redact",
  "board": "acme-blog", "room": "post-1", "participant": null, "event": "0199c3f4-...",
  "detail": { "reason": "rude" } }
```

`by` is `staff/<id>` or `operator/<id>` of the credential. `by_name` is what they were called
when they did it: the name, or else the alias, that the control plane has of them, or the name of
a token in the file, which is its id too. It is null when nobody said, as in entries older than this field. `action` and `detail` are
`set_members` (`add`, `remove`, `role`), `open_direct` (`people`), `read_direct` (null), `set_room` (what was set of `write`, `react`, `moderation`, `slow_mode`, `access`, `history`, `title`, `closed`), `set_guard` (what was set, never a secret), `purge` (`reason`, `since`; one for each call), `delete_room` (`head_seq`),
`redact`, `remove_previews` and `close_poll` (null), `post` (null), `set_emoji` and `delete_emoji` (`name`), `dismiss`, `approve` and `reject` (`reason`, but for `approve`), `pin` and `unpin` (null), `export` and `erase` (null; with a `participant`, unless all of the tenant was exported; one for each call), `add_filter` (`patterns`, `action`),
`delete_filter` (`pattern`), `add_webhook`, `set_webhook` and `delete_webhook` (`id` and what was set, never the secret), `grant` and `revoke` (`role`), `ban`, `mute` and `shadow` (`reason`,
`expires_at`), `unban`, `unmute` and `unshadow` (null), `import` (`events`, those written; one for each call that wrote any). `hook_down` (`error`, `on_failure`) and `hook_up`
are by `flux` itself: a server stopped asking the hook of a board, or asks it again (`node`).

### The process

```
GET /v1/admin/stats
{ "node": "...", "version": "...", "go": "go1.27", "bus": "local" | "nats",
  "started_at": "...", "uptime_seconds": 3600, "goroutines": 120,
  "connections": 100, "subscriptions": 140, "rooms": 30,
  "database": { "max": 20, "total": 8, "in_use": 1, "idle": 7,
                "acquires": 5000, "waited": 12, "acquire_ms": 340 } }
```

It is about the one process that answered; `node` tells processes apart. `rooms` are
those it has sockets for. `waited` counts the acquires that found no idle connection,
and `acquire_ms` is the time spent in all of them.

## 10. Rooms for members

Who reads a board reads all of its rooms, except those whose `access` is `members`. These are for
their members, and for staff. A room says so itself, or follows its board. [private-rooms.md](private-rooms.md)
is about when to use what, and about what staff read.

To everybody else the room is as good as not there:

- Every call on it, and a `sub`, `send`, `typing` or `read` on a socket, is `not_member` (403), or
  `unauthenticated` without a session. A role as `writer` or `moderator` is not membership.
- It is in no list of rooms, `unread`, `mentions` or search, and `counts` has zeros. A message in it may
  mention somebody who is not in it: they do not hear of it, and find it in `mentions` once they are.
- On a board with `public_read` too, nothing of it is cacheable and the `url` of a file is signed and expires.
  A `url` that was given out works until then, for somebody who was removed meanwhile as well.

**That there is a room by a name one knows is not hidden**: `not_member` says so. Of names that
begin with `~` it is, as they answer it whether there is a room or not.

`GET R` and the lists of rooms have

| | |
| --- | --- |
| `access` | `open` or `members`, in effect |
| `history` | `all`, or `since_join`: members read from where they joined, and `floor_seq` is that for them. Nothing older is in any list, search, `pins` or file; `messages` and `last_activity` still count all |
| `title` | a name to show, `""` when it has none; 200 bytes at most |
| `role` | `member` or `owner`, null in an open room |
| `direct` | null, or for a conversation `{ "people": [ ... ] }`, members as below |

### Who is a member

There are three ways in:

1. **The site's backend** says so, with `B/rooms/{room}/members` below.
2. **`rooms` in the user token** names the room. Nothing is stored: the user is not among `members`, gets no
   `mention` frames of the room, and reads all of it whatever `history` says. It holds until the session
   ends, 1 h by default, and **cannot be taken back before that**.
3. **An owner** of the room adds them, on a board that has `member_rooms`.

```
GET R/members?cursor=&limit=
{ "members": [ { "id": "p_...", "kind": "user", "name": "Ann", "role": "owner", "joined_at": "..." } ], "next": "..." }
```

is for members, by id. `kind` and `name` are null for somebody who was never here. On boards with `user_ids` those of the kind `user`
have `user`, the site's own id of them, as senders do (section 4). A participant is named by
its id or, here and in all calls of this section, by `user:` and the site's own id.

A participant that joins has read what is there, so the room is among its `mine=1` with `unread` 0.

### Rooms that participants make

| call | who | |
| --- | --- | --- |
| `POST /v1/boards/{board}/rooms` | who `member_rooms.create` says | `{ "title", "history", "people": ["p_...", "user:42"] }`, all optional; answers `{ "room": "~..." }`. The caller owns it |
| `PATCH R` | owners | `{ "title" }`; 204 |
| `POST R/members` | owners | `{ "people": [...], "role": "member" \| "owner" }`, 50 people at most; answers `{ "added", "removed" }`, lists of ids. Without `role` those who are in it keep theirs |
| `DELETE R/members/{participant}` | owners, or oneself as `me` | the same answer |

- An id of somebody who was never here is `not_found`; `user:` takes anybody.
- `forbidden` when the board or the role does not allow it, or one of the people and the caller block
  each other. `too_large` past `member_rooms.max` rooms owned on the board, or 10,000 members.
- **Nobody is asked before they are added.** They may leave, and block who added them.
- A room whose last owner left has none; staff make one.
- Anybody who is banned or muted there, or on a board that is `restricted`, may only leave.
- These changes, conversations and blocks have a rate of their own: 60 a minute, 20 at once.

### Conversations

A conversation is a room for members between a few people, on a board that has them.

```
POST /v1/boards/{board}/direct
{ "people": ["user:42"] }

200
{ "room": "~dm-...", "created": true, "people": [ { "id": "p_...", ... }, ... ] }
```

- **The same people have the same room**, whoever asks and in whatever order; the caller is one of them,
  named or not. From then on it is a room like others: `GET R/events`, `sub`, `send`.
- `rooms?mine=1&direct=1` is the caller's conversations, the last active first, with `unread`. One that
  nobody wrote in yet has `last_activity` null.
- More than two may leave, and come back by asking for it again; who asks for it does not bring back others
  who left. Two may not leave. Nobody is added: other people are another conversation.
- `history` is `since_join`, which matters only to who left and came back.
- `forbidden` for one who may not begin it. The board says who: `users`, `shared` (each of the others is in a
  room for members with the caller) or `staff`. Anonymous participants take part where the board has
  `direct.anonymous`. Finding one that exists does not ask for that again.
- `write` of the board and the room count here as anywhere.

### Blocks

| call | |
| --- | --- |
| `GET /v1/boards/{board}/blocks` | `{ "blocks": [ { "id", "name", "at" } ], "next" }`, by id: whom the caller blocks |
| `PUT /v1/boards/{board}/blocks/{participant}` | 204, also when it was so |
| `DELETE /v1/boards/{board}/blocks/{participant}` | 204 |

A block counts on every board of the tenant. Between the two, whoever blocked whom:

- Their conversation can be read, and takes nothing but redactions: `can_write` is false, and a send is `forbidden`. Both get a
  `standing` for the room, so **who is blocked can tell**.
- Neither begins a conversation with the other in it, or adds the other to a room.
- **In rooms they share nothing changes**, larger conversations included. A client that wants to hide the messages of who
  is blocked does so by `GET .../blocks`.

### On a socket

`membership` goes to every socket of the participant on the board, subscribed or not, when it is added or
removed, or its role is set. A client adds the room to its list or takes it off. It may be lost like any
frame: `rooms?mine=1` knows.

`unsub` ends one subscription: the participant was removed, the room became one for members, or a `hello`
renewed the session without the room in its `rooms`. Nothing of the room comes after it. A client drops
what it shows, and may `sub` again once it is let in.

### By staff

```
POST B/rooms/{room}/members
{ "add": ["user:42", "p_..."], "remove": ["user:7"], "role": "member" | "owner" }
{ "added": ["p_..."], "removed": ["p_..."] }
```

- 1000 at most together. Those added need not have been here. Who was in it, or was not, is not in the answer
  and no error. `role` is given to all of `add`; without it those new are `member`s.
- The room has to exist: `PATCH` it with `{ "access": "members" }` first. **In an open room members mean nothing**
  until its `access` changes, so add them before.
- `access` and `history` can be changed at any time, but not of a conversation (`invalid`). Making a room `members`
  does not take back what was read before.
- **Deleting a room for members on a board whose `access` is `open` frees its name**: whoever writes to it next
  begins an open room. Close it instead, or have the board's `access` be `members`. Names with `~` do not come back.

`POST B/direct` with `{ "people": [...] }`, all of them, finds or begins a conversation, and does not look at
blocks or at who may begin it, only that the board has conversations. A block still keeps it from being created.

**What staff read of conversations** is the board's `direct.staff`:

- `reported`, the default: `GET B/rooms/{room}/events` answers only the messages with open reports and the 10 seqs
  before and after each, 200 at most, with `"only_reported": true`, whatever is asked for. There are no `pins`.
  Search by staff and the events of a participant leave conversations out.
- `all`: like any room.

Either way reports and messages that wait are shown with their text, and exports and webhooks have everything.
Whatever answers staff with messages of a conversation, whichever part of it, first writes `read_direct` to the log, once in 10 minutes for the
same member of the staff and conversation; [private-rooms.md](private-rooms.md) goes through the calls. **flux is not end-to-end encrypted**: who runs the server or has its database can
read every conversation.
