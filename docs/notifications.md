# Notifications

For the people who are not looking at your page: a push message in their browser, or a webhook to
your server, which can send a mail. This page is for who runs a site.
[The protocol](protocol.md#notifications) has the calls.

It is off until the board has the feature `notifications`.

## Who is told, and of what

Somebody is told of a message of somebody else that mentions them, that answers a message
of theirs, that is in a direct message of theirs, or that is in a room they follow. Nobody is told of

- what they did themselves, reactions, edits and pins;
- a message that waits for staff, was hidden or was removed. One that staff show again after it was hidden is
  not told of anew;
- a room for members that they are not in, or are in only by their user token ([private-rooms.md](private-rooms.md));
- a room that they have open. That is known from the socket of the page, so on a page of comments without
  `live` somebody who is reading may be told all the same;
- what they read before the notification was due.

A room is told of once, a minute after the first message, with the number of messages; then not
again for 10 minutes unless they read the room meanwhile. Nobody gets more than 20 a day of a board.

Each person chooses `off`, `mentions` (mentions, replies and direct messages) or `all` (also the rooms they follow), and
follows or stops following each room. That needs somebody who stays the same: it
does not work for anonymous visitors of a board whose `anonymity` is `session`.

| setting of the board | default | |
| --- | --- | --- |
| `level` | `all` | for who did not choose |
| `auto_follow` | off | whoever writes in a room follows it, until they stop following it |
| `window` | 1 min | how long to wait for more messages; 1 s to 1 h |
| `pause` | 10 min | between two notifications of a room that is not read; 1 s to 24 h |
| `daily` | 20 | for each person, by the day in UTC; 1000 at most |
| `snippet` | off | the name of the sender and the first 200 characters go in the push message, without marks and spoilers unless the board is `plain` |
| `digest_hour` | 0 | when the digests of the day are sent, in UTC |

Think about `snippet`. The message is encrypted from flux to the browser, and the push service
cannot read it, but it then shows on a locked screen. Without it the notification says that there is a reply. On a
board with public reads the browser can fetch the text itself, at the moment it is shown: give `api` below.

## In the browser

Whoever runs flux has to turn push messages on ([msg.md](msg.md#notifications)).

1. Copy `flux-push-sw.js` from `@lesomnus/flux-push` to your own site, into a directory of its own:
   `/flux-push/flux-push-sw.js`. A browser takes a service worker from the site's own origin only. In its own
   directory it leaves another service worker of yours alone.
2. On every page:

   ```ts
   import { createFlux } from '@lesomnus/flux';
   import { createPush } from '@lesomnus/flux-push';

   const flux = createFlux({ url: 'https://flux.example.com', board: 'blog' });
   const push = createPush(flux, {
     serviceWorker: '/flux-push/flux-push-sw.js',
     url: '/posts/{room}#{event}',       // where a message is on your site
     // api: 'https://flux.example.com', // with public reads: show the text
     // icon: '/icon-192.png',
   });
   ```
3. A button. `push.status()` says what to show, and asks the visitor nothing:

   ```ts
   button.onclick = async () => show(await push.subscribe()); // straight from the click
   ```

| status | |
| --- | --- |
| `on` | offer `push.unsubscribe()` |
| `off` | offer `push.subscribe()` |
| `denied` | the visitor said no; only they can change that, in the browser's settings |
| `install` | an iPhone or iPad: ask them to add the site to the Home Screen first |
| `unavailable`, `unsupported` | hide the button |

Do not ask when the page opens. Browsers punish it, and whoever says no is lost for good.

In `url`, `{room}`, `{event}` and `{board}` are escaped, and `{+room}` leaves the slashes of a room's name. It
never leads to another site. A click goes to the page of the room when it is open, and opens one otherwise. The page
that was open moves to the hash; `onOpen` does something else instead.

Signing in or out moves the notifications along: the next time the page has a session, this browser belongs to whoever that is.
Call `flux.renew()` when it happens, as always. **Somebody who signs out and never comes back to a page of yours
is still notified there.**

A site with a strict `Content-Security-Policy` needs `worker-src 'self'`, and with `api` the
message server in the `connect-src` of the answer that carries the service worker.

Two boards of one customer can share the service worker; put `{board}` in the `url`, the same for both. Boards of
two customers on one site need two directories, since each customer has a key of their own.

[`sdk/examples/push`](../sdk/examples/push) is a whole page. For the follow button and the
settings there are `room.follow()`, `flux.setNotificationLevel()`, and in React
`useFollow(room)` and `useNotificationPrefs()`. The tags have a bell of their own:

### The bell of `<flux-comments>` and `<flux-chat>`

Where the board has the feature, a bell in the header follows the room, and stops. To have it turn push
messages on too, hand the tags a `createPush`; they do not depend on the package otherwise:

```ts
import { configure } from '@lesomnus/flux-elements';
import { createPush } from '@lesomnus/flux-push';

configure({ push: (flux) => createPush(flux, { serviceWorker: '/flux-push/flux-push-sw.js', url: '/posts/{room}#{event}' }) });
```

- The browser asks the visitor at the first press, never before. What it answers is said below the title: that it blocks
  them, or that an iPhone wants the site on the Home Screen first.
- Pressing it sets the visitor's `level` to `all` when it was another, for the whole board, since following a room
  tells of nothing otherwise. Pressing it again only stops following this room: replies and mentions still come, and
  a button that shows then turns this browser off.
- Without `push` it only follows. That is enough when your server is told by a webhook; if not, hide it with
  `flux-comments::part(bell) { display: none }`, `flux-chat` likewise.
- It shows once the visitor has a session. Somebody who never was on a page of comments gets one when they begin to write.

### Which browsers

| | |
| --- | --- |
| Firefox 162 | tried: a real subscription at Mozilla's push service, a message sent by flux and read in the service worker. That it appears on a screen was not seen, as the machine had none |
| Chromium 161, headless | the service worker was tried, with a message handed to it by the developer tools. It has no push service, so **Google's was not tried** |
| Chrome, Edge | not tried. By what they say they work like the above |
| Safari on a Mac | not tried. From 16, by what Apple says |
| iPhone, iPad | not tried. By what Apple says: from iOS 16.4, and **only for a site that was added to the Home Screen**, which needs a web app manifest with `"display": "standalone"`. The button has to be pressed in the page opened from there; in a tab `status()` is `install`. Every browser there is Safari underneath |

All of them need https; `localhost` is the exception. Private windows mostly have no push messages.

## By your own server

Register a webhook of the kind `notify` ([how](moderation.md#webhooks)): it is sent when a push message would be, whether or not the person
has a browser registered, with your own id of the user and the message. The rules above are applied already,
so sending a mail for each is all there is to do. `notify.digest` comes once a day for each person, with up to 20
mentions and replies of the day that they did not read. It does not count against the 20 a day.

Only people signed in by your site are in them, and only those whom flux has seen: who was
mentioned by your id but never wrote, followed or chose anything is not. There is no
mail in flux, and no link to unsubscribe: make one that sets the level to `off`.

A plan without webhooks has neither; push messages do not depend on it. A webhook has the text of the message, whatever `snippet` says:
`text` for showing, without markup and with spoilers as `▒▒▒`, and the `body` of `event` as it was sent.

## What can go wrong

- A notification may be lost, come late or come twice. A server that dies takes the last second of
  messages with it. [limits.md](limits.md) has it all; do not build an alarm on this.
- A message removed after it was pushed stays on the screens it is on.
- Whoever has the address of a browser's subscription can remove it, and nothing else. Do not log them.
