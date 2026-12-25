# flux

Comments and chat for any site, as one message service. A site puts a board id in
its page, the SDK opens a session and gets events, and the site draws them itself.
Visitors need no account at flux: they are anonymous behind a seed their browser
keeps, or signed in at the site, which says so with a token it signs.

It borrows its model from [Matrix](https://matrix.org): a room is a log of events,
and an edit, a reaction and a redaction are events in it. It does not speak Matrix
and does not federate.

## The pieces

| | | |
| --- | --- | --- |
| [`msg/`](msg), [`cmd/flux`](cmd/flux) | the **message server**: rooms and logs in PostgreSQL, HTTP and WebSocket, NATS between servers when there are several | [docs/msg.md](docs/msg.md) |
| [`control/`](control) | the **control plane**: customers, their boards and keys, and who signs in to look after them, on [payday](https://github.com/lesomnus/payday) and [roster](https://github.com/lesomnus/roster) | [docs/control.md](docs/control.md) |
| [`sdk/`](sdk) | the **SDK**: `@lesomnus/flux` for TypeScript and `@lesomnus/flux-react` | [sdk/README.md](sdk/README.md) |
| [`deploy/`](deploy) | compose files | below |

The message server does not need the control plane: for one site, a YAML file of
boards does. With one, it asks it for settings, remembers them, and goes on by itself
while it is away.

[docs/protocol.md](docs/protocol.md) is what clients and the server say to each other,
the administration API included. [docs/limits.md](docs/limits.md) is what is not
promised. flux checks its limits cheaply and may let through more than they say; that
page has how much more, for each. Read it before relying on one.

## Try it

The message server alone, with three boards from
[a file](deploy/directory.example.yaml), at `http://localhost:8080`:

```sh
docker compose -f deploy/compose.yaml up --build
```

```sh
U=http://localhost:8080
T=$(curl -s $U/v1/session -d '{"board":"demo","seed":"me"}' | jq -r .token)
curl -s $U/v1/boards/demo/rooms/post-1/events -H "Authorization: Bearer $T" \
  -d '{"id":"0199c3f4-0000-7000-8000-000000000001","type":"m.message","body":"hello"}'
curl -s $U/v1/boards/demo/rooms/post-1/events
```

Everything: PostgreSQL, NATS, roster and Hydra to sign in with, the control plane and
the message server. The first build takes some minutes.

```sh
docker compose -f deploy/compose.full.yaml up --build -d
```

Then sign in at `https://acme.flux.localhost:18443` as `alice`, with
`correct horse battery staple`; [docs/control.md](docs/control.md#running-it) has the
others. The board `00000000-0000-8000-8007-000000000001` is there from the start.
`deploy/check-full.sh` tries the whole of it out and cleans up.

Both are for development: their secrets are in this repository.

## Where it stands

It works and is tested against real PostgreSQL and NATS, and nobody runs it in
production yet. There is no release, and the protocol may still change.

- The consoles, for the operator and for customers, are in `console/` and are served
  by the control plane ([docs/console.md](docs/console.md)). They are in English only.
- The SDK is not on npm.
- The control plane runs as one process, with sign-ins in its memory. The message
  server does not depend on it being up.
- Rates per board can be set in the directory file only; boards of the control plane
  have the defaults.
- There are no attachments, no search, no notifications and no end-to-end encryption.
- There are compose files for development, and nothing for deploying it yet.

## Working on it

[CLAUDE.md](CLAUDE.md) has the layout and the rules, for people as well. The design is
in [issue #1](https://github.com/lesomnus/flux/issues/1).

```sh
scripts/test.sh                       # the message server; needs Docker
(cd control && go test ./...)         # the control plane
(cd sdk && npm ci && npm test)        # the SDK
```
