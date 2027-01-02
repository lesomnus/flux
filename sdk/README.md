# flux SDK

Comments and chat for a site. Either [paste a tag](#tags-to-paste) and have it all drawn,
or take the data and functions and draw your own screens: the client and the hooks have
no components and no CSS.

| package | what |
| --- | --- |
| `@lesomnus/flux` | the client; no dependencies. Browsers and Node 22 or later |
| `@lesomnus/flux-react` | hooks over it, for React 18 or later |
| [`@lesomnus/flux-elements`](#tags-to-paste) | `<flux-comments>`, `<flux-chat>`, `<flux-directs>` and `<flux-count>`, for any page. No framework |
| [`@lesomnus/flux-content`](#more-than-text) | the markup of a board as safe HTML or as text. No dependencies |
| [`@lesomnus/flux-push`](#notifications) | push messages, with the service worker that shows them |
| [`@lesomnus/flux-react-native`](../docs/mobile.md) | the client and the hooks for apps in React Native and Expo: storage, background, files, lists |
| [`@lesomnus/flux-server`](#the-sites-backend) | signs who a user is; for the site's backend, on Node 22 or later |
| [`@lesomnus/flux-admin`](#administration) | rooms, roles, bans, usage; for a backend or a console. No dependencies |

It speaks [the flux protocol](../docs/protocol.md).

## Install

The packages are not on npm yet. From this directory, `npm ci && npm run build`,
then `npm pack -w` with the name of each package you need makes tarballs to
install. They are ESM only.

## Tags to paste

```html
<script src="/flux-elements.iife.js" data-url="https://flux.example.com" data-board="blog" defer></script>

<flux-comments room="post-42"></flux-comments>
<flux-chat room="lobby" label="Lobby"></flux-chat>
<small><flux-count room="post-42"></flux-count></small>
```

| comments | chat |
| --- | --- |
| ![comments](packages/elements/docs/comments-en-light.png) | ![chat in the dark, in Korean](packages/elements/docs/chat-ko-dark.png) |
| ![live comments, with a button for two new ones](packages/elements/docs/comments-live-light.png) | ![a search in the chat](packages/elements/docs/search-en-light.png) |

The script is `dist/flux-elements.iife.js` of `@lesomnus/flux-elements`. It has the client and
plain comments in it, and loads the rest from the files next to it once something needs them, so **copy
all of `dist/flux-elements.*.js`**. With gzip:

| a page | loads |
| --- | --- |
| counts alone, by [their own script](#counts-alone) | 5 kB |
| comments in plain words | 59 kB |
| comments with links, emoji or markup | 62 kB; a poll is 2 kB more, files 1 kB, proof of work 3 kB |
| a chat | 64 kB; the bell of notifications is 1 kB more, links and emoji 4 kB, files 1 kB, search and members 2 kB, also unasked once the page is idle |
| all there is | 77 kB |
| `dist/flux-elements.all.iife.js`, the same in **one file** | 73 kB |

What a button needs begins to load when the pointer or the focus comes to it; on a slow connection it may
still open a moment after it is pressed, and what is typed before its field is there is lost.

Take the one file where you want to copy a single one, pin it with `integrity`, or allow
scripts by `nonce` alone, which lets no script load another. From another origin than the page's the others
need `Access-Control-Allow-Origin`, since they are modules; the console sends it. `dist/flux-elements.js` is
the first file as a module, for `<script type="module">`. In a bundler
`import '@lesomnus/flux-elements'`: it shares the client with the rest of the page's code, and makes files of
its own of what is loaded later. [`examples/embed`](examples/embed/index.html) is a page with all three tags.

| attribute | |
| --- | --- |
| `url`, `board` | may be on each tag instead of on the script |
| `room` | what the page is called, such as a post's id |
| `user-token` | the site's signed token of the visitor. It ends, so rather set a function, below |
| `name` | a name to suggest for an anonymous visitor |
| `lang` | `en` or `ko`; else that of the page around it, and English for all others |
| `theme` | `light` or `dark`; else what the visitor's system says |
| `label` | the title |
| `reactions` | what to offer, `👍 ❤️ 😂 🎉` without it |
| `sort` | on comments: `new`, `old` or `top` to begin with |
| `live` | on comments: follow what others write, [below](#live-comments) |
| `typing` | on a chat and the conversations: `on` tells others when the visitor types and shows who else does, as without it; `send` and `receive` do one of the two, `off` neither. It may change at any time: [who is typing](#who-is-typing) |
| `presence` | on a chat and the conversations, for boards that list who is here: `on` has the visitor in the list and shows it, as without it; `show` and `receive` do one of the two, `off` neither. It may change at any time: [who is here](#who-is-here) |
| `plain` | on a count: the number alone |

```js
FluxElements.configure({ // or import { configure }
	userToken: async () => (await fetch('/api/flux-token')).text(), // see "Who the visitor is"
	strings: { noComments: 'Be the first.' }, // the names are in src/strings.ts
});
document.querySelector('flux-chat').renew(); // the visitor signed in or out
addEventListener('flux-message', (e) => count(e.detail.event, e.detail.mine));
addEventListener('flux-error', (e) => report(e.detail.error.code));
```

Where the board has a [challenge](#what-keeps-strangers-off), the form says that it is being checked that one is no
robot, from the first letter typed. For a captcha give `configure()` a `captcha`, as `createFlux` has it, with
one thing more: `container`, an empty element in your page, inside the tag, to put the widget into. It shows above the text,
in the slot `captcha`.

`userToken`, `strings` and [`avatarFor`](#pictures-of-who-writes) are properties of each element, too, as are `live` and `plain`
for frameworks that set those, and `flux` on it is its client. `flux-count`, with `{ count }`, says when the number changes. A
`<a slot="sign-in" href="/login">` inside a tag takes the place of "Sign in to write here."

**Looks.** Custom properties go through: `--flux-accent`, `--flux-on-accent`, `--flux-bg`,
`--flux-fg`, `--flux-muted`, `--flux-surface`, `--flux-border`, `--flux-danger`, `--flux-mark`,
`--flux-radius`, `--flux-gap`, `--flux-padding`, `--flux-font`, for the chat `--flux-height`, and for live
comments `--flux-top`, how far below the top of the window the button stays: more than 8px under a fixed header. For the
rest there are parts: `flux-chat::part(message)`, `mine`, `mentioned`, `author`, `avatar`, `badge`, `body`,
`files`, `file`, `image`, `reaction`, `button`, `submit`, `composer`, `input`, `uploads`, `people`, `notice`,
`error`, `header`, `title`, `list`; of comments `comments`, `sort`, `replies`, `fresh`; of the chat `chat`, `log`, `pins`,
`divider`, `jump`, `around`, `typing`, `found`, `present` with `person` and `present-more` in it; and `count`. `reactors` is the small box that names who reacted, while a
reaction is pointed at or has the focus.

### Pictures of who writes

flux keeps no pictures: next to a name there is its first letter. Your site has them, and `avatarFor` finds them. It takes two things.

1. **The board says who somebody is at your site**: `user_ids: true`, next to `public_read` in the
   [directory file](../docs/msg.md#the-directory-file). A sender has `user` then, the `sub` of the token that your backend signed for them.
   It is off by default, since **whoever reads the board reads these ids**. Leave it off where they are not for everybody, such as e-mail addresses.
2. **The page turns it into a picture**, here with the profiles that the site has anyway:

```js
// on the site's backend, next to the route for tokens of "Who the visitor is", which has `sub: req.user.id`
app.get('/api/people/:id', async (req, res) => {
	if (!req.user) return res.sendStatus(401);
	const person = await profiles.find(req.params.id);
	if (!person) return res.sendStatus(404);
	res.set('Cache-Control', 'private, max-age=300').json({ photo: person.photo }); // "/photos/42.jpg", or null
});
```

```js
// on the page
FluxElements.configure({
	userToken: async () => (await fetch('/api/flux-token')).text(),
	avatarFor: async ({ user }) => {
		if (!user) return null; // anonymous, staff or a bot
		const res = await fetch(`/api/people/${encodeURIComponent(user)}`);
		return res.ok ? (await res.json()).photo : null;
	},
});
```

Where the address follows from the id that is all of it: `` avatarFor: ({ user }) => user && `/photos/${encodeURIComponent(user)}.jpg` ``.

- It gets `{ id, kind, name, user }` and returns the address of a picture, an element (or any node) to put there, nothing for what is there
  without it, or a promise of one of these. The letter is there until the promise is kept.
- It is a property of each element too: `document.querySelector('flux-chat').avatarFor = fn`. What the element has goes before `configure()`.
  It is used for messages, for the members of a room and for conversations.
- **Each person is asked about once** for each element, whatever came of it, for as long as the element is there. Another function
  begins anew, so in a framework pass the same one each time, and not one made while drawing. For many people at once, collect the ids of
  a moment in your function and fetch them together.
- An error, a picture that does not load and an address that is not `http:`, `https:` or `data:image/` leave the letter. A relative
  address is one of the page.
- An element is copied for each message, without its listeners. It is in the shadow tree, so the styles of your page do not reach it: use its
  `style`, or an element that brings its own. Screen readers pass over it, as the name is next to it, so put no link or button there.
- The part is `avatar` in any case: `flux-comments::part(avatar) { border-radius: 4px }`.
- A Content-Security-Policy needs the pictures' origin in `img-src` (`'self'` for the ones above, `data:` for such addresses), and
  the profiles' in `connect-src`. What it refuses shows as the letter.
- Pictures are asked for without a `Referer`. Who wrote and was erased is not asked about.

With the client or the hooks and your own screens it is `message.sender.user`.

### Markup, polls and emoji

They come with the board: see [docs/content.md](../docs/content.md). Bodies are drawn as Markdown,
unless the board has `format: plain`, and as they were typed until the board is known. Where the board has polls, whoever may make one has a button for it in the form. The emoji of
the board are in the pickers, and `reactions` offers only what the board takes. A message of
the site itself has the badge "Automated", since its name may be any. More parts: `poll`, `option`,
`new-poll`, `picker`, `previews`, `preview`.

A page with a Content-Security-Policy needs in `img-src` what is behind previews, `images` and the avatars of the
site's messages, which are at any https address. Without it they do not show.

### Rooms for members and conversations

They come with the board as well: see [docs/private-rooms.md](../docs/private-rooms.md). `<flux-chat>` in a room for members
shows its title and has a list of who is in it, where an owner may remove people and anybody may leave. Who is
not in it reads "This is only for its members." in place of the room, and the messages come by themselves once they are.

```html
<flux-directs></flux-directs> <!-- the conversations; the one that is chosen shows in place of the list -->

<flux-directs for="dm"></flux-directs> <!-- or next to it -->
<flux-chat id="dm" room=""></flux-chat>
```

```js
await document.querySelector('flux-directs').openWith({ user: '42' }); // "Write to Ada", by the site's id of them
addEventListener('flux-open', (e) => e.preventDefault()); // to show `e.detail.room` in your own way
```

| the conversations | one of them | a room for members |
| --- | --- | --- |
| ![a list of two conversations](packages/elements/docs/directs-en-light.png) | ![a conversation in the dark, in Korean](packages/elements/docs/direct-ko-dark.png) | ![a room with its members](packages/elements/docs/members-en-light.png) |

`openWith` rejects, and the list says so, when the board or a block does not allow it. The menu of a message has "Block" on boards where people make
rooms or conversations by themselves. What somebody blocked wrote is one line then, with "Unblock".
The tags neither make rooms nor add people: which people there are, only the site knows. For that there is
`flux.createRoom()` and `room.addMembers()`. More parts: `members`, `directs`, `direct`, `unread`; those of the chat go through `<flux-directs>`.

### Live comments

Without `live` the comments open no socket, and what others write shows on a reload or `refresh()`.
Most pages with comments need no more, and a page that many read costs the server nothing for as
long as it is open. With it:

```html
<flux-comments room="post-42" live></flux-comments>
```

- Replies counted, reactions, edits and removals change in place.
- New comments move nothing. A button says "2 new comments", stays in view, and puts them in.
  In replies that are open it stands next to "Hide replies".
- Each reader has a socket and a session, also one who never writes.
- After missing more than 2000 events, as when a laptop slept, some comments show only on a reload.

### Counts alone

A page that only has the number of comments next to each title, such as the index of a blog, needs none of the rest:

```html
<script src="/flux-elements.count.iife.js" data-url="https://flux.example.com" data-board="blog" defer></script>

<a href="/post-42">Hello</a> <small><flux-count room="post-42"></flux-count></small>
```

It is 5.1 kB with gzip, one file that loads no other, and asks for all counts of the page with one request (one for each
100 rooms and board, and more where the names are long). As a module it is `dist/flux-elements.count.js`, and in a bundler
`import '@lesomnus/flux-elements/count'`. The tag looks the same, takes `url`, `board`, `room`, `lang`, `theme` and `plain`, has
`strings` and `refresh()`, and tells `flux-count` and `flux-error`; for the page there is `FluxCount.configure({ url, board, strings })`.

What it does not do:

- **It has no session**, so the board has to have public reads. On another one `flux-error` has the code `unauthenticated`,
  and what is inside the tag stays. `user-token` is ignored.
- **A count stays as it was** when the page was loaded, up to 2 seconds old, until `refresh()`. It has no socket, and does
  not hear of what is written on the same page, as the count of the elements does.
- `flux` and `renew()` are not there, nor the other tags.

Both scripts may be on a page, though one with comments needs only the elements. The tag belongs to
whichever runs first: put the elements first if the counts are to follow what is written. `FluxElements.configure()` says nothing
to the tags of the small script, nor `FluxCount.configure()` to those of the elements, so give each script its `data-url` and `data-board`.

Without a tag, `createCounts({ url, board })` of `@lesomnus/flux` is `countList` without a client.

### In a framework

The tags work as they are in React 19, Vue 3 and Svelte 5; [`examples/vue`](examples/vue/src/App.vue)
and [`examples/svelte`](examples/svelte/src/App.svelte) are tested. Import `@lesomnus/flux-elements`
in the component, so that the tags are defined before they are drawn: only then does a
framework see that `userToken` is a property, and not turn the function into text. Or leave that one
to `configure()`.

| | |
| --- | --- |
| React 19 | `<flux-comments room={id} live userToken={fn} />`; events with `onflux-message={fn}`. Before 19, set properties and events through a `ref` |
| Vue 3 | tell the compiler that the tags are not components: `isCustomElement: (tag) => tag.startsWith('flux-')`. `:userToken="fn"`, `@flux-message="fn"` |
| Svelte 5 | `userToken={fn}`, `onflux-message={fn}` |

### Drawn on your server

`renderComments` of `@lesomnus/flux-server` gives the tag with the comments in it, which search
engines and visitors without JavaScript see, and which the script takes over without reading
anything again or moving anything: [docs/seo.md](../docs/seo.md).

### What they do not do

- The chat has 300 messages in the page at a time and the others in memory, so the scroll bar
  shows the place among those, and the browser's own search on the page finds no others.
- A screen reader is told what comes in every 5 seconds at most, and of more than 3 messages
  at once how many they are.
- Somebody who never wrote on the board has no name at the server, and is "Somebody" in a list of members or conversations.
- A report goes out with one press, and cannot be taken back.
- A message that was found is looked for in the last 1000 or so events before it. When it is
  further back the chat only says so.
- A chat outside the view does not count as read. One in view does, whoever looks.
- The number of people is an estimate, as is what a count says for 2 seconds.
- They are tried in Chromium 161, Firefox 162 and WebKit 27.2. By what they use they need
  Chrome 97, Firefox 104 or Safari 15.4 at least, which nobody tried.
- The texts are there in English and Korean; for another language pass `strings`.
- A Content-Security-Policy has to let the script in, and flux in `connect-src` (with
  `wss:`) and `img-src` (with `blob:`, for files being sent). Styles need nothing. Proof of work runs in a worker from
  a file next to the script when that is of the page's origin, and else in one from `blob:`; where
  `worker-src` (or `script-src`) allows neither, the page does it itself, in pieces, and the browser notes
  the refusal in its console. With Trusted Types and a list of `trusted-types`, the policy for the worker is `flux`.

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

With `live`, `useMessages` follows the room while it is mounted: what is shown changes in place,
`waiting` counts the new messages of others, and `showNew()` puts them in. `hold: false` puts them in
at once. Without React that is `room.list({ hold: true })` next to `room.subscribe()`.

```tsx
const { messages, waiting, showNew } = useMessages(post, { live: true });
{waiting > 0 && <button onClick={showNew}>{waiting} new comments</button>}
```

### Lists that are shown again

Another order, another reaction, replies that are closed and opened: who comes back to a list within a few
minutes finds it as it was, with all the pages that were read, and nothing loads. That is so for messages, replies
and who reacted, in `room.list()`, `room.reactorList()`, the hooks and the tags. Whether it is asked for again goes
by whether the room is live, not by how old it is:

| the room | what shows | requests |
| --- | --- | --- |
| is live, by anything on the page | the list, which followed the room meanwhile | none |
| is not | the list as it was, then as it is; `loading` stays false | one each time, for up to 200 messages or reactions |

- **The same options give the same list**, to all who ask, with one request: `order`, `thread`, `limit` and `hold`, or
  the message, `key`, `limit` and `poll`. `remember: false` among them makes one of its own.
- When the visitor becomes somebody else, is not let into the room any more or the client is closed, what is
  remembered is gone at once. A list that is on the page then empties and loads for who it is now.
- A list that nobody shows keeps no socket open and does not poll. The room is live for as long as something
  subscribes to it; when it was not for a while and caught up, the lists have too.
- When it cannot be read again, `error` says so and the list stays. When the server refuses it, it goes.
- `refresh()` reads the first page and has `loading` meanwhile, as ever.
- 20 lists of a room are remembered and 100 in all, for 5 minutes: [limits.md](../docs/limits.md).

```ts
createFlux({ url, board, lists: { remember: false } }); // each is read anew
```

Not remembered are the lists of rooms, conversations, mentions, members and search results, what `room.around()`
has, and what `room.messages()`, `room.reactors()` and `room.relations()` give. `room.timeline` keeps its messages by itself. On
a server that renders, no hook remembers anything.

### While it loads, on a server, and when it breaks

No hook suspends or throws what flux answers. Each has a state to show:

| | not there yet | failed |
| --- | --- | --- |
| `useRoom` | `info` is null and `error` too | `error`, until `refresh()` works |
| `useMessages`, `useRooms`, `useUnread`, `useMentions`, `useDirects`, `useMembers`, `useBlocks`, `useReactors`, `useAround` | `loading` | `error` |
| `useCount`, `useCounts` | the count is null | `error` |
| `useTimeline` | `status` is `idle` or `loading`; `reconnecting` when it had messages | `status` is `error` |
| `useSession` | `status` is `idle` or `opening` | `error` |

`canWrite` of `useRoom` is false until `info` is there, so a form waits for it and does not flash. When
`refresh()` runs again `info` stays while it does.

A server that renders the page gets the empty state of every hook and calls nobody; the
browser goes on from there. `createFlux` may be called there, too. In Next.js put the client,
the provider and what uses the hooks in files with `'use client'`.

To have the comments in the page, read them with `renderComments` and hand its `data` to
`useRoom(post, { initial })` and `useMessages(post, { initial })`, and the `initial` of `renderCounts`
to `useCounts(posts, { initial })`. The server draws them then, and the browser does not read them again
while they are fresh: [docs/seo.md](../docs/seo.md#react-and-nextjs).

An error boundary around the provider is for the rest, such as a missing provider or a mistake
in drawing: [`Boundary.tsx`](examples/comments/src/Boundary.tsx) is one, to put around
`<FluxProvider>`, so that the page stays when the comments do not.

## Chat: one socket

```ts
const sub = room.subscribe(); // all rooms share one socket
await sub.ready;
room.timeline.subscribe(() => draw(room.timeline.getSnapshot().messages));
room.setTyping(true);
sub.close();
```

`sub.ready` rejects when the room cannot be followed, and with the code `closed` when `sub.close()` comes before it is
ready, as when the visitor goes on to another room at once: there is nothing to tell them then. Who does not need
`ready` can leave it alone.

In React, `useTimeline(name)` subscribes while mounted; `useTyping(name)` and
`usePresence(name)` go with it. A message that did not change is the same object
from one snapshot to the next, so `memo` on a row works.

A message being sent is in the list at once with `status: 'pending'`. When the
SDK gives up it stays as `failed`, for `room.retry(id)` or `room.discard(id)`. Both
outlive a reload: see [unsent messages](#unsent-messages).

`room.sendEvent({ type: 'com.example.poke', content })` and `room.onEvent(fn)`
carry events of the site's own.

### Who is typing

`room.setTyping(true)` at every keystroke is all there is to do: it is sent every 8 seconds at most, and nothing is sent when
somebody stops. The others see them in `room.typing` until their message comes, or for 10 seconds after the last signal.
So it is a hint, and somebody who only pauses to think, or gave up, is there for a moment more.

```ts
const flux = createFlux({ url, board, typing: { send: prefs.showTyping } }); // both are on by default
flux.typing.send = false; // a switch in the visitor's settings: nobody is told, from now on
flux.typing.receive = false; // the server sends nothing of who is typing, and room.typing is empty
room.subscribe({ typing: false }); // the same for one room, where nothing on the page shows it
```

`setTyping` does nothing while `send` is off, so what calls it stays as it is. The hooks and
`createNativeFlux` go by the same: `useFlux().typing.send = false`. For the tags it is the attribute `typing`,
or `configure({ typing: 'receive' })` for all that do not have it; `<flux-comments live>` never asks for it.

**For your privacy notice.** That somebody types goes to everybody who may subscribe to the room, with the participant: the
id, the name and, on a board with `user_ids`, the site's own id of them. It is not stored. To keep it back is up to your app:
the server does not know what a person chose, and the SDK does not keep it, so set it on every page and in every app that the person uses.
For a whole board, turn the feature `typing` off. A room with more than 200 such sockets on one server shows
nobody: [limits.md](../docs/limits.md).

### Who is here

A board may list who has a room open, by name: `presence.list`, which is off unless the site turns it on. With `optional` a
visitor may stay out of the list, and with `required` nobody can.

```ts
room.present.subscribe(() => {
	const here = room.present.getSnapshot(); // null where the board has no list, and without a socket
	if (here) show(here.participants, here.count, here.truncated);
});

const flux = createFlux({ url, board, presence: { show: prefs.seen } }); // both are on by default
flux.presence.show = false; // a switch in the visitor's settings: the others hear that they left, from now on
flux.presence.receive = false; // the server sends no list, and room.present is null
room.subscribe({ presence: { receive: false } }); // for one room, where nothing on the page shows it
room.subscribe({ presence: { show: false } }); // not listed in this room, whatever its other subscriptions say
```

- `participants` has each user once, however many tabs they have, and the visitor too. Anonymous visitors are not in it but in
  `count`, which is of connections. "Here" is a page that has the room open, not somebody who looks at it.
- Who comes and who leaves shows at once, so somebody who reloads the page leaves and comes. `<flux-chat>` waits 1.5 seconds
  before it takes them off its row; do the same if the flicker matters.
- More than 200 are not listed: `truncated` is true then, and `participants` empty.
- A message about it may be lost. The SDK reads the list again every 2 minutes while something listens to `room.present`.

**Tell your visitors that they are seen.** `flux.session.getSnapshot().board?.presence.list` says whether, and whether they
have a choice: with `required` the server ignores `show: false` without a word, so do not offer a switch there. Where there is one, the
SDK does not remember it: set it on every page. `show: false` hides from the other readers; your staff see them.

The hook is `usePresent(room)`, and `useFlux().presence` has the switches. For the tags it is the attribute `presence`, or
`configure({ presence: 'receive' })` for all that do not have it, `<flux-comments live>` among them, which never shows the list
but has the visitor in it.

## Unsent messages

A message is kept in the browser from `room.send()` until the server has it. When the page is
reloaded or closed before that, the next page that opens the room, as a timeline or a list, shows it
at the end again, where messages that are being sent are, and goes on:

- One that was `pending` is sent again. It has the id it had, and the server stores an id once in a
  room, so it does not matter whether the first try arrived.
- One that was `failed` stays so, with its `error`, for `room.retry(id)` or `room.discard(id)`. The SDK
  does not send it by itself, whether it was refused or there was no answer.

Only new messages are kept. Reactions, votes, edits, redactions, events of `sendEvent()` that are no
messages, and what is typed but not sent are not. `room.discard()`, and `room.edit()` or `room.redact()` of a
message that is still on its way, take it out: the next page does not send it.

**Whose it is.** A message is kept with its participant, and only a page where the visitor is that
participant shows and sends it. When somebody else signs in, it leaves the page and waits for its writer.
Before the SDK has a session it does not know who writes, so a message is kept from then on.

> **Note.** Who writes anonymously and then signs in on the same page takes along what they wrote on it:
> the unsent messages are sent under the account. This is meant, for it is nearly always one person who
> sees they are not signed in. The SDK cannot tell when it is not: on a shared machine where one person
> writes as a guest and another signs in without a new page, the guest's unsent messages go out under the
> other's name. A page that must not have that calls `flux.outbox.clear()` before it signs somebody in.

**Files.** A message goes with files that are uploaded, and is kept once all of them are. An upload cannot be
taken up by another page, so a message that waits for one is lost with the page.

**Where.** In `localStorage` under `flux.outbox.<board>`, or in what `createFlux` has as `storage`.
`outbox` is another place, with `getItem`, `setItem` and `removeItem` that may return promises; `outbox: false`
keeps messages in memory alone, as does a browser without storage. For the tags it is
`configure({ outbox })`.

**It is plain text**, which any script of the page's origin and whoever uses the browser can read, until the message is
sent or 7 days are over. `flux.close()` and signing out leave it there, or the message would be lost. Where
people share a machine, forget it when they sign out:

```ts
await flux.outbox.clear(); // for this board, of everybody who wrote in this browser
await flux.renew();
```

With the tags, `flux` is a property of each element. How much is kept, and when a message may
come twice after all, is in [limits.md](../docs/limits.md).

## Many rooms: counts, channels, unread, mentions

A listing of posts wants the number of comments next to each. Let every item ask for its
own; what mounts at once is one request for up to 100 rooms, with the names sorted so
that a cache can answer:

```tsx
function CommentCount({ post }: { post: string }) {
	const { count } = useCount(post);
	return <>{count?.messages ?? '…'} comments</>;
}
```

| | without React | |
| --- | --- | --- |
| `useCount(name)`, `useCounts(names)` | `flux.counts(names)`, `flux.countList(names)` | messages of each room, replies included |
| `useRooms({ mine, order, poll })` | `flux.rooms()`, `flux.roomList()` | rooms the visitor is in, or all of them where the board has `room_list` on |
| `useUnread({ poll, live })` | `flux.unread()`, `flux.unreadList()` | the visitor's rooms with something new |
| `useMentions({ live, onMention })` | `flux.mentions()`, `flux.mentionList()`, `flux.onMention(fn)` | messages that mention the visitor |

The first of each pair reads one page, `{ rooms | mentions, next }`; the second is a store
that pages itself with `loadMore()` and follows what the page hears.

```ts
await room.send({ body: '@anna look', mentions: [anna.id] }); // or mentionUsers: ['anna'], the site's ids
const stop = flux.onMention(({ room, event }) => notify(room, event.body)); // keeps the socket open
await room.markRead(); // in every tab
await room.pin(message); // for whom useRoom(name).canPin says: writers and moderators, or moderators alone; .pins has them
```

- **`unread` may be too high, never too low.** It counts reactions, edits, redactions and
  the visitor's own events. Show a dot, or "9+".
- **Nothing but mentions is told of a room that is not live.** So `useUnread` asks every 30
  seconds while the page is visible, and when the visitor comes back to it; `poll`
  changes that, and 0 turns it off. `useRooms` asks only when `poll` is given. What comes
  in a live room that is not on the list yet shows within some 10 seconds.
- **On a board with public reads a count may be 2 seconds old**, but for the writes this
  page hears of. The redaction of an event of a type of the site's own counts as that of
  a message until the count is read again.
- `onMention` tells each mention once, and not those that came while the socket was away,
  unless their room is live. `useMentions` has them after the next read, which follows
  a reconnect.
- Pins follow what the page hears; the reactions on them are as when they were read.
  Retention may remove a pinned message, and nobody tells.

## Rooms for members, conversations, blocks

[docs/private-rooms.md](../docs/private-rooms.md) says what a board sets up for them, and who reads what: flux is not end-to-end encrypted.

```ts
const room = await flux.createRoom({ title: 'Plans', people: [{ user: '42' }] }); // where `board.memberRooms` lets you
await room.addMembers([{ user: '43' }], 'owner');
await room.removeMember(id);
await room.setTitle('Other plans');
await room.leave();
const { members, next } = await room.members(); // room.memberList() pages itself

const { room: dm, created } = await flux.openDirect([{ user: '42' }]); // the same people, the same room
await flux.rooms({ mine: true, direct: true }); // the last active first
const stop = flux.onMembership(({ room, role, direct }) => …); // added or, with role null, removed

await flux.blocks.block(participantId); // unblock, has, load
```

`room.info()` has `access`, `history`, `title`, `role`, and `direct` with the people of a conversation.

```tsx
const { rooms, open } = useDirects(); // rooms[0].direct.people, .unread
const { members, add, remove, leave } = useMembers(name);
const { blocks, isBlocked, block, unblock } = useBlocks();
```

- People are named by the site's id, `{ user }`, which takes anybody, or by a participant's id. Nobody is asked before
  they are added.
- **A room that is not for the visitor fails with `not_member`**, which is not tried again. When they are taken out, the
  timeline, the lists and `info` are emptied and have that error; when they are added all of it comes back by itself.
- **In a room that both are in, the server hides nothing of whom one blocks.** The SDK does: `blocked` of such a message is true, and
  it has no text. Draw a line in its place. Search, mention lists, counts and reactions are as they were.
- Between two people of whom one blocks the other `restriction.code` is `blocked`, for both, and `canWrite` false.
- `useDirects` asks every 30 seconds, and at once when somebody begins a conversation with the visitor. What is new
  in one that is there already shows with the next read.

## Files

Where the board takes files, a message may carry some:

```tsx
const { limits, uploads, add, remove, retry, take } = useUpload(name);
<input type="file" multiple accept={limits?.types.join(',')} onChange={(e) => add(e.target.files!)} />
{uploads.map((u) => <progress key={u.key} value={u.progress} />)}
<button onClick={() => send({ body, files: take() })}>Send</button>
```

Without React, `room.upload(file, { onProgress, signal })` gives a handle with `done`,
`cancel()` and `retry()`, and `room.send({ files })` takes handles as well as a `File`.
`limits`, the session's `board.files`, is null when the visitor may not attach: show no
button then. What the board does not take fails before anything is sent, with a `reason`:
`file_type`, `file_size`, `file_count` or `file_empty`.

`url` of a file goes into a `src` as it is. On a board without public reads it expires within
the hour; `useFileUrl(name, file)` gives a `url` and the `onError` that gets another, and
`room.fileUrl(id)` is the same without React.

- The message shows at once, with object URLs for its files, and goes out when all of them
  are uploaded. **What is sent meanwhile comes before it.**
- An upload that breaks off begins again from the start. Progress needs `XMLHttpRequest`;
  without it, as in Node, it goes from 0 to 1.
- What was uploaded and not sent within a day is removed by the server.
- Files go up as they are: a photo has its place and time in it, unless the site takes
  them out first.
- Show as pictures only PNG, JPEG, GIF, WebP and AVIF. The type is what the sender said.

What a board can set up is in [files.md](../docs/files.md).

## More than text

What a board takes is in `useRoom(name).render`, or `room.info()`: the `format`, `polls`, `reactions`.
It was `content` before v0.1.0, there and in `session.board`; a message's own `content` is still that. An SDK with the new name
works with a server that has the old one.

```ts
import { toHTML } from '@lesomnus/flux-content';

const { render } = await room.info();
await flux.emoji.load();
el.innerHTML = toHTML(m.body, { format: render.format, images: render.images, emoji: flux.emoji.url });

const asked = await room.send({ body: 'Lunch?', poll: { options: ['yes', 'no'], results: 'voted', closesIn: 3600 } });
await room.vote(asked, 0); // or [0, 1], where it is `multiple`; again to change it
await room.unvote(asked);
await room.closePoll(asked);
const { votes, next } = await room.votes(asked); // of a `named` one

await room.send({ body: 'moved to room 3', silent: true, expiresIn: 600 }); // nobody is notified; gone in 10 minutes
await room.react(asked, ':party:');
```

A message has `poll`, `myVote`, `previews`, `silent` and `expiresAt`. A timeline and a list that is live count
votes as they come. `preview.image` is at a stranger's address: show it with `referrerpolicy="no-referrer"`.
Mark who has `sender.kind` `system`, since the name of such a sender is whatever the site's backend said.

```tsx
const { poll, myVote, canVote, vote, unvote, close, error } = usePoll(room, message);
const { emoji, url } = useEmoji(); // read once for the page
```

### Who reacted

A message has how many, `reactions`, and which are the visitor's, `myReactions`. Whose they are is asked for:

```ts
const { reactors, next } = await room.reactors(message, '👍'); // or without a key, of all; the newest first
reactors.map((r) => `${r.participant.name} ${r.key} ${r.at}`);
await room.reactors(message, '👍', { cursor: next, limit: 20 });

const { events } = await room.relations(message, { type: 'm.edit' }); // the edits, or events of your own types
```

```tsx
const { reactors, loading, hasMore, loadMore } = useReactors(room, message, { key: '👍', enabled: open });
```

- Each message is a request, so ask when somebody looks: put the hook in what opens, or pass `enabled`.
- `room.reactorList()` is the store behind the hook. While the room is live it changes with what comes in. It is
  there at once when one comes back to it: [above](#lists-that-are-shown-again).
- **Whom the visitor blocks is left out** of `reactors`, and counted in `reactions`. `relations` has them, as
  `room.log()` does; and a page may so have fewer than `limit`.
- Reactions that were taken back are not there, and a deleted message has none: `not_found`. Votes are never
  among them: `room.votes()`.
- The tags name the latest 10 when one points at a reaction or comes to it with the keyboard.

## Search

Where the board has the feature `search` (`useSession().board?.features.search`):

```tsx
const { results, status, hasMore, loadMore } = useSearch(text, { room }); // as it is typed
results.map(({ room, event, matches }) =>
	highlight(event.body, matches).map((s) => (s.match ? <mark>{s.text}</mark> : s.text)));
```

Without `room` it is all of the board. `room.search(q)` and `flux.search(q, { room })` read
one page, `{ results, complete, next }`, and `flux.searchList()` is the store behind the hook.

- **It finds pieces of words**, so `의자` finds `회의실의자를` and `art` finds `party`. All words
  have to be there, in any order; those in `"double quotes"` follow each other.
- **The newest come first; nothing is ranked.** Typing errors, other forms of a word and
  synonyms are not found, nor names of people, `content`, and what is redacted, held or
  hidden. Names of files are; `matches` is empty then.
- A page may have few results, or none, and still not be the last. The list reads up to 5
  empty ones for one call, and then has `hasMore` without results: offer a button.
- **`status` is `idle` when there is nothing to look for**: no text, or one with no word in it yet, such as a lone `"`.
  `error` is null then. It is `error` only when the search failed or was refused, as a text of more than 100 characters is,
  and `ready` without results when nothing was found. `flux.searchList()` has the same; `flux.search()` rejects with `invalid`.
- `complete` is false while messages from before the board turned search on are being added.
- A search that takes too long is `unavailable`, and is not tried again: ask for a longer
  word, or in one room. Each visitor may ask some 60 times a minute.
- Results are as they were found. An edit or a redaction after that shows with the next search.

More is in [search.md](../docs/search.md).

### Around a message

A result may be 20,000 messages back. `room.around()` reads the message and what is around it, and nothing in between:

```ts
const around = flux.room(result.room).around(result.event, { limit: 50 }); // or a Message, such as a pin
around.subscribe(() => draw(around.getSnapshot())); // messages, status, error, atStart, atEnd, loadingOlder, loadingNewer
await around.load();
await around.loadOlder(); // or loadNewer(); refresh() begins again around the message
```

```tsx
const { messages, status, loading, atStart, atEnd, loadOlder, loadNewer } = useAround(room, result?.event ?? null); // null: nothing yet
```

- **It takes an `id` with its `seq`**, as every message and result has. A link with the id alone does not find it.
- Opening it is two requests, of `limit` events each: 50, or up to 100. In a room that nothing shows yet the visitor's waiting messages
  are asked for as well, as by a list. It holds 300 messages at most; as you go on, those at
  the other end go, and `atStart` or `atEnd` turns false again.
- **`status` is `gone`**, without messages, when the message is not there any more for this visitor: it was deleted, hidden,
  removed by retention, sent before they joined, or the room was deleted since. An edited one has its text of now.
- The timeline, the socket and the read position stay as they are. While the room is live, reactions, edits and deletions
  show in place. New messages do not come in; `atEnd` turns false, and `loadNewer()` reads them.
- Counts are the server's. `myReactions` has only those of the visitor's own that were read or made on this page:
  `toggleReaction` with another gives null, adds nothing and marks it.
- Replies in threads are among the messages, as in the timeline, and what is being sent is not.
- `<flux-chat>` does this by itself for a result or a pin that is not in its timeline, with a button back to the latest. Escape
  does the same, and so does writing a message. The names of its texts are `around`, `toLatest`, `newer` and `notThere`;
  `tooFar` is no more.

## Notifications

On a board with the feature `notifications` a visitor who is away is told of mentions, of replies and of
the rooms they follow. [docs/notifications.md](../docs/notifications.md) has what a site has to do, and
`examples/push` a page without a framework.

```tsx
function FollowButton({ room }: { room: string }) {
	const { following, available, setFollowing } = useFollow(room);
	if (!available) return null;
	return <button onClick={() => setFollowing(!following)}>{following ? 'Unfollow' : 'Follow'}</button>;
}

function Settings() {
	const { prefs, setLevel } = useNotificationPrefs(); // off, mentions, all; null for the board's own
	return prefs && <Choice value={prefs.level} onChange={setLevel} />;
}
```

Without React: `room.following()`, `room.follow()`, `room.unfollow()`, `flux.follows()`,
`flux.notificationPrefs()` and `flux.setNotificationLevel()`. Two components that ask about the same room do not
hear of each other, and with `autoFollow` the first message in a room follows it at the server: call `refresh()`.

The tags have a bell in their header for it, which turns push messages on too with
`configure({ push: (flux) => createPush(flux, { … }) })`: [docs/notifications.md](../docs/notifications.md#the-bell-of-flux-comments-and-flux-chat).

## Moderation

What staff can set up is in [moderation.md](../docs/moderation.md). A page has to do with
it in four places; the examples show all of them.

- **A message may wait for staff.** `send` resolves as ever, and the message stays in the
  timeline and in lists with `status: 'held'`, for its writer alone. When staff let it
  through it takes its place as `sent`. If they do not, it is `rejected` and has no text.
  `redact(message)` withdraws one that waits. An edit may wait, too: the event that
  `edit` resolves to is `held` then, and the old text shows.
- **A message may be refused for what it says**: the error is `invalid` with a `reason`,
  `blocked_word`, `too_many_links` or `repeated`. Words may also be masked, so what is shown
  is what the server answered, not what was typed.
- **A message may be hidden by reports**: `hidden` is true, and the text is empty but for its
  sender. It comes back when staff dismiss the reports.
- **Visitors report** with `room.report(message, reason)`, or:

```tsx
const { report, reported, error } = useReport(post);
<button disabled={reported.has(m.id)} onClick={() => report(m)}>report</button>
```

Its limits:

- Nobody tells of a rejection. It shows when the room is opened again, after a reconnect,
  or after `room.held()`. That is one request each time a room opens, for a visitor who
  has a session.
- Rejected messages are there for up to 30 days, and `room.discard(id)` puts one away until
  the page is reloaded.
- A message that is shown again after reports takes up to a second longer, since everybody
  there has to read it anew. If that read fails it stays hidden until the next one.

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

A mute or a ban is in `restriction`, `{ code, until }` with the code `muted` or `banned`. It comes with the
first read, with the socket when staff change it, and goes when its time is over.

```tsx
const { canWrite, closed, restriction } = useRoom(post);
if (restriction?.code === 'restricted') return <p>Writing is paused for now.</p>;
if (restriction) return <p>You are {restriction.code}{restriction.until && ` until ${new Date(restriction.until).toLocaleString()}`}.</p>;
```

The code `restricted` is of everybody: the site is read-only for now, which staff did not do
to anybody. `reason` is `billing` once a write was refused for it, which is for the site to know
and not for its visitors. Such a write is not sent again by itself. Nobody tells when it is
over, so a room that is shown is asked about again every 5 minutes or so.

Whoever is banned from the board goes on reading, live too, in a session that is
nobody's: `useSession()` has the `restriction` and no participant. One who is banned
from a single room has an error in its timeline until the ban is over or taken back, and
the other rooms go on.

The data of somebody who left may be erased. What they wrote is redacted then, and its
`sender` is nobody: `isErased(message.sender)` tells, and the word to show is yours.

## What keeps strangers off

A board can ask something of visitors before they write, or have them wait
([docs/moderation.md](../docs/moderation.md#against-abuse) is for whoever decides about it).

**A challenge** is for anonymous visitors, once a session. **Proof of work** needs nothing of you: the first
write does it, in a worker, and is sent when it is done. `flux.prove()` does it ahead, say when somebody begins to
type, and with `signal` can be given up. `flux.proof` is a store with `status` (`none`, `needed`, `working`, `failed`), `kind`,
`progress` (0 to 1: 0.6 at the average, and ever slower when luck is bad) and `error`; `useSend` has it as `proof`.

**A captcha** needs its widget in your page. `captcha` shows it and resolves to its token:

```ts
// Turnstile, with <script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" defer></script>
const captcha = ({ siteKey, signal }: CaptchaParams) =>
	new Promise<string>((resolve, reject) => {
		const box = document.querySelector<HTMLElement>('#captcha')!;
		const id = turnstile.render(box, {
			sitekey: siteKey,
			callback: resolve,
			'error-callback': () => reject(new Error('turnstile failed')),
		});
		signal.addEventListener('abort', () => (turnstile.remove(id), reject(signal.reason)));
	});
createFlux({ url, board, captcha });
```

```js
// hCaptcha in the tags, with <script src="https://js.hcaptcha.com/1/api.js?render=explicit" defer></script>
FluxElements.configure({
	captcha: ({ siteKey, container }) =>
		new Promise((resolve, reject) => {
			hcaptcha.render(container, { sitekey: siteKey, callback: resolve, 'error-callback': (code) => reject(new Error(code)) });
		}),
});
```

These two follow the documentation of the services and **were not run against them**: the tests have a
widget of their own. A page with a Content-Security-Policy has to let the service in, too: for Turnstile
`https://challenges.cloudflare.com` in `script-src` and `frame-src`, for hCaptcha `https://hcaptcha.com
https://*.hcaptcha.com` in those and in `style-src` and `connect-src`.

**Slow mode** and a number of messages a day: `room.wait` is a store with the seconds until one may write again,
0 when one may, and `useSend` has it as `wait`. `room.state` has `slowMode`, the seconds between two messages, and
`wait`, `{ reason, until }` with the reason `slow_mode` or `daily`. A write that is sent
nevertheless fails at once with `rate_limited`, that `reason` and `retryAfter`: it is not tried again by itself.

```tsx
const { send, wait, proof } = useSend(post);
<button disabled={wait > 0}>{wait > 0 ? `${wait} s` : 'Send'}</button>
{proof.status === 'working' && <progress value={proof.progress} />}
```

| `reason` of a refusal | |
| --- | --- |
| `challenge` | nothing was proven, or it failed. The next write tries anew |
| `newcomer_link` | who is new here cannot send links yet |
| `rejected` | the site's own check said no; `message` is what it says to the visitor |
| `slow_mode`, `daily` | see above |

A message may be held as well. Its sender sees that it waits, and is not told why.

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
in seconds, 600 by default. `rooms` makes the user a member of up to 50 rooms, for a site that keeps
who is in them itself. A session that a token opened outlives it, by an hour at
most by default: that is how long a role taken out of the token still works.

To ban, to review what waits, and to write as the site, the backend has the client below.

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
with fields named the JavaScript way. `admin.board(id)` has rooms and the settings of a board, `admin.tenant(id)`
the list of people, their personal data and the log. Bans, roles, what waits, reports, search, webhooks and one participant are on both, by the
same names: of the board alone, or of all boards. `admin.tenants()`, `usage()` and `stats()` are the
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

### An app that shares a tenant

Several apps of one organization may have their boards in one tenant, with the same users. Give each a key and
a staff token with [`boards`](../docs/msg.md#managing-boards-in-git), so that it signs users in to its own
boards, and moderates those alone:

```yaml
tenants:
  - id: acme
    keys:
      - { kid: posts-2026, alg: HS256, secret_file: posts-signing, boards: [posts-*] }
    staff:
      - { name: posts-backend, role: admin, token_file: posts-backend, boards: [posts-*] }
```

The backend of the app then needs `@lesomnus/flux-server` to sign, and `@lesomnus/flux-admin` for the rest:

```ts
import { createFluxAdmin } from '@lesomnus/flux-admin';
import { signUserToken } from '@lesomnus/flux-server';

const userToken = signUserToken({ key: process.env.FLUX_KEY!, kid: 'posts-2026', alg: 'HS256', sub: user.id, name: user.name });

const board = createFluxAdmin({ url, token: process.env.FLUX_STAFF_TOKEN! }).board('posts-comments');
await board.ban({ user: user.id, reason: 'spam', expiresAt: new Date(Date.now() + 86_400_000) });
for await (const item of board.held()) {
	const [result] = isFine(item.event.body) ? await board.approve(item) : await board.reject(item);
	if (result!.error) console.warn(result!.error.code);
}
await board.room('post-42').post({ body: 'Comments close tonight' });
await board.room('post-42').setMembers({ add: [{ user: user.id }] });
await board.room('post-42').delete();
```

- **It can** do all of `admin.board(id)` for its boards, by its role: with `moderator` it bans and reviews, but posting as the site,
  members, deleting a room, roles, webhooks and settings take `admin`. No call takes a `board`, as the path has it.
- **It cannot** do anything of `admin.tenant(id)`, not even with a `board`: that is `forbidden`. So the list of participants,
  `purgeParticipant`, `exportParticipant`, `eraseParticipant`, `export`, the log, and bans, webhooks and emoji for all boards are
  for somebody with a token of the whole tenant. To remove what one person wrote, redact message by message with `board.participantEvents(who)`.
- Another board is `not_found`, whether there is one or not. `(await admin.me()).boards` says which it is for, and is null for a token of the whole tenant.
- A ban of the whole tenant holds on its boards, and is not in `board.bans()` nor to be lifted there. `board.webhooks()` leaves out those for all boards, too.
- `board.participant(who)` is what this board knows: `firstSeen` and `lastSeen` are null, and it is `not_found` for who is only on others.

### Moderating

On one board, `admin.board('blog')` has the same calls, without `board`.

```ts
const acme = admin.tenant('acme');
for await (const item of acme.held({ board: 'blog' })) {
	const [result] = isFine(item.event.body) ? await acme.approve(item) : await acme.reject(item, { reason: 'spam' });
	if (result!.error) console.warn(result!.error.code); // a colleague was faster, say
}
for await (const { room, event, reports } of acme.reports()) await admin.board('blog').room(room).dismiss(event);

await admin.board('blog').addFilters(['바보', 'free*money'], 'mask'); // or 'hold', 'reject'
await admin.board('blog').room('post-42').set({ moderation: 'hold_all' });
```

Against abuse ([what each does](../docs/moderation.md#against-abuse)):

```ts
await admin.board('blog').setGuard({ slowMode: 5, challenge: { kind: 'pow' }, dailyMessages: null }); // null: the default again
await admin.board('blog').room('post-42').set({ slowMode: 30 });
await acme.shadowBan({ participant, board: 'blog', reason: 'troll' });
for await (const { event, cause } of acme.held({ cause: 'flood' })) console.log(cause, event.body);
const { events } = await acme.purgeParticipant(participant, { since: anHourAgo, ban: { kind: 'ban' }, onProgress: console.log });
```

`purgeParticipant` asks again until all is removed. When it breaks off, call it again.

Rooms for members and conversations:

```ts
const room = admin.board('team').room('plans');
await room.set({ access: 'members', history: 'since_join', title: 'Plans' });
await room.setMembers({ add: [{ user: '42' }], role: 'owner' });
for await (const { id, name, role } of room.members()) console.log(id, name, role);
const { room: name } = await admin.board('team').openDirect([{ user: '42' }, { user: '43' }]);
const { items, onlyReported } = await admin.board('team').room(name).messages().page();
```

`onlyReported` says that these are only the messages around what was reported, all in one page. Reading is in the log, as `read_direct`.

Up to 100 items go into one `approve` or `reject`, and each has a result of its own.

`acme.search({ q: '의자', board, room, participant })` finds messages on the boards that have
search, and `room.pin(event)` and `room.unpin(event)` are there for staff who are nobody's
participant; `(await room.get()).pins` has what is pinned. `body` of an event is null when it
was redacted.

### Messages of the site, and emoji

```ts
const { event } = await room.post({ body: 'Ann joined', silent: true, as: { id: 'greeter', name: 'Greeter' } }); // role admin
await room.closePoll(event);
await room.removePreviews(event);

await admin.board('blog').setEmoji('party', await readFile('party.png')); // tenant('acme') for all of its boards
await admin.board('blog').deleteEmoji('party');
```

`post` with an `id` writes once, however often it is called. A network failure does not repeat it by itself.

### Moving in

`flux import` brings comments from Disqus, WordPress, GitHub and others, and boards from another
flux: [docs/import.md](../docs/import.md). For a system of your own, `room.import(lines)` writes
events with the times and the authors they had, in order, at most 1000 a call:

```ts
await admin.board('blog').room('post-42').import([
	{ kind: 'event', event: { id: uuid, type: 'm.message', ts: '2019-05-01T10:00:00Z', sender: { kind: 'user', user: '42', name: 'Ada' }, body: 'First!' } },
]);
```

### Personal data

```ts
for await (const line of acme.exportParticipant({ user: '42' })) file.write(`${JSON.stringify(line)}\n`);
await acme.eraseParticipant({ user: '42' }, { onProgress: ({ events }) => console.log(events) }); // resolves when all is erased
```

Both take a participant's id or, as here, the site's own id of the user, and the role
`admin`. An export that breaks off throws at the end: what was read is not whole then, so
ask for it again. `acme.export()` is the whole tenant, and `acme.exportBytes()` either of them
as the bytes that came, to be saved without being parsed; it is whole only when its last line
has the `kind` `end`. The operator's `admin.tenant('acme').purge('acme')` removes
**everything** of a tenant for good. It takes `onProgress` and a `signal` too; stopped, it
can be called again to go on.

### A webhook receiver

Register it once, and keep the secret, which is never told again:

```ts
const { secret } = await acme.addWebhook({ url: 'https://example.com/flux', kinds: ['message.held', 'report.opened'] });
```

```ts
import { verifyWebhook, type WebhookPayload } from '@lesomnus/flux-server';

// The bytes as they came: a body that was parsed and written again has another signature.
app.post('/flux', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
	if (!verifyWebhook({ secret, headers: req.headers, body: req.body })) return res.sendStatus(401);
	const hook = JSON.parse(req.body) as WebhookPayload;
	res.sendStatus(204); // within 5 seconds, so work after it
	if (seen.has(hook.id)) return; // it may come twice, and out of order
	seen.add(hook.id);
	alertStaff(hook.kind, hook.room);
});
```

A request more than 5 minutes old is refused, or `tolerance` seconds; so the clock has to
be right. `acme.testWebhook(id)` sends one now, and `acme.deliveries(id)` says how the last
ones went.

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
  once and some 75 when nothing answers; it is `pending` until then. When the server says how long to wait
  (`rate_limited`), that is waited for, up to 30 seconds a time; a write that would
  have to wait longer fails at once, and its error has `retryAfter`. A `failed` message whose error is
  `network` or `unavailable` got no answer: the server may have it. With any other
  code the server refused it.
- A read position sent over the socket is not acknowledged and may be lost with it;
  the next `markRead` of a later seq makes up for it.
- A subscribed timeline ends up with the log: in order, nothing twice, nothing
  missing. An event that comes out of its order is waited for, 150 to 225 ms
  (`timeline.gapDelay`), before the log is read for it; what the server says was missed, on
  subscribing again or unasked, is read at once. Events that were lost arrive later, not never: with the room's next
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
- `canWrite` and `canReact` are what was true when the room was last read. While the
  socket is open the page is told of roles, mutes and bans, and reads again within half a
  second; without one it hears of them with its next write or on `refresh()`. After
  staff change a room it goes by the policy alone for up to a second.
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
  somebody else's: it cannot be taken back, and the visitor can react again. A message
  that was not sent does not outlive a reload there.
- The socket is opened again by itself when it closes, after 0.5 seconds at first and up
  to 30 when that goes on (`socket.minDelay`, `socket.maxDelay`), up to half of it less at random. A server that is
  slow is waited for: the connection stays `open`, and a room is `loading` until its turn comes. Only
  when nothing at all came for 50 to 75 seconds (two to three times `socket.pingInterval`) is the connection taken for dead. One
  that died without a word is noticed no sooner, also by a room that is opened on it.
- Typing and presence are hints. Somebody who goes silent stops typing after 10
  seconds; presence is an estimate.
- On a board whose anonymity is `session` somebody who is banned could come back as a new
  participant. The SDK does not, and gives an error in place of a session.
- A client holds 50 live rooms. The one after that gets an error in its timeline (`too_large`),
  and is not tried again by itself, on reconnecting neither: close another and subscribe it again.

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
and `test/slow.test.ts` use the fake in either case, since they need a server that misbehaves when told.

The elements are tried in a real browser with `npm run browser -w @lesomnus/flux-elements`,
which also takes the pictures above, looks for obstacles with axe, and goes through both by keyboard.
It needs Playwright, which is not among the
dependencies: `PLAYWRIGHT` is the path of its `index.mjs`, or `npm install --no-save playwright`. `BROWSER` is
`firefox` or `webkit` for another browser. `npm run ssr -w @lesomnus/flux-elements` opens pages that were
drawn on a server, with JavaScript and without. `node packages/elements/scripts/long.ts` measures a chat with thousands of messages,
and `node packages/elements/scripts/proof.ts` how long proof of work takes.

`npm run browser -w @lesomnus/flux-push` tries push messages the same way. With `BROWSER=firefox` and
`FLUX_TEST_URL` at a server that has the board `notified`, one goes through Mozilla's push service, for which it
needs the internet.

Firefox and WebKit need libraries that a machine may lack. The image of Playwright has them, and the browsers.
From `sdk/`, after `npm ci` and `npm run build`:

```sh
docker run --rm --init --ipc=host --user "$(id -u):$(id -g)" -e HOME=/tmp -e BROWSER=firefox \
  -v "$PWD:/work" -w /work mcr.microsoft.com/playwright:v1.66.1-noble \
  sh -c 'npm install --prefix /tmp/pw playwright@1.66.1 &&
    PLAYWRIGHT=/tmp/pw/node_modules/playwright/index.mjs npm run browser -w @lesomnus/flux-elements'
```

The version of the image and that of the package have to be the same. Take 1.66.1 or later for Firefox: in the
Firefox 159 of Playwright 1.65 the page crashes at the form for a new poll (#13). It is the
browser that does, with a segmentation fault, when Playwright looks for a field by its label after axe
has run; Firefox 162 does not. That was seen on arm64 alone.

To see the examples, `npm run build`, start `npm run fake`, and then
`npm run dev -w flux-example-comments`, or `-chat`, `-embed`, `-vue`, `-svelte`, `-push`.
Their `.env.example` says what can be set.
