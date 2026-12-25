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
| room | one event log, named by the site that embeds it (a post id, `lobby`, ...) | 1..200 bytes of UTF-8, path-escaped in URLs |
| event id | chosen by the client, the idempotency key of a send | a UUID, lowercase canonical; UUIDv7 recommended |
| seq | the position of an event in its room, assigned by the server | integer, 1.., gapless as written, see section 7 |
| participant id | who wrote | `p_` + 26 chars, derived from (tenant, kind, subject) |

A room does not exist until something is written to it. Reading a room nobody
wrote to answers an empty room with `head_seq: 0`, and stores nothing.

## 2. Sessions

```
POST /v1/session
{ "board": "demo", "seed": "<secret kept by the browser>", "user_token": "<jwt>", "name": "hint" }

200
{ "token": "...", "expires_at": "...",
  "participant": { "id": "p_...", "kind": "anon" | "user", "name": "...", "roles": [] },
  "can_write": true,
  "board": { "id": "demo", "preset": "comments" | "chat", "write": "...", "react": "...",
             "features": { "typing": true, "presence": true } } }
```

- `seed` and `user_token` are both optional. With neither, the session is a
  reader: `participant` is null and `can_write` is false, unless the board's
  anonymity is `session`.
- The token is opaque to clients and is sent as `Authorization: Bearer <token>`.
  It lives one hour by default; a client asks again with the same inputs before
  it ends. Nothing is revoked early: a ban is noticed when the token is renewed,
  and by the process that holds the participant's connections as soon as it
  hears of it.

### Anonymous participants

The subject is `HMAC-SHA256(tenant secret, scope || 0x00 || seed)`, and the
board's `anonymity` says what the scope is:

| anonymity | scope | so |
| --- | --- | --- |
| `tenant` | empty | one seed is the same participant on every board of the tenant |
| `board` | the board id | the same seed is a different participant on each board |
| `session` | random, per call; the seed is ignored | a different participant every session |
| `off` | | anonymous sessions only read |

Whoever holds a seed is that participant. The SDK makes one at random and keeps
it in the browser's storage; a site may hand its own.

### Participants the site vouches for

`user_token` is a JWT signed with a key the tenant registered. The header's `kid`
finds the key, and the key finds the tenant: a tenant named inside the token is
never read. Algorithms: `EdDSA`, `ES256`, `RS256`, `HS256`.

| claim | |
| --- | --- |
| `sub` | required; the site's own user id. One participant per (tenant, sub), on every board |
| `exp` | required |
| `name` | display name |
| `roles` | any of `writer`, `moderator` |
| `board` | optional; when present the token is good for that board only |

## 3. Policy

A board says who may write, and a room may override it.

| value | who |
| --- | --- |
| `anyone` | every participant, anonymous ones included |
| `users` | participants the site vouched for |
| `writers` | participants with the role `writer` or `moderator` |

`react` governs `m.reaction`; `write` governs every other type. An announcement
room is `write: writers` with `react: anyone`. A moderator may redact anybody's
event; everybody else only their own.

## 4. Events

```json
{ "id": "0199c3f4-...", "seq": 42, "type": "m.message", "ts": "...",
  "sender": { "id": "p_...", "kind": "anon", "name": "..." },
  "body": "plain text", "content": { },
  "target": null, "thread": null, "reply_to": null, "key": null,
  "edited_seq": null, "redacted": false,
  "reactions": { "👍": 3 }, "reply_count": 0, "score": 0 }
```

