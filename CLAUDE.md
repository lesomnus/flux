# Working on flux

flux serves comments and chat for any board as one message service. The design
is in [issue #1](https://github.com/lesomnus/flux/issues/1); the wire contract is
[docs/protocol.md](docs/protocol.md).

## Layout

| path | what | Go module |
| --- | --- | --- |
| `msg/`, `cmd/flux/` | the message server: store (PostgreSQL), sessions, HTTP, WebSocket, bus | root, `github.com/lesomnus/flux` |
| `control/` | the control plane: a payday app, signed in through roster. Tenants, boards, operator keys | its own |
| `sdk/` | TypeScript: `@lesomnus/flux` (core), `-react`, `-elements` (tags), `-content`, `-push`, `-react-native`, `-server`, `-admin`, and the private `testing` | npm workspace |
| `console/` | the operator's console and the tenant's console | npm workspace |
| `bench/` | load generator and the numbers it produced | its own |
| `deploy/` | compose files, the Helm chart, dashboards and alerts | |
| `docs/` | `protocol.md`, `limits.md`, and a page per subsystem | |

The message server never imports `control/`. It learns of boards and keys
through `msg/directory`, which has a file implementation for development and
self-hosting and a remote one that asks the control plane over HTTP.

## Rules

1. **State a limit instead of building a strict one.** No system here is
   perfect and none is meant to be. A quota, a rate limit, a retention bound or
   a count is checked cheaply and may be exceeded; what it guarantees and how
   far off it can be is one row in `docs/limits.md`, added in the same change.
   Prefer the simple implementation with an honest row over a complex one.
2. **The protocol page changes first.** A wire change edits `docs/protocol.md`
   in the same commit as the code.
3. **payday and roster are not edited from here**, and not vendored or forked.
   When one of them seems unable to do something: prove it by reading its code
   and docs (a missing doc page is not proof), report the evidence, and do the
   job in flux with a workaround marked `// WORKAROUND(payday#N)` or
   `(roster#N)`. Issues are filed by the planner, not by whoever hits the gap.
4. **Tenant isolation is this code's job.** Every query of the message store
   names its tenant or a room already resolved under one.
5. **Tests run against a real PostgreSQL**, from `scripts/test.sh`, which starts
   one in Docker. Unit tests that need none must pass with plain `go test`.
6. Do not wait for CI. Push and go on; a red run is looked at when it is red.

## Tools on this machine

- Go is at `~/sdk/go/bin` (not on `PATH` by default): `export PATH=$HOME/sdk/go/bin:$HOME/go/bin:$PATH`.
- Node 24 and npm are installed; Docker is available; `psql`, `buf` and
  `nats-server` are not, so run them from containers or install them under `$HOME`.
- The machine is arm64.
