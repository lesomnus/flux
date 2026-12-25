# flux SDK

Comments and chat for a site that draws its own screens. The SDK gives data and
functions; there are no components and no CSS.

| package | what |
| --- | --- |
| `@lesomnus/flux` | the client; no dependencies. Browsers and Node 22 or later |
| `@lesomnus/flux-react` | hooks over it, for React 18 or later |

It speaks [the flux protocol](../docs/protocol.md).

## Install

The packages are not on npm yet. From this directory, `npm ci && npm run build`,
then `npm pack -w @lesomnus/flux -w @lesomnus/flux-react` makes tarballs to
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
  a key registered at flux. As a function it is called at every renewal, about
  once an hour, so it can fetch a fresh one. While it gives null the visitor is
  anonymous. Call `flux.renew()` (or `useSession().renew()`) when they sign in or
  out. Never sign in the browser.

```ts
createFlux({ url, board, userToken: () => fetch('/api/flux-token').then((r) => (r.ok ? r.text() : null)) });
```

## Errors

Everything rejects with a `FluxError`; look at `code`. The functions of `useSend`
do not reject: they resolve to undefined and leave the reason in `error`.

## What it promises, and what it does not

- A write that resolved is stored, once, however often it had to be sent.
- A room's writes go out one at a time, in the order they were made. So a page
  writes to one room at most once per round trip, and one that is being retried
  holds up those behind it.
- A write is tried 5 times, for some 5 to 10 seconds when the server refuses at
  once and longer when it does not answer. A `failed` message whose error is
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
  - A room that was deleted and written again is noticed at the first event whose
    seq the timeline holds under another id, or on reconnecting. When the new room
    has already grown past the old one, the two may be mixed until a reload.
- Only messages are optimistic. A reaction, an edit and a redaction show when the
  server has answered.
- A list from `room.list()` or `useMessages` is a page that was read, brought up
  to date with the writes this page hears of. A reaction that was stored while the
  page was being read may count twice until `refresh()`.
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
- Session lifetimes are measured with the visitor's clock. A wrong one costs a
  refused request now and then, not the session.

## Working on it

```sh
npm ci
npm run typecheck
npm test
npm run build && npm run build:examples
```

The tests run over real HTTP and WebSocket against a fake server
(`packages/testing`). `npm run test:real` builds the message server of this
checkout, runs two of it with NATS in Docker, points the same tests at one, and
then stops and starts NATS between the two. For any other server
set `FLUX_TEST_URL`; it needs the boards and the key of
[`test-server/directory.yaml`](test-server/directory.yaml). `test/fake.test.ts`
uses the fake in either case, since it needs a server that misbehaves when told.

To see the examples, `npm run build`, start `npm run fake`, and then
`npm run dev -w flux-example-comments` or `npm run dev -w flux-example-chat`.
Their `.env.example` says what can be set.