| type | fields a client sends | effect |
| --- | --- | --- |
| `m.message` | `body` (<= 16 KiB), `content` (any JSON, <= 64 KiB), `thread` (root id), `reply_to` | a message |
| `m.reaction` | `target`, `key` (<= 64 bytes) | one per (sender, target, key); a second is `already` |
| `m.edit` | `target` (the sender's own message), `body`, `content` | replaces what the target shows; the target's `edited_seq` is this event's seq |
| `m.redaction` | `target` | the target shows nothing and is `redacted`; redacting a reaction takes it back |
| anything else, with a dot in it | `body`, `content`, `target` | stored and delivered as it is; flux reads no meaning into it |

The log is append-only: an edit, a reaction and a redaction are events of their
own with their own seq, so a client that follows the log by seq hears of every
change. `reactions`, `reply_count`, `score`, `edited_seq` and `redacted` on a
message are the server's summary of those events, current as of the read.
`score` is the number of reactions.

## 5. HTTP

`R` is `/v1/boards/{board}/rooms/{room}`.

| | |
| --- | --- |
| `GET R` | `{ "head_seq", "floor_seq", "write", "react", "read_seq" }` |
| `GET R/events?view=log&after=&before=&limit=` | every event, relations included, ascending after `after` or descending before `before`. What a client fills a gap with |
| `GET R/events?view=messages&order=new\|old\|top&thread=&cursor=&limit=` | messages only, with their summaries; top level, or the replies of `thread`. `next` is the cursor of the next page, absent at the end |
| `POST R/events` | body is an event's client fields plus `id` and `type`; answers `{ "event", "duplicate" }`. The same `id` again answers the first event and `duplicate: true` |
| `PUT R/read` | `{ "seq" }`; a participant's read-through position, which only moves forward |

`limit` is 50 when absent and at most 200. `floor_seq` is the oldest seq still
kept (section 8); a reader asking below it gets what is left.

A board with `public_read` answers the two `GET`s with no token, and marks them
cacheable for a few seconds. Every other call needs a session.

Errors are the HTTP status and `{ "error": { "code", "message" } }`:
`invalid` 400, `unauthenticated` 401, `forbidden` 403, `not_found` 404,
`already` 409, `too_large` 413, `rate_limited` 429, `unavailable` 503.

## 6. WebSocket

`GET /v1/ws`, then one JSON object per text frame, each with an `op`.

Client to server:

| op | fields | answer |
| --- | --- | --- |
| `hello` | `token` | `ready`. Must be first. Sent again later, it renews the session |
| `sub` | `ref`, `board`, `room` | `sub` with `ref`, `head_seq`, `floor_seq` |
| `unsub` | `board`, `room` | |
| `send` | `ref`, `board`, `room`, `event` | `ack` with `ref` and `event`, or `err` |
| `typing` | `board`, `room`, `on` | |
| `read` | `board`, `room`, `seq` | |
| `ping` | | `pong` |

Server to client:

| op | fields |
| --- | --- |
| `ready` | `participant`, `expires_at` |
| `event` | `board`, `room`, `event` |
| `typing` | `board`, `room`, `participant`, `on` |
| `presence` | `board`, `room`, `count` |
| `err` | `ref` when it answers one, `code`, `message` |
| `bye` | `code`: `expired`, `slow`, `banned`, `shutdown`; the server closes after it |

**The socket never replays.** `sub` answers where the room's head is; a client
that is behind reads `(its seq, head_seq]` over HTTP, and does the same when an
`event` arrives whose seq is not the next one. Reconnecting is the same thing.
An `event` for a message's summary changing is not sent: the reaction, edit or
redaction that changed it is.

`typing` and `presence` are not stored and may be lost. `presence.count` is how
many sockets are subscribed to the room, as counted by the process the client is
connected to plus what it last heard from the others: an estimate.

A connection may hold 50 subscriptions. A client that does not read is sent
`bye: slow` once 256 frames wait for it.

## 7. What is promised

- An event answered by `POST` or `ack` is stored. Its seq is larger than that of
  every event stored in the room before it.
- Seqs in a room have no gaps when written. Retention (section 8) removes from
  the old end, and a room deleted and written again starts over.
- Delivery over the socket is at most once and in no promised order. Order and
  completeness come from seq, and a client that follows section 6 ends up with
  the log.
- Limits are soft unless this page says otherwise: they are checked without
  locks, by the process that happens to serve the call, and can be exceeded for
  a while. [limits.md](limits.md) lists each one and how far off it can be.

## 8. Retention

A board may keep at most so much of a room: an age, a number of events, a number
of bytes. A sweep removes the oldest events past any of them and moves the
room's `floor_seq`. Between sweeps a room holds more than its limit. A message
removed this way takes its reactions and edits with it; a reply to it stays and
names a thread root nobody can read any more.

## 9. Administration

`/v1/admin/...`, with a credential of the tenant's staff or of the deployment's
operator instead of a session. It covers what the consoles need: listing rooms
and participants, a room's policy override, redaction by staff, bans and mutes,
roles granted to a participant, retention settings, deleting a room, usage. Its
paths and bodies are written here by whoever implements it, before it is served.
