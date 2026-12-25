# fluxbench

A load generator that speaks [the protocol](../docs/protocol.md) as a client does
and shares no code with the server. What it found is in
[docs/bench.md](../docs/bench.md).

```sh
bench/run.sh                         # builds the server, starts a PostgreSQL, runs the suite
REPEAT=1 bench/run.sh send fanout    # only runs with these words in their label
SERVER_SRC=../other bench/run.sh     # the same against another checkout
bench/compare.sh ../old . /tmp/out send-ws   # two checkouts in turns, and a table of both
bench/batch.sh                       # what PostgreSQL alone does with the schema
```

`run.sh` needs Docker and Go, and says at its top what may be set. Each run leaves
a JSON file in `bench/results/<date>-<commit>/`, and `summary.md` there has the
medians. The commit is that of the checkout that the server was built from.

By hand, against a server that runs already:

```sh
cd bench && go run . fanout -url http://127.0.0.1:8080 -board demo -subscribers 500 -rate 20
```

| scenario | what it does |
| --- | --- |
| `session` | opens anonymous sessions, a new seed each |
| `send-http`, `send-ws` | sends to `-rooms` rooms; over a socket one at a time, waiting for the ack |
| `fanout` | `-senders` write to one room that `-subscribers` listen to |
| `many-rooms` | the same with `-subs` rooms per socket out of `-rooms` |
| `read` | pages of `view=messages` or `view=log`, with `-auth` or as the public. `-react` has each reader react to a message of the page, and `-writes` has messages come to the rooms meanwhile |
| `mixed` | 85 % page reads, 3 % `GET R`, 8 % sends, 4 % reactions, rooms by Zipf |
| `connect` | opens `-connections` sockets, holds them, and reads the server's memory |

## Reading a result

- Without `-rate` the workers form a closed loop: it finds the most the server does,
  and its latency is what the workers waited, not what a visitor would.
- With `-rate` an operation is timed from when it was due, so a stall shows in all
  that were due during it (no coordinated omission). `service_ms` counts from when
  it was started.
- Delivery latency is from when the send was due to when the subscriber's socket was
  read, by one clock.
- `gaps` is how often a subscriber saw a seq that was not the next. `fills` is how
  often it still missed something after `-gap-wait` and read it over HTTP, and
  `undelivered` is what never came over the socket at all.
- `notes` says when the number is not the server's to answer for: the machine was
  full, others used it, the generator was late.

The generator, the server and PostgreSQL share one machine in `run.sh`, so the most
the server does there is less than what it would do on its own.
