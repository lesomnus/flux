# The consoles

One web application, in `console/`, served by the control plane at every tenant's
name. Who signs in decides what it is: a customer's staff see their own tenant, and
the deployment's operator sees all of them as well. It has no server and no
database of its own. It calls two things from the browser:

| what | where | as whom |
| --- | --- | --- |
| boards, keys, tenants, who is signed in | the control plane, same origin, `/flux.<Service>/<Method>` | the session cookie |
| rooms, messages, bans, roles, usage, the staff log | the message server's `/v1/admin`, another origin | a staff pass from `StaffService/Pass` |

A pass is held in the page's memory, for 5 minutes, and is asked for again before
it ends or when it is refused. No token is in the browser's storage; the chosen
colours and the time of the last sign-in are.

What a person may not do is not shown, going by `StaffService/Me`. That is for
their convenience: the two servers refuse it in any case.

## A customer's staff

![Boards](console/boards.png)

| screen | what for |
| --- | --- |
| Boards | make one, change every setting of it, copy its id and the snippet that embeds it, delete it |
| Rooms of a board | look one up by the beginning of its name; set one up, for announcements or not, before anybody writes |
| A room | read it, removed messages as removed; remove a message; ban or mute who wrote it; its own rule for who writes and reacts, with one button for announcements; close, reopen, delete |
| Keys | issue one from a public key, or an HS256 secret that is shown once; rename, revoke; how to sign a user token |
| Participants | find one by name, by participant id or by the site's own user id; what they wrote, their bans and roles |
| Bans and mutes | make one for all boards, a board or a room, with an end or without; lift it |
| Roles | give or take away writer and moderator, by participant or by the site's own user id |
| Usage | events, active participants and bytes a day, and totals by board |
| Staff log | who did what at the message server |
| Staff | the customer's people who have signed in here, and a link to roster, where people are managed |

A moderator (`flux-moderator`) has no keys, no staff log and no way to change a
board or a room's rule, to delete a room or to give a role, though they see who has
one. They read, remove, ban and mute, and close and reopen rooms.

![A room](console/room.png)
![Usage](console/usage.png)

## The operator

An operator is of the tenant `roster.operator` names (docs/control.md).

| screen | what for |
| --- | --- |
| Tenants | every customer with what it stores and when it was last active |
| A tenant | its usage; close and reopen it; replace the secret anonymous identities come from; and all of the screens above, for that tenant |
| Usage and servers | usage of the deployment, the figures of the message server that answered, and what the control plane was configured with |

![A tenant](console/tenant.png)
![Usage and servers](console/deployment.png)

## Serving it

Build it and tell the control plane where it is:

```sh
cd console && npm ci && npm run build        # writes console/dist
```

```yaml
# control/flux.yaml
console:
  dir: ../console/dist
  message_server: https://msg.example.com
  roster: https://{tenant}.roster.example.com
```

| setting | environment | |
| --- | --- | --- |
| `console.dir` | `FLUX_CONSOLE_DIR` | the built files. Empty: a page that says there is no console |
| `console.message_server` | `FLUX_CONSOLE_MESSAGE_SERVER` | the message server as a **browser** reaches it. Empty: boards and keys only |
| `console.roster` | `FLUX_CONSOLE_ROSTER` | where people are managed, `{tenant}` being the tenant's alias. Empty: no link there |

The page reads them from `/console.json`, which anybody can read and which holds no
secret. The message server has to ask this control plane (`FLUX_DIRECTORY=remote`,
docs/msg.md), or it does not know the passes.

An image with the console in it, once built:

```sh
docker build -t flux-control --build-context console=console/dist control
docker run -e FLUX_CONSOLE_DIR=/usr/share/flux/console …
```

Without `--build-context` the image has no console.

The page comes with a `Content-Security-Policy` that lets it run its own scripts
only and call its own origin and the message server's. It cannot be framed.

## Working on it

The whole stack with the console in it, then `https://acme.flux.localhost:18443`
as `alice` or `mia`, or `https://ops.flux.localhost:18443` as `olga` (the password
is in docs/control.md):

```sh
(cd console && npm ci && npm run build)
docker compose -f deploy/compose.full.yaml -f console/compose.yaml up --build -d
```

A build is seen after a reload. `npm run dev` has instead a page that changes as you
type; these tell it what to call:

| variable | |
| --- | --- |
| `FLUX_DEV_CONTROL` | the control plane to pass calls on to, `http://127.0.0.1:18080` if not set |
| `FLUX_DEV_AS` | with `auth_plain` there, who to be: `@acme/admin` |
| `FLUX_DEV_COOKIE` | or the cookie of a session, copied from a browser |
| `VITE_FLUX_STAFF_TOKEN` | a token of the message server's own, for one that does not ask a control plane. Not looked at in a build |

`npm test` runs the data layer and the pages against stand-ins. `npm run e2e` puts
the stack up under a project of its own, signs in as `alice`, `mia` and `olga` in a
headless browser, goes through the console and takes the stack down; CI does not
run it. The client of the control plane is generated from `control/proto`:

```sh
cd control && (cd ts && npm ci) && PATH=$PWD/ts/node_modules/.bin:$PATH go tool pd gen --ts .
```

## Limits

| limit | how far off |
| --- | --- |
| a change of a board | the control plane has it at once, the message server when its copy is read again (docs/msg.md) |
| a role taken away at roster | the pass works for up to 5 minutes more |
| usage | about 10 seconds behind; days are of UTC |
| the figures of a server | of the one that answered. Several servers are not added up |
| names of deleted boards | not kept: usage and the log show the beginning of the id |
| two people changing one board | the second is told that it has changed, and starts from what is there now |
| lists | a page at a time, with a button for more. Nothing refreshes by itself |

## Not here

- Making a tenant, inviting people, giving them their staff roles: at roster.
- The trail of changes to boards and keys. The control plane keeps it
  (`AuditService`) and no page shows it.
- Writing a message. Staff take part through the site like anybody else.
- Changing the configuration of a server: it is shown and is changed in its file.
- Graphs of a server over time.
- Languages other than English.
