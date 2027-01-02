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
| [`tools/importer`](tools/importer) | what `flux import` reads | [docs/import.md](docs/import.md) |
| [`control/`](control) | the **control plane**: customers, their boards and keys, and who signs in to look after them, on [payday](https://github.com/lesomnus/payday) and [roster](https://github.com/lesomnus/roster) | [docs/control.md](docs/control.md) |
| [`console/`](console) | the **consoles**, for customers' staff and for the operator, in English and Korean, served by the control plane | [docs/console.md](docs/console.md) |
| [`sdk/`](sdk) | the **SDK**: `<flux-comments>` and `<flux-chat>` to paste into a page, `@lesomnus/flux` for TypeScript, React hooks, and packages for a site's backend, for formatted messages and for administration | [sdk/README.md](sdk/README.md) |
| [`deploy/`](deploy) | compose files, the Helm chart, dashboards and alerts | below |

The message server does not need the control plane: for one site, a YAML file of
boards does. With one, it asks it for settings, remembers them, and goes on by itself
while it is away.

[docs/protocol.md](docs/protocol.md) is what clients and the server say to each other,
the administration API included. [docs/limits.md](docs/limits.md) is what is not
promised. flux checks its limits cheaply and may let through more than they say; that
page has how much more, for each. Read it before relying on one.

## Try it

To run it for real: [docs/deploy.md](docs/deploy.md) (Kubernetes chart, sizing, proxies),
[docs/operations.md](docs/operations.md) (backups, rotating secrets, upgrades, outages) and
[docs/security.md](docs/security.md) (what to change before going live).

**[docs/quickstart.md](docs/quickstart.md) goes from nothing to comments and a chat on a page
of your own in about ten minutes.** The short of it:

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
(cd console && npm ci && npm run build)
docker compose -f deploy/compose.full.yaml -f console/compose.yaml up --build -d
```

Then sign in at `https://acme.flux.localhost:18443` as `alice`, with
`correct horse battery staple`; [docs/control.md](docs/control.md#running-it) has the
others. The board `00000000-0000-8000-8007-000000000001` is there from the start.
`deploy/check-full.sh` tries the whole of it out and cleans up.

Both are for development: their secrets are in this repository.
[docs/security.md](docs/security.md#before-anybody-uses-it) has what to set before anybody
uses a deployment.

## Where it stands

It works and is tested against real PostgreSQL and NATS, and nobody runs it in
production yet. The protocol may still change.

A release is a tag `v*`; the first is `v0.1.0`. It is the images `ghcr.io/lesomnus/flux` and
`flux-control` of that version, without the `v`, and from the next tag on the Helm chart as well
([docs/deploy.md](docs/deploy.md#kubernetes)). There are no GitHub Releases. The packages of the
SDK have the version of the release they are in, and are not on npm.

What is there, beside rooms, threads, reactions, edits, pins, mentions and unread counts:

- **Moderation**: messages that wait for approval, reports, blocklists, bans and mutes,
  roles, a log of what staff did ([docs/moderation.md](docs/moderation.md)).
- **Moving in** from Disqus, WordPress, giscus, utterances, Remark42, Commento, a table, or
  another flux ([docs/import.md](docs/import.md)).
- **For search engines**, comments drawn on your server, with structured data
  ([docs/seo.md](docs/seo.md)).
- **Files** in messages, in a bucket or a directory ([docs/files.md](docs/files.md)), and
  **search**, Korean included ([docs/search.md](docs/search.md)). Both are off until a board
  turns them on.
- **Private rooms and direct messages**, off until a board turns them on
  ([docs/private-rooms.md](docs/private-rooms.md)).
- **Webhooks**, and **personal data**: export and erasure of a person, export and removal of
  a tenant ([the protocol](docs/protocol.md#personal-data)).
- **Notifications** for who is not looking: push messages in the browser, webhooks and a daily
  digest ([docs/notifications.md](docs/notifications.md)). Off until a board turns them on.
- **Numbers**: [docs/bench.md](docs/bench.md) has what one server does and where it stops, on
  a shared arm64 board.
- **Security**: [docs/security.md](docs/security.md) has a review of the code, what it left
  open, and what to set.

What is not, or was not tried:

- The packages of the SDK are not on npm yet: they are built from a checkout.
- There is no end-to-end encryption, and flux sends no e-mail and no push to an app on a
  phone: a site can, from a webhook.
- The Helm chart ([docs/deploy.md](docs/deploy.md#kubernetes)) was tried on a kind cluster
  on one machine. The compose files are for development.
- The control plane runs as one process, with sign-ins in its memory. The message
  server does not depend on it being up.
- The consoles and the tags were tried in headless Chromium only, and by no person yet.
- Files were tried with MinIO and a directory, not with AWS S3 or R2.
- `deploy/check-full.sh` is not run on a push: the job `full` of the workflow `go` has it, and runs
  only when asked for. The nightly `console e2e` runs the whole stack.

## Working on it

[CLAUDE.md](CLAUDE.md) has the layout and the rules, for people as well. The design is
in [issue #1](https://github.com/lesomnus/flux/issues/1).

```sh
scripts/test.sh                       # the message server; needs Docker
(cd control && go test ./...)         # the control plane
(cd sdk && npm ci && npm test)        # the SDK
(cd console && npm ci && npm test)    # the consoles
```

## Licence

Apache License 2.0: see [LICENSE](LICENSE).
