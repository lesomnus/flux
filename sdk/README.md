# flux SDK

Comments and chat for a site that draws its own screens. The SDK gives data and
functions; there are no components and no CSS.

| package | what |
| --- | --- |
| `@lesomnus/flux` | the client; no dependencies. Browsers and Node 22 or later |
| `@lesomnus/flux-react` | hooks over it, for React 18 or later |
| [`@lesomnus/flux-server`](#the-sites-backend) | signs who a user is; for the site's backend, on Node 22 or later |
| [`@lesomnus/flux-admin`](#administration) | rooms, roles, bans, usage; for a backend or a console. No dependencies |

It speaks [the flux protocol](../docs/protocol.md).

## Install

The packages are not on npm yet. From this directory, `npm ci && npm run build`,
then `npm pack -w` with the name of each package you need makes tarballs to
install. They are ESM only.

## Start

```ts
import { createFlux } from '@lesomnus/flux';

const flux = createFlux({ url: 'https://flux.example.com', board: 'blog' });
```

A client is for one board, and has one socket. Make one per board and page. It calls nobody until something is read, written or
subscribed. A room needs no setup: its name is whatever the site calls the thing,
such as a post's id.

## Comments: no socket

```ts
const room = flux.room('post-42');
const { messages, next } = await room.messages({ order: 'top', limit: 20 });
const root = await room.send('First!');
await room.send({ body: 'Second.', thread: root.id });
await room.messages({ order: 'old', thread: root.id }); // the replies
await room.react(root, '👍');
```

`room.list({ order, thread })` does the paging and shows what this page writes.
In React:

```tsx
function Comments({ post }: { post: string }) {
	const { canWrite } = useRoom(post);
	const { messages, hasMore, loadMore } = useMessages(post, { order: 'new' });
	const { send, toggleReaction } = useSend(post);
	// draw them
}
```

On a board with public reads, pass `publicRead: true` to `createFlux`: reading
then takes one cacheable request and no session.

## Chat: one socket

```ts
const sub = room.subscribe(); // all rooms share one socket
await sub.ready;
room.timeline.subscribe(() => draw(room.timeline.getSnapshot().messages));
room.setTyping(true);
sub.close();
```

In React, `useTimeline(name)` subscribes while mounted; `useTyping(name)` and
`usePresence(name)` go with it. A message that did not change is the same object
from one snapshot to the next, so `memo` on a row works.

A message being sent is in the list at once with `status: 'pending'`. When the
SDK gives up it stays as `failed`, for `room.retry(id)` or `room.discard(id)`.

`room.sendEvent({ type: 'com.example.poke', content })` and `room.onEvent(fn)`
carry events of the site's own.

## Who the visitor is

- **Anonymous.** The SDK makes a random seed and keeps it in `localStorage` under
  `flux.seed`. Whoever holds the seed is that visitor, and clearing the storage
  makes a new one. A site may pass its own `seed`. Whether one seed is the same
  person on every board is the board's setting, not the SDK's.
- **Signed in at the site.** Pass `userToken`, a JWT the site's backend signs with
  a key registered at flux ([how](#the-sites-backend)). As a function it is called at every renewal, about
  once an hour, so it can fetch a fresh one. While it gives null the visitor is
  anonymous. Call `flux.renew()` (or `useSession().renew()`) when they sign in or
  out. Never sign in the browser.

```ts
const userToken = async () => {
	const r = await fetch('/api/flux-token');
	if (r.status === 401) return null; // not signed in
	if (!r.ok) throw new Error('no token'); // or the visitor would turn anonymous
	return r.text();
};
createFlux({ url, board, userToken });
```

## What the visitor may do

`useRoom(name)`, or `room.state` once `room.info()` was called, has `canWrite`,
`canReact` and `closed` with roles, bans and mutes counted. While the room is live
it follows what staff change; it is read again when a write is refused, too.

A mute shows with the first write it refuses: `restriction` is then
`{ code: 'muted', until }`, and goes when the time is over.

```tsx
const { canWrite, closed, restriction } = useRoom(post);
if (restriction) return <p>You are {restriction.code}{restriction.until && ` until ${new Date(restriction.until).toLocaleString()}`}.</p>;
```

Whoever is banned from the board goes on reading, live too, in a session that is
nobody's: `useSession()` has the `restriction` and no participant. One who is banned
from a single room has an error in its timeline, and the other rooms go on.

## The site's backend

`npx flux-keygen --kid acme-2026 --out flux.pem` makes a key and prints what to put
under the tenant's `keys` in [the directory file](../docs/msg.md#the-directory-file).
A control plane takes the public key instead, and gives the `kid` to sign with.
In code it is `generateKey()`. Then a route tells the page who is signed in:

```ts
import { signUserToken } from '@lesomnus/flux-server';

app.get('/api/flux-token', (req, res) => {
	if (!req.user) return res.sendStatus(401);
	res.set('Cache-Control', 'no-store').type('text/plain').send(
		signUserToken({ key: process.env.FLUX_KEY!, kid: 'acme-2026', alg: 'EdDSA', sub: req.user.id, name: req.user.name }),
	);
});
```

[`examples/user-token`](examples/user-token/src) is that route with nothing but Node.
`key` is PEM, a JWK or a `KeyObject`, or the secret for `HS256`. `roles` makes a user
a `writer` or a `moderator`, `board` keeps the token to one board, and `expiresIn` is
in seconds, 600 by default. A session that a token opened outlives it, by an hour at
most by default: that is how long a role taken out of the token still works.

## Administration

```ts
import { createFluxAdmin } from '@lesomnus/flux-admin';

const admin = createFluxAdmin({ url, token: process.env.FLUX_STAFF_TOKEN! });
const room = admin.board('blog').room('post-42');
await room.close();
await room.redact(eventId, { reason: 'spam' });

const acme = admin.tenant('acme');
await acme.mute({ participant, board: 'blog', expiresAt: new Date(Date.now() + 86_400_000) });
for await (const entry of acme.log()) console.log(entry.by, entry.action);
```

It has every call of [section 9 of the protocol](../docs/protocol.md#9-administration),
with fields named the JavaScript way. `admin.board(id)` has rooms, `admin.tenant(id)`
people, bans, roles and the log; `admin.tenants()`, `usage()` and `stats()` are the
operator's. A list is walked with `for await`, which reads page after page, or read a
page at a time with `.page()`, which gives `{ items, next }`, or up to a number of
items with `.take(n)`.

Everything rejects with a `FluxAdminError`; look at `code`. Reads that got no answer
are tried twice more. A change is not, so after `network` it may have been made.
The token does all that its role allows, so it stays on the backend, or in a console
where staff have their own. The control plane gives passes that end after 5 minutes:
let `token` be a function that keeps one. It is asked again, with the pass that was
refused, when the server does not take it any more.

```ts
let pass: string | undefined;
createFluxAdmin({ url, token: async (refused) => (pass && pass !== refused ? pass : (pass = await getPass())) });
```

### An announcement room

Staff write and everybody reacts. Set the room up once, on the backend:

```ts
await admin.board('blog').room('news').set({ write: 'writers' });
```

Then have the site say who its writers are, when it signs who they are:

```ts
signUserToken({ key, kid, alg: 'EdDSA', sub: user.id, name: user.name, roles: user.isEditor ? ['writer'] : [] });
```

The page needs nothing special: `useRoom('news').canWrite` is true for them alone,
and `canReact` for everybody. The role in a token is for the whole board. For somebody
who writes in this room only, or at once, grant it instead:
`admin.tenant('acme').grant({ user: user.id, role: 'writer', board: 'blog', room: 'news' })`.

## Errors

Everything rejects with a `FluxError`; look at `code`. The functions of `useSend`
do not reject: they resolve to undefined and leave the reason in `error`.

## What it promises, and what it does not

- A write that resolved is stored, once, however often it had to be sent.
- A room's writes go out one at a time, in the order they were made. So a page
  writes to one room at most once per round trip, and one that is being retried
  holds up those behind it.
- A write is tried 5 times, for some 5 to 15 seconds when the server refuses at
  once and longer when it does not answer. When the server says how long to wait
  (`rate_limited`), that is waited for, up to 30 seconds a time; a write that would
  have to wait longer fails at once, and its error has `retryAfter`. A `failed` message whose error is
  `network` or `unavailable` got no answer: the server may have it. With any other
  code the server refused it.
- A read position sent over the socket is not acknowledged and may be lost with it;
  the next `markRead` of a later seq makes up for it.
- A subscribed timeline ends up with the log: in order, nothing twice, nothing
  missing. Events that were lost arrive later, not never: with the room's next
  event, or in a quiet room when the server says that it may have missed some, as
  it does after servers lost sight of each other. The exceptions:
  - After missing more than 2000 events it starts over from the newest page
    (`timeline.maxCatchUp`), and `onEvent` skips what was between.
  - It holds 10000 events and then forgets the oldest tenth, to be paged in again
    (`timeline.maxEvents`), also while somebody is looking at them.
  - What retention removes on the server stays on a screen that has it.
  - A room that staff delete is emptied at once, in lists too while it is live. When
    the news of it is lost, the SDK finds out when it reconnects or reads the log. A
    page that was there before the room was learns which life of the room it is in
    within a second or so of the first event; deleted and written again before that,
    old and new may be mixed until a reload.
- `canWrite` and `canReact` are what was true when the room was last read. Nobody
  tells a page of a role that was granted or of a mute that was lifted: it hears of
  them with its next write, on reconnecting, or on `refresh()`. After staff change a
  room it goes by the policy alone for up to a second.
- A ban without an end is asked about again when the session is renewed, about once
  an hour, or on `flux.renew()`.
- Only messages are optimistic. A reaction, an edit and a redaction show when the
  server has answered.
- A list from `room.list()` or `useMessages` is a page that was read, brought up
  to date with the writes this page hears of: its own, and everybody's while the room
  is live.
- With `publicRead`, a reload within a few seconds of a write may not show it yet,
  and `myReactions` does not know the reactions made before the page loaded.
  Pressing one of them finds out.
- `unreact` with only a message's id looks back 2000 events for a reaction the SDK
  has not seen.
- On a board whose anonymity is `session` every session is a new participant, and
  a session is renewed about once an hour. The SDK keeps showing the visitor's
  earlier messages as `mine` until the page is reloaded, but the server refuses to
  edit or redact them (`forbidden`), and a reaction made before the renewal is
  somebody else's: it cannot be taken back, and the visitor can react again.
- Typing and presence are hints. Somebody who goes silent stops typing after 6
  seconds; presence is an estimate.
- A client holds 50 live rooms. The one after that gets an error in its timeline.

## Working on it

```sh
npm ci
npm run typecheck
npm test
npm run build && npm run build:examples
```

The tests run over real HTTP and WebSocket against a fake server
(`packages/testing`), which has no administration API. `npm run test:real` builds the message server of this
checkout, runs two of it with NATS in Docker, points the same tests at one, and
then stops and starts NATS between the two. For any other server
set `FLUX_TEST_URL`; it needs the boards and the key of
[`test-server/directory.yaml`](test-server/directory.yaml). `test/fake.test.ts`
uses the fake in either case, since it needs a server that misbehaves when told.

To see the examples, `npm run build`, start `npm run fake`, and then
`npm run dev -w flux-example-comments` or `npm run dev -w flux-example-chat`.
Their `.env.example` says what can be set.
