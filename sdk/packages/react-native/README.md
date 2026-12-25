# flux for React Native

[`@lesomnus/flux`](../../README.md) and its hooks in an app: a storage that remembers the
visitor, a socket that rests in the background, uploads from the device, and lists for
`FlatList`. [docs/mobile.md](../../../docs/mobile.md) is the guide, and
[`examples/react-native`](../../examples/react-native) an app.

This folder and the example are no part of the npm workspace of `sdk/`: React Native is large and
wants a React of its own. After `npm ci && npm run build` in `sdk/`:

```sh
npm ci
npm test          # Jest, with the fake server
npm run test:real # the same against the message server of this checkout, in Docker
```

`spec/native.spec.ts` bundles the built packages with Metro and runs them in a bare realm, over React
Native's own `fetch`, `XMLHttpRequest`, `WebSocket` and `AppState`. `spec/native/realm.ts` stands in for
the native modules under those.
