# Mobile apps

For who builds an app with comments or chat of flux in it. In React Native, with Expo or without,
use `@lesomnus/flux-react-native`: the client and all hooks of the
[SDK](../sdk/README.md), and what a phone needs beside them.

**Nothing here was run on a phone, a simulator or an emulator yet.** [What was tried](#what-was-tried)
says how far the tests go. Try your app on real devices before you ship it.

## Swift, Kotlin, Flutter

There is no SDK for these. [The protocol](protocol.md) is the contract for them: JSON over HTTP and one
WebSocket, versioned as `/v1`. For comments, sections 2, 4 and 5 will do. A live chat also needs section 6,
and has to fill gaps by `seq` as section 7 says.

## Setup

It needs React Native 0.79 or later (Expo 53), whose Metro reads the `exports` of packages, and React 19. It
was tried with 0.88 and Expo 58. The packages are [not on npm yet](../sdk/README.md#install).

With Expo:

```sh
npx expo install @react-native-async-storage/async-storage @react-native-community/netinfo expo-crypto expo-secure-store
```

```tsx
import { createNativeFlux, FluxProvider } from '@lesomnus/flux-react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { getRandomValues } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';

// Once, outside of rendering.
export const flux = createNativeFlux({
  url: 'https://flux.example.com',
  board: 'chat',
  storage: AsyncStorage,
  secureStorage: SecureStore,  // optional
  random: getRandomValues,
  netInfo: NetInfo,            // optional
  userToken: () => fetchTokenFromYourServer(), // for people who are signed in
});
```

Without Expo, install `react-native-get-random-values` and have it as the first import of the app:

```ts
import 'react-native-get-random-values'; // index.js, line 1
```

Then leave out `random`. For `secureStorage` give any object with `getItem`, `setItem` and `removeItem` that
return promises, such as a few lines over `react-native-keychain`.

Import all from `@lesomnus/flux-react-native`; it has everything of `@lesomnus/flux` and `@lesomnus/flux-react`.
Install those two and `@lesomnus/flux-content` next to it.

### What the environment must have

| | |
| --- | --- |
| random bytes | **not in React Native.** `random`, or the polyfill above. `createNativeFlux` throws without either: a seed that can be guessed is an identity that can be taken |
| `URL` | not needed. React Native's own is incomplete, and the SDK does not use it |
| `URLSearchParams`, `fetch`, `XMLHttpRequest`, `WebSocket`, `Blob`, `AbortController` | React Native's own are enough |
| `TextEncoder` | built into Hermes. With another engine, bring a polyfill |
| `crypto.randomUUID`, `structuredClone`, `TextDecoder`, streaming of answers | not used |

An `http://` address, as in development, is refused by release builds of both systems.

### A board that takes only some origins

An app is no web page. Its requests have no `Origin`, and a board with `origins` lets them by. A
WebSocket is another matter: React Native on Android sends the address of the message server as its
`Origin`, which such a board refuses. Give `origin: 'https://example.com'`, one that the board takes. What iOS sends was
not looked at; the option goes for both.

`origins` is no protection against apps: any program can say what it likes there.

## Who the visitor is

- **Signed in to your app:** `userToken`, as on the web. Call `flux.renew()` when somebody signs in or out.
- **Anonymous:** a random seed, kept in `secureStorage` if given and in `storage` otherwise. Whoever has it is
  that visitor. `forgetVisitor(flux)` removes it, and all messages on this board that were not sent yet, and begins
  as somebody new.

| when | then |
| --- | --- |
| the storage cannot be read, twice in a row | the visitor is somebody new until the app starts again. The seed there is not touched |
| the storage cannot be written | all works, and the visitor is somebody new at the next start |
| the app is removed and installed again | AsyncStorage is gone. What is in the keychain of an iPhone usually stays, and so does the visitor |
| you add `secureStorage` in an update | the seed is not moved: everybody anonymous begins anew. Decide before the first release |

`onStorageError` hears of the first two. The session of an anonymous visitor, good for an hour, is kept in
`storage` as well, so most starts of the app need no request for it; `keepSession: false` turns that off. That of
somebody signed in is not kept, since somebody else may be at the next start.

**A board with a challenge.** Proof of work has no worker here: it runs in pieces of 12 ms, so that lists go on
scrolling, and Hermes has no JIT, so it is slow: some 15 s on average for the default of 18 bits, by a
stand-in (Node without its JIT) and not on a phone. Call `flux.prove()` when the screen opens, show `proof` of `useSend`, and
have fewer bits on the board: each less halves it, so 14 are about a second. Signed in users are asked for nothing. For a captcha
give `createFlux` a `captcha` that shows the widget in a web view and resolves to its token, which nobody tried.

## In the background

The client closes its socket 3 seconds after the app left the screen (`backgroundGrace`), and lists stop to
poll. When the app is back it renews the session if that is due, opens the socket and reads what was
missed; the timeline has `reconnecting` as its status meanwhile. After more than 2000 missed events it begins with the
newest page.

With `netInfo` nothing is tried while the device has no network, and at once when it has one again, or another
one. Without it, the client tries again after a pause that grows to 30 seconds while the app is in front.

- A message that is being sent when the app leaves may go out, or show as `failed` when it is back; retrying cannot
  send it twice. When the system ends the app before, it is in `storage` as plain text, and goes out when the room is
  opened at a later start: see [unsent messages](../sdk/README.md#unsent-messages). `outbox: false` turns that off.
- An upload stops when the system stops the app, some seconds after it left the screen, and starts over from
  zero, or fails after three tries. There are no background uploads.
- Comments read without `live` are not read again by themselves. Offer a pull to refresh.

`useFluxAppState()` gives `{ visible, online, connection }`, for a line such as "You are offline".

## Screens

```tsx
function Chat({ room }) {
  const { listProps, waiting, atNewest, scrollToNewest } = useChatList(room);
  return (
    <>
      <FlatList {...listProps} renderItem={({ item }) => <Row message={item} />} />
      {!atNewest && <Button title={`${waiting} new`} onPress={scrollToNewest} />}
    </>
  );
}
```

`useChatList` is `useTimeline` for an inverted `FlatList`. A row keeps its key from the moment it is sent; older pages
are read at the far end and move nothing; a new message scrolls only for whoever is at the newest. A
message that did not change is the same object, so `memo` keeps its row still. It moves the read position while the newest message is in
view and the app in front; `markRead: false` leaves that to you.

`useAround(room, result.event)` has the messages around one that a search found, however far back it is, for a screen of its
own: the oldest first, so in a list that is not inverted, with `loadOlder` at its start and `loadNewer` at its end. See
[around a message](../sdk/README.md#around-a-message).

`useTyping(room)` has who is typing, and `setTyping` for `onChangeText`. For a switch in the settings of your app set
`flux.typing.send`, and `flux.typing.receive`, or give `createNativeFlux` `typing: { send, receive }` at the start: the SDK does not
remember it. See [who is typing](../sdk/README.md#who-is-typing).

`usePresent(room)` has who is in the room, on boards that list them; `flux.presence.show` and `flux.presence.receive`, or `presence: { show, receive }` at
the start, are the switches. An app in the background has no socket, so its user is not here. See [who is here](../sdk/README.md#who-is-here).

### Bodies

```tsx
const { render } = useRoom(room);
<Markup body={message.body} format={render?.format} name={(id) => names.get(id)} style={{ fontSize: 16 }} />
```

`Markup` draws [the markup](content.md#the-markup) of a body with `Text` within `Text`, and a `View` around each quote and list. There
is no HTML and no web view in it.

- **Only `http:` and `https:` links open**, by `Linking.openURL`; `mailto:` shows as text. A link may say another address than
  the one it goes to: give `onLink` to show it and ask first, or to open it in your own way.
- `name` gives the name of a participant for `<@…>`; without one the id shows.
- A spoiler is `▒▒▒` until it is pressed. Images are links, and emoji of the board are `:name:`.
- `styles` has a style for each of `bold`, `italic`, `strike`, `spoiler`, `code`, `link`, `mention` and `quote`.
- Until the board is known `render` is null. Without `format` it finds links and mentions alone, as on a `plain` board.

`useCommentList` is `useMessages` with the props of a `FlatList`, paging and pull to refresh included. All other
hooks work as on the web.

`useUnreadBadge()` is a number for the app's icon:

```ts
const count = useUnreadBadge({ of: 'mentions' }); // or 'rooms', or 'events'
useEffect(() => { if (count !== null) Notifications.setBadgeCountAsync(count); }, [count]);
```

It looks at the latest 200, and only while the app is in front. `events` counts reactions and edits, too.

## Files

```ts
const { assets } = await ImagePicker.launchImageLibraryAsync();
const file = await deviceFile(assets[0]);         // { uri, name, type, size, width, height }
const upload = room.upload(file, { onProgress }); // upload.cancel(), upload.retry()
await room.send({ body: 'look', files: [upload] });
```

`useUpload(room).add([file])` works, too. The system sends the file from the disk; JavaScript never has its bytes.

- **The size must be exact.** `deviceFile` takes what the picker says. When that is missing, or with
  `{ measure: true }` for a picker that is wrong, it reads the file once, all of it into memory.
- Give `width` and `height`: nothing else knows them here, and without them a list jumps when a picture loads.
- iPhones take HEIC pictures, which browsers do not show. Ask the picker for a compatible format, as the
  example does.
- A photo may say where it was taken, and flux does not take that out. Convert it first, such as with
  `expo-image-manipulator`, if that matters.
- The `url` of a file ends within the hour on a board without public reads: `useFileUrl` gets another.

## Push messages

flux sends none to phones. Apple and Google take them only from who publishes the app, so they come from your
server:

1. The app asks for a token of its device (`expo-notifications`, or Firebase) and gives it to your server, which
   keeps it with the user who is signed in.
2. flux tells your server with [a webhook](protocol.md#webhooks).
3. Your server sends the message to Expo's push service, FCM or APNs.

Use the webhook `notify` ([notifications.md](notifications.md#by-your-own-server)). It comes once for each person to tell,
with **your own id** of them, for mentions, replies and the rooms they follow, and what they read or have open is
left out already. It needs the board's feature `notifications`, and tells only of people whom your site signed
in, never of anonymous visitors. An app in the background counts as closed 3 seconds later, when its
socket goes. For the switches in the app there are `useFollow` and `useNotificationPrefs`.

Without that feature there are `mention.created` and `message.created`, which name participants of flux and leave it to
you to find out who they are, whom to tell and how often.

[`server/push.ts`](../sdk/examples/react-native/server/push.ts) is such a server, for Expo.

Send the badge's number with the push message; the hook above does not run in the background. When a
message is tapped, open the room, and the client reads what is new. A device that signs out has to be
removed on your server.

## The example

[`sdk/examples/react-native`](../sdk/examples/react-native) is an Expo app with a chat (formatted text, attachments, mentions,
reports, messages that wait for staff) and comments with replies.

```sh
cd sdk && npm ci && npm run build && npm run fake   # a server that forgets everything; leave it running
cd sdk/packages/react-native && npm ci && npm run build
cd sdk/examples/react-native && npm ci
EXPO_PUBLIC_FLUX_URL=http://192.168.0.10:8080 npx expo start
```

The address is that of your machine; the fake listens on 127.0.0.1 only, so an emulator reaches it with
`adb reverse tcp:8080 tcp:8080` and `http://localhost:8080`, and a phone needs a tunnel.

## What was tried

| | |
| --- | --- |
| the package and its hooks, with React Native's Jest preset | background, foreground, offline, another network, storage that fails, lists, badges, `Markup` with React Native's own `URL`, the screens of the example. Against the SDK's fake server and the real one |
| the built packages in a bare JavaScript realm, bundled by Metro for Android | over React Native's own `fetch`, `XMLHttpRequest`, `WebSocket`, `Blob` and `AppState`, with no global of a browser or Node. Uploads with progress, cancel and a connection that broke. The native modules under them were stand-ins, and the engine was V8 |
| the example | type-checked, and bundled for Android and iOS |
| **not tried** | Hermes itself, any device or simulator, iOS networking, the real AsyncStorage, SecureStore, NetInfo and pickers, how an inverted list feels while pages load, how `Markup` looks and is read out, a link that opens, how long a system lets the app run in the background, a push message on a phone, Expo for the web |
