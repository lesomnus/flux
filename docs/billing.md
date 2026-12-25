# Billing

flux takes no money and has no plans. What a tenant is to pay, and what it may do for it, is
[levyan](https://github.com/lesomnus/levyan)'s: flux reports what each tenant uses, and does what
levyan grants. It is optional. Without it a self-hosted flux allows everything and asks nobody.

```
message server --usage--> control plane --meters--> levyan
message server <--directory-- control plane <--grants-- levyan
```

The message server knows nothing of levyan, and nothing here is asked while a message is sent.

## How the two fit

| flux | levyan |
| --- | --- |
| the deployment | a product, whose alias **has to be `flux`**: levyan names its own grants after it |
| a tenant | a workspace, by the same id |
| the customer who pays | a billing account, linked to the workspace as its payer |
| what is counted | meters |
| "Free", "Pro" | plans: a name, and the grants that go with it |
| what a tenant may do | grants, copied into the control plane's database |
| closing, reopening | `Close`, `Restore` of the workspace |

- **Prices are of a meter, and one for all.** A plan at levyan is what a tenant gets, not what
  it pays: a monthly fee, or a price of its own for a plan, is not there. levyan's *allowances* give
  one workspace so much for nothing.
- **Who pays is set by the operator** (`levyan-admin payer set`). levyan lets people take over a
  bill by themselves, but knows them by one tenant of roster, and the staff of flux's
  customers are each in their own.
- **Purging a tenant's messages is not told to levyan.** It would have to be `Destroy`, which is
  for good, and a purged tenant may live on. What is stored is read as less from then on.
- A closed tenant is billed nothing, and one that opens again is billed the time between as well,
  which is levyan's way: what was stored stayed stored.

## Meters

| meter | kind | unit | |
| --- | --- | --- | --- |
| `flux.events` | flow | `{event}` | messages, reactions, edits and removals. Nothing finer is counted by day |
| `flux.event_bytes` | stock | `By` | stored messages |
| `flux.file_bytes` | stock | `By` | stored files |
| `flux.boards` | stock | `{board}` | |

Make only those that you bill by. levyan refuses the others, which is one line in the
control plane's log and no harm.

One process of the control plane (`spin.lease: postgres` where there are several) goes round
all tenants every `interval`, asks the message server what each uses, and sends it on. Events are a
cumulative count from the first of the month, whoever sends it, so a restart, a second process or a point sent
twice counts nothing twice, and one that was lost is in the next. How far off
it all is: the rows of [limits.md](limits.md) that begin with "billing".

## Grants

| key | | without it |
| --- | --- | --- |
| `flux.files` | on | no board turns files on, and those that have them take none |
| `flux.search` | on | no search |
| `flux.webhooks` | on | none is added and none is delivered to |
| `flux.holds` | on | no board begins to hold messages for approval. One that does goes on, or what waits would be published |
| `flux.quota.events` | a number, of a month of UTC | no quota |
| `flux.quota.event_bytes`, `flux.quota.file_bytes`, `flux.quota.boards` | a number | no quota |
| `flux.restricted` | on, by levyan itself | |
| `flux.readonly` | on, by levyan itself | |

- **Quotas are soft.** At 80 % and at all of one the console tells the tenant's administrators and marks
  the tenant in the operator's list. Nothing is ever refused for a quota. To have use beyond it paid
  for, give the meter a price.
- What a board had on when a grant ends stays in its row, and is on again with the grant.
- **`flux.restricted`** is levyan's first step when a payment failed, or nobody pays any more: no new board,
  nothing turned on, no uploads. Messages go on.
- **`flux.readonly`** is the second, 60 days after by default: every write is refused with
  [`restricted`](protocol.md#5-http), reason `billing`. Reading, taking back, moderation, exports and
  erasing go on. It lifts by itself with the grant.

A tenant is let do everything until the first round has told levyan of it, so that it is not
without for a moment what its plan has. From then on what is not granted is not had: **make a
plan that new workspaces get before you connect flux**, or files, search and webhooks of all
tenants go off.

## Setting it up

At levyan, as its operator:

```sh
levyan-admin product add --name Flux --yes flux
levyan-admin product configure --zone Asia/Seoul --channel mor --currency KRW --yes flux

# What you bill by, and its price: 100,000 events a month for nothing, then 5 won for each 1,000.
levyan-admin meter add --unit '{event}' --kind flow --aggregation sum --name Events --yes flux flux.events
levyan-admin price add --channel mor --currency KRW --included 100000 --unit-price 5 --per 1000 --yes flux flux.events

# The plans, and first the one that every tenant has that is assigned none.
levyan-admin plan add --name Free --initial --on flux.search --limit flux.quota.events=100000 --yes flux free
levyan-admin plan add --name Pro --on flux.files --on flux.search --on flux.webhooks --on flux.holds --yes flux pro

levyan-admin key issue --alias flux --yes flux      # lvk_…, said once
```

`deploy/control/levyan.sh` does the same with all four meters. Afterwards, for a tenant by its id:

```sh
levyan-admin plan assign --workspace TENANT --yes flux pro
levyan-admin payer set --workspace TENANT --billing-account ACCOUNT --yes flux
levyan-admin grant add --workspace TENANT --limit 500000 --yes flux flux.quota.events   # wins over the plan's
```

**Plans and payers of a tenant take a levyan with these two changes**, which are not in its `main` yet:
[lesomnus/levyan#97](https://github.com/lesomnus/levyan/pull/97) and [lesomnus/levyan#98](https://github.com/lesomnus/levyan/pull/98). `control/go.mod` and
`deploy/compose.levyan.yaml` name the commit of the second.

At flux:

```yaml
billing:
  levyan:
    addr: levyan.internal:50051
    key: ${file:/run/secrets/levyan.key}   # lvk_…
    # ca: ${file:/etc/levyan/ca.pem}       # if not one the system trusts
    # insecure: true                       # no TLS: a network of your own alone
  message_server: http://flux:8080         # as this process reaches it; console.message_server if left out
  interval: 5m
```

It needs `directory` as well: the pass that the control plane asks the message server with is
checked there, and signed with the first of `directory.tokens`.

`deploy/compose.levyan.yaml` puts a levyan beside the [whole product](msg.md#the-whole-product), and
`deploy/check-levyan.sh` goes through all of the above against it:

```sh
docker compose -f deploy/compose.full.yaml -f deploy/compose.levyan.yaml up --build -d
deploy/check-levyan.sh
```

## Who sees what

A tenant's administrators have "Plan and usage" in the [console](console.md): plan, use against
quotas, what the month comes to so far, the statements before it, payments that failed. It is
read from levyan when the page is opened; while levyan is away the page has what flux knows. The
operator has all tenants with their use and state. levyan has no pages: prices, plans, payers and
invoices are done with `levyan-admin`, which the console names and does not repeat.
