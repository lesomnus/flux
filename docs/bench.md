# What the message server does, and where its time goes

Measured on 2026-12-25 with [`bench/`](../bench/README.md). First [what it does now](#what-it-does-now),
then [the third round](#the-third-round-pages-with-a-session), which is one change to pages with a session, and [the second](#the-second-round): what the features that came meanwhile cost who does not use them, and what was
made faster. Then [the first round](#the-first-round), [what is left to do](#what-is-left-by-gain-for-the-effort), and the first measurements
themselves, which tell why. Two sets of numbers are in those, with the raw results in
`bench/results/`:

- **suite**: all runs, three times each, medians, on `5894acf`. Before counts,
  mentions, moderation, files and search.
- **quick**: the core runs, once, on `40349cd`, which has them (search, files and
  moderation off, as they are by default). A single run on a noisy machine: read a
  difference to the suite of less than a third as none.

## The setup

8 cores of an arm64 board (Cortex-A78AE, 2.2 GHz), 61 GiB, NVMe, Linux 6.8. The load
generator, one flux process and PostgreSQL 17 share it, **and so did other work**:
builds and tests took 1.9 cores in
the median run, 1.6 to 2.7 in the middle half, 0.2 to 4.4 at the ends. Where the table shows a
maximum, the machine was full (0.2 to 1 core idle), so it is a floor of what the
server can do, and runs vary by 20 % and more. Runs at a fixed rate had 3 to 7 cores idle.

PostgreSQL: durable as by default (`fsync`, `full_page_writes`, `synchronous_commit`
on), `shared_buffers=2GB`, `max_wal_size=8GB`, the rest default. flux:
`pool_max_conns=20` as in the compose file, **all rate limits off**. Bodies are 120
bytes. A closed loop has 32 workers unless it says otherwise. Runs with a rate count
latency from when a send was due.

## What it does now

The end of the first round (`ce49596`) and the end of the second, all optional features off, in turns, four runs each,
medians and ranges. The neighbours took 0.4 to 1.9 of the 8 cores. Raw: `bench/results/round2/6-headline`. The two rows
marked with ³ are of the third round (`bench/results/round3`), which left the others as they were.

| | the first round | now |
| --- | ---: | ---: |
| sends, **one room**, 32 sockets | 2783/s (2723..2797), p99 16.0 ms | **4921/s** (4867..4988), p99 10.9 ms |
| the same: CPU of PostgreSQL for a send | 289 µs | **140 µs** |
| sends, 100 rooms, 32 sockets | 5106/s (4388..5138) | 4777/s (4218..4823), 10 % more CPU in flux for a send |
| sends, 100 rooms, 128 sockets | 6712/s (5808..6765) | 7001/s (5942..7186), 17 % less CPU in PostgreSQL |
| sends, one socket | 834/s (808..845) | 799/s (765..826) |
| 1000 subscribers, 100 sends/s: delivery p50 / p99 | 7.4 / 17.5 ms | 8.6 / 38.8 ms (28.8..76.0; before 15.3..65.3) |
| the same: CPU of flux for a delivery | 16.8 µs | 17.3 µs |
| public page of 50 messages | 16,201/s (12,290..16,402) | 15,275/s (13,212..16,406) |
| the same with a session, nothing of the reader's own on it ³ | 2469/s (2088..2481) | **6408/s** (5970..6479); with something of its own 1887/s (1837..1904) |
| page reads at 200/s beside one busy room, public / with a session: p50 | 1.2 / 3.3 ms | 1.2 / 3.6 ms, beside 1.8 times the sends |
| page reads at 200/s with a session beside **100 busy rooms** | p50 15.7, p99 35.1 ms | **p50 4.2, p99 12.6 ms** ³ |

The p99 of deliveries looks worse here, and is not: in eight more runs of that alone, in turns, it was 45.9 ms (28 to 69) on `ce49596`, 29.1 (22 to 47) on
`2098349` and 37.5 (18 to 541) now. It follows what the neighbours take, 541 ms being the run where that was 4.8 cores. The median is 8.3 to 8.9 ms in all of them.

## The third round: pages with a session

`msg/api/pages.go` (`sharedPage`) and `msg/store/list.go` (`CheckPage`). The first page of an open room was kept for a second for
readers without a session. Now it is made once for everybody, and for a reader with a session one short query asks two things: is the log where it was when
the page was read, and has the reader something of its own there (a reaction, a vote, a message that only it may read). If the log
moved, the page is made anew, once for all who wait; if there is something of its own, the reader gets a page of its own as before.
So nothing is older than before for who has a session, and nobody misses what they just wrote, whichever server took it.

`2065d11` and `eb1e1cf`, five runs each in turns, 8 s, 32 readers, medians and ranges. The neighbours took 0.5 to 1.0 cores in the median run, 1.4 at most.

| | before | after | CPU of flux for one, µs | CPU of PostgreSQL for one, µs |
| --- | ---: | ---: | ---: | ---: |
| page with a session | 2269/s (2198..2301), p99 31.5 ms | **6408/s** (5970..6479), p99 12.6 ms | 983 → **307** | 1836 → **442** |
| the same, 5 messages a second coming to the room | 2317/s (2293..2323) | **6639/s** (6401..6725) | 971 → 291 | 1810 → 408 |
| the same, 100 messages a second | 2270/s (2258..2288) | **5837/s** (5154..5968) | 987 → 301 | 1790 → 442 |
| the reader has a reaction on the page | 2248/s (2221..2286) | **1887/s** (1837..1904), 16 % fewer | 1001 → 1187 | 1829 → 2274 |
| 3000 rooms in turns, so that no page is there | 2139/s (1940..2202) | 2136/s (2104..2155) | 985 → 998 | 2009 → 2024 |
| page reads at 200/s with a session beside 100 busy rooms | p50 7.4, p99 18.0 ms | p50 **4.2**, p99 **12.6** ms | | |
| page without a session | 16,315/s (15,969..16,330) | 16,305/s (16,010..16,372) | 125 → 125 | |
| sends, one room, 32 sockets | 4957/s (4884..5163) | 5006/s (4986..5110) | 246 → 247 | 139 → 138 |
| sends, 100 rooms, 32 sockets | 4792/s (4766..4862) | 4796/s (4606..4868) | 421 → 422 | 692 → 688 |
| sends, 100 rooms, 128 sockets | 6956/s (6812..7011) | 6898/s (6591..7002) | 305 → 305 | 498 → 504 |

- **It is not the rate of a page without a session**, since that asks the database nothing. What is left is the query, and doing without it
  would mean that somebody who writes and loads the page again may not find it.
- **Who has something of its own pays for the query and gets nothing**: a fifth more CPU. By the rates above it is a gain as long as
  fewer than three in four of the reads are of such readers. Where nobody else reads, theirs make the common page as well as their own, which was not measured.
- The query looks at one entry of an index for each message with reactions or votes. Written with `target = ANY(...)`
  it read the index of the whole room (2400 entries in one of 2000 messages), and would have become slower with every message.

## The second round

Between the two rounds came notifications, the guard against abuse, rooms for members, polls, previews, emoji, imports and the
analytics. Two versions or more in turns ([`bench/compare.sh`](../bench/compare.sh)), so that all have the same neighbours. What is judged is first the CPU
of one operation: it moves by some 2 % between runs on a quiet machine, and the rate by 5 to 40.

### What all these features cost who has none of them on

`ce49596` and `2098349`, six runs each, neighbours at 0.4 to 0.8 cores in the median run; the last three rows are from five other runs, with neighbours at 1.5 to 2.8.

| | rate or p50, before | after | CPU of flux for one, µs | CPU of PostgreSQL for one, µs |
| --- | ---: | ---: | ---: | ---: |
| sends, one room, 32 sockets | 2772/s (2503..2800) | 2512/s (2222..2586) | 254 → 271 | 289 → 322 |
| sends, 100 rooms, 32 sockets | 5143/s | 4984/s | 386 → 403 | 693 → 738 |
| sends, 100 rooms, 128 sockets | 6713/s | 6335/s | 292 → 301 | 575 → 619 |
| sends, one socket | 801/s | 798/s | 425 → 423 | 550 → 579 |
| 1000 subscribers, 100 sends/s | p50 11.7 ms | p50 12.6 ms | 17.3 → 17.3 a delivery | |
| public page of 50 messages | 14,643/s (5215..15,406) | 12,802/s (8226..13,699) | 125 → 128 | |
| the same with a session | 1962/s | 1961/s | 902 → 979 | 1751 → 1865 |

So a send is **5 to 12 % dearer for the database and 3 to 6 % for flux**, a page with a session 6 to 9 %, and the rest is as it was. In
one busy room that is 5 to 9 % fewer sends, and not the 18 that two runs beside other work had shown.

Which one it is, for one busy room, six runs of each commit in turns (neighbours at 0.3 to 0.7 cores):

| version | sends/s | CPU of flux, µs | CPU of PostgreSQL, µs |
| --- | ---: | ---: | ---: |
| `ce49596`, before all | 2765 | 255 | 289 |
| + notifications (`2c69c2e`) | 2735 | 256 | 292 |
| + the guard (`afe8788`) | 2742 | 260 | 294 |
| + analytics (`f6b5138`) | 2772 | 255 | 290 |
| + rooms for members (`3246d7a`) | 2641 (2613..2701) | 259 | 307 (296..310) |
| + polls, previews, emoji (`6690310`) | 2658 (2650..2685) | 263 | 305 (302..306) |
| all (`2098349`) | 2617 (2515..2659) | 270 (267..274) | 310 (305..326) |

- **No feature that is off asks the database anything for a send.** Settings of the guard, blocklists, webhooks and the way a room is entered come from memory, a room
  that is open is not looked up for members, and nothing is written but the event, its room and the marker of a first message.
  `pg_stat_statements` shows the insert and nothing else that grows with the sends.
- **The insert itself** takes 325 µs on the schema of now and 309 on that of then (one connection, no wait for the disk, 16 turns of 3 s). Without the
  index of votes and previews it is 318. So that index is 2 %, and the rest is that events and rooms have more columns. The
  index of private rooms costs nothing (333 without it).
- **In flux** it is spread: more fields to look for in the JSON of a frame, more columns to read for a page. No function stands out.
- It stays as it is: what is left to take is a few µs, and the next change gives back many times that.
- **The analytics cost later**: once a minute they read what came to the log, 12 µs of PostgreSQL for each event (4.9 s for 405,689 in
  one turn). That is 2 % of a send, and it is in whichever run comes next: a run of 1000 subscribers had 0.25 cores of PostgreSQL in place of 0.1.

### One insert for the events that are committed together

`msg/store/write.go`. The sends of a room that wait were committed together before, but as one statement each. Now they are one
statement for 64, 32, 16, 8, 4, 2 or 1 events; a batch of 13 is three of these. All sizes are made from one description, and
a lone send is the size 1, so there is **one way to store an event**. What goes with an event (its mentions, the marker of its author, the preview that it
carries) finds its seq by how far it is behind the head. Six runs each.

| | before | after |
| --- | ---: | ---: |
| one room, 32 sockets | 2512/s (2222..2586), p99 23.5 ms | **4974/s** (4928..5067), p99 11.7 ms |
| the same: CPU of PostgreSQL for a send | 322 µs | **139 µs** |
| 100 rooms, 128 sockets | 6335/s (6261..6456) | **7266/s** (3987..7372; five of six over 7000) |
| the same: CPU of PostgreSQL for a send | 619 µs | **495 µs** |
| 100 rooms, 32 sockets | 4984/s | 4963/s, no difference |
| one socket | 798/s, 579 µs | 793/s, 562 µs, no difference |

PostgreSQL alone, µs for an event, 12 turns, on a busy machine (`2-insert/statement-alone.txt`):

| events in a commit | 1 | 2 | 4 | 8 | 16 | 32 | 64 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| one by one | 1590 | 1054 | 580 | 678 | 424 | 373 | 336 |
| together | 1481 | 977 | 399 | 388 | 212 | 170 | 131 |

### Connections that are left to readers

`msg/store/write.go`. A page beside 100 busy rooms took 17 ms. That was taken for the CPU of the machine, and most of it was the wait for one of
the 20 connections, all of which the rooms had. Commits take three quarters of them now, and the sends that wait for one go in fewer and larger commits. Five runs each,
after the change above.

| commits take | all | **three quarters** | half |
| --- | ---: | ---: | ---: |
| page reads at 200/s with a session beside 100 busy rooms, p50 | 16.5 ms | **7.5 ms** | 6.2 ms |
| sends, 100 rooms, 32 sockets | 5045/s (4831..5086) | 4746/s (4637..4864) | 4301/s |
| sends, 100 rooms, 128 sockets | 7378/s (7253..7441) | 7166/s (6983..7231) | 6466/s |

It costs 3 to 6 % of the sends of a server that does all it can in 100 rooms at once. Below that nobody waits for a connection either way.

### Sockets

10,000 idle ones with 3 rooms each, three runs: 43.8 KiB each (41.9 to 45.3) on `ce49596`, 42.8 (42.4 to 44.2) on `2098349` and 44.6 (42.3 to 44.8)
after the changes above. Nothing grew.

### Starting while NATS or the control plane is away

Not about speed: a server starts and serves without NATS, and with `FLUX_DIRECTORY_KEEP` without the control plane
([operations.md](operations.md)).

## The first round

Each table compares the version before a change with the one after it, in turns (one run of
each, then again) so that both have the same neighbours. Medians. The neighbours took 0.6 to 4.3 of
the 8 cores in the median of a set, so **a rate at full load is a floor, and a difference of less than a
quarter is none** unless the text says that the ranges do not overlap. The CPU of a single
operation varies less, but it did up to a third for PostgreSQL between runs of the same statement.

### All of it together

`3dcb9ee`, before any of it, and the end of the work, with what `main` got meanwhile. Three runs each.

| | before | after |
| --- | ---: | ---: |
| sends, **one room**, 32 sockets | 753/s (739..953), p99 129 ms | **2749/s** (2648..2769), p99 19.1 ms |
| page reads at 200/s with a session **beside a busy room** | p50 95.9, p99 126 ms | **p50 3.3, p99 6.4 ms** |
| 1000 subscribers, 100 sends/s: delivery p50 / p99 | 9.6 / 58.7 ms | **7.4 / 16.3 ms** |
| the same: ack p50 | 8.5 ms | **2.9 ms** |
| the same: server CPU | 2.5 cores | **1.7** |
| the same: gaps seen, of 1.2 M | 14,739 | **0** |
| public page of 50 messages | 2815/s (2814..2843), p50 10.7 ms | **16,442/s** (13,653..16,492), p50 1.5 ms |
| the same with a session | 2286/s (1906..2292) | 2419/s (2375..2460), 17 % less CPU in flux |
| sends, 100 rooms, 32 sockets | 5215/s (4529..5457) | 4660/s (3509..5231): **no gain**, and 13 % more CPU in flux for a send |
| sends, 100 rooms, 128 sockets | 5100/s (4777..5156) | 6571/s (4996..6718), ranges overlap |
| sends, 100 rooms, HTTP | 4452/s (3921..4655) | 4662/s (3808..4701), no difference |
| sends, one socket | 791/s (741..801) | 823/s (794..854), no difference; 21 % more CPU in flux for a send |

A send that has nobody to share a commit with pays for the queue and for the publisher behind
it, some 0.05 ms of CPU, and is not slower for it.

### The waiting sends of a room are committed together

`msg/store/write.go`. Whoever finds the room idle commits what waits there, up to 64
events; who comes meanwhile waits for the next commit. No timer, so a lone send waits for nobody. Three
runs each.

| | before | after |
| --- | ---: | ---: |
| one room, 32 sockets | 856/s, p99 119.5 ms | **2630/s**, p99 20.8 ms |
| page reads at 200/s beside a busy room | p50 51.1, p99 99.1 ms | **p50 3.2, p99 17.2 ms** |
| 100 rooms, 32 sockets | 4620/s | 4621/s |
| 100 rooms, 128 sockets | 3685/s | 3983/s (ranges overlap) |
| one socket | 795/s | 787/s |

### Events are published in the order of their seqs, after the answer

`msg/api/outbox.go`. Three runs each.

| | before | after |
| --- | ---: | ---: |
| 1000 subscribers, 100 sends/s: gaps seen, of 1.2 M | 30,026 | **0** |
| the same: ack p50 | 10.5 ms | 8.7 ms |
| the same: delivery p50 / p99 | 12.8 / 77 ms | 15.4 / 85 ms (machine full) |
| 300 subscribers, 50 sends/s: ack p50 / p99 | 4.7 / 9.2 ms | 3.3 / 7.2 ms |

This is with one server. Several still publish side by side, and clients wait 150 ms before
they fill a gap (section 6 of [the protocol](protocol.md)).

### A deadline of the connection in place of a context for each frame

`msg/api/wire.go`. Four runs each.

| | before | after |
| --- | ---: | ---: |
| 1000 subscribers, 100 sends/s: server CPU | 2.5 cores | **1.7** |
| the same: delivery p50 / p99 | 14.8 / 76 ms | 9.2 / 36 ms |
| 200 subscribers, 500 sends/s: server CPU | 2.4 cores | **1.6** |
| the same: delivery p50 / p99 | 5.2 / 28.8 ms | 4.1 / 15.9 ms |

### The frames that wait for a socket go out in one system call

`msg/api/ws.go`; the queue also grows on demand now. Three or four runs each. It gives **nothing at rates that the server
keeps up with** (1.7 cores before and after in the first run above, 1.6 and 1.7 in the second),
since frames do not queue then. It helps when the server falls behind:

| 1000 subscribers, 300 sends/s, more than the machine does | before | after |
| --- | ---: | ---: |
| deliveries for each second of server CPU | 88,000 | **117,000** |
| ack p50 | 1367 ms | 289 ms |
| delivery p50 | 1695 ms | 2483 ms, with neighbours at 4.3 cores and not 2.8 |

An idle socket takes 44 KiB (43 to 45) in place of 51 (50 to 52).

### Pages

Four runs each, one after the other in the order of the table: a page of 50 messages, 32 readers.

| | CPU of the server for a page | pages/s |
| --- | ---: | ---: |
| with a session, before | 1153 µs | 1964 |
| `my_reactions` in the statement of the page | 1061 µs | 1617 (783 to 2727) |
| and the signature of a token checked once | 947 µs | 2112 (1110 to 3158) |
| without a session, before | 885 µs | 2675 (1840 to 3291) |
| and the first page kept for a second | **133 µs** | **10,592** (4487 to 14,839) |

- `my_reactions`: PostgreSQL does the same work for it as before; what is saved is the round trip and the
  code. It is also of the same moment as the page now.
- Checking a token costs 25 µs, and finding it in the map 0.2.
- The kept page costs PostgreSQL nothing: 1 µs for a page and not 667.

### The size of the pool

Three runs each, after the above. 20 is the default now; before it went by the CPUs of flux's machine.

| | 10 | 20 | 40 |
| --- | ---: | ---: | ---: |
| 100 rooms, 32 sockets | 4012/s | 4611/s | 4519/s |
| 100 rooms, 128 sockets | 5291/s | 6208/s | 5317/s |
| pages with a session | 2296/s | 2418/s | 2403/s |
| page reads at 200/s beside **100** busy rooms, p50 | 19.8 ms | 16.8 ms | 16.5 ms |

All ranges overlap, so it matters little. PostgreSQL spends 13 to 29 % more on a send with 40 than with 10.

### What polls, previews and the like cost who does not use them

`38dcaea`, before them, and the end of the work on them, with all of it off. In turns, each first every other time.
Six runs each for sends and three for the page, 8 s long.

| CPU for one | flux, before | after | PostgreSQL, before | after |
| --- | ---: | ---: | ---: | ---: |
| send, one room, 32 sockets | 231 µs | 238 µs | 312 µs (298..354) | 333 µs (286..349) |
| send, 100 rooms, 32 sockets | 391 µs | 411 µs | 750 µs (725..918) | 808 µs (767..842) |
| send, 100 rooms, 128 sockets | 304 µs | 313 µs | 628 µs (622..662) | 681 µs (644..714) |
| page of 50 messages with a session | 908 µs | 943 µs | 804 µs (791..813) | 806 µs (805..809) |

- The neighbours took a core more in the runs of after than in those of before (3.8 and 3.1 cores, 3.1 and 2.0 for the first two
  in 100 rooms), and a send costs PostgreSQL more the fuller the machine is. Runs with the same neighbours
  are 2 to 5 % apart. Sends/s fell for the same reason and are no measure here: 2349 and 2271 in one room, 3365 and 2699 in 100.
- The statement of a send alone, in turns of 2 s with one connection and no wait for the disk: 372 µs before, 381 after, 2.5 % (25 turns;
  1.5 and 3.5 % in 30 others, by the medians and by pairs).
- It was more at first. **Every insert pays for each index of its table, also for one that the row is not in**:
  three of them made the statement 4 to 6 % slower. Votes and previews share one now, and messages that end are in a table of their own.
- **The vote of the reader in the statement of a page** made it cost PostgreSQL 15 % more (1833 and 2115 µs, ranges apart), polls or not. It is
  a statement of its own now, for pages that have a poll with votes.

### What did not help, and is not there

- **`events_top_score` only for messages with reactions**, and the others by seq from
  `events_top_level`. The index shrinks from 69 MB to 2 for a million events of which 5 % have reactions, and a send costs PostgreSQL 2 to 5 % less, which is less
  than runs differ: 4375 and 4659 sends/s, 5560 and 5895 with 128 sockets, ranges overlapping. But a page of
  `order=top` with a session costs it 80 % more (1895 to 3415 µs, 2047 to 1404 pages/s, ranges
  apart), as it reads from two indexes. Four runs each. For a site whose boards never sort by score it may pay.
- **Encoding an event once** for the bus and the ack. One encoding is 4 µs, of some 380 µs of flux's CPU
  for a send. Not built.
- **Making PostgreSQL keep one plan for the pages.** In a database with one room it plans each page anew, which doubles the
  time; with 5000 rooms it does not, and the setting only costs a statement.
- **A multi-row insert** was left out here, and is there [since the second round](#one-insert-for-the-events-that-are-committed-together).

## What is left, by gain for the effort

1. **Several rooms in one commit.** In many rooms sends wait for the disk and for PostgreSQL's CPU as before; the first measurements
   below had 20,000 to 28,000 events/s with 16 rooms in a commit in place of 4,100 to 5,000. Then a
   mistake or a lock of one room holds up the others, and rooms have to be locked in one order on all servers.
   Effort: large. This is what limits a server with much traffic in many rooms.
2. **Pages for who has something of its own on them.** Some 1.2 ms of flux and 2.3 of PostgreSQL. Their reactions could be put into the
   common page. It would have to be kept as events and encoded for each such reader. Effort: medium.
3. **`order=top` in a large thread** reads all replies to sort them: 25 ms with 20,000. An index by thread
   and score would do, at the price of another entry for each reply. Effort: small, once somebody has such threads.
4. **Order across servers.** Two servers may still publish the events of a room in another order than their seqs.
   Clients wait for them. More takes a sequence for each room on the bus. Effort: large, for little.
5. **Smaller sockets.** 44 KiB: two goroutines and the two 4 KiB buffers of `net/http`. Effort: large.

`synchronous_commit = off` is for the operator to choose and not for flux; what it gave and what it breaks
is [below](#what-to-do-as-it-was-seen-then).

# The first measurements

Of the versions named at the top, before any of the changes above. The files and functions
that this part names are those of then.

## Baseline

Latencies in ms.

| run | suite: per second (min..max) | p50 | p99 | quick: per second | p50 | p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| sessions, a new seed each | 8522 (7467..8616) | 3.3 | 10.6 | | | |
| sends, one room, 1 socket | 825 (684..830) | 1.2 | 2.3 | 814 | 1.1 | 2.1 |
| sends, **one room, 32 sockets** | **963** (861..973) | 26.9 | 108.5 | **758** | 34.9 | 129 |
| sends, one room, HTTP | 950 (770..968) | 27.1 | 111.7 | | | |
| sends, 100 rooms, 32 sockets | 4710 (4641..4982) | 6.2 | 17.0 | 4249 | 6.8 | 21.9 |
| sends, 100 rooms, 128 sockets | 3336 (2878..3962) | 34.1 | 91.2 | 3581 | 31.9 | 73.4 |
| sends, 100 rooms, HTTP | 4044 (3437..4142) | 7.4 | 18.7 | | | |
| sends at 200/s, 100 rooms | 200 | 2.4 | 6.3 | | | |
| page of 50 messages, public | 3498 (2963..3607) | 8.1 | 26.6 | 3796 | 7.8 | 21.1 |
| the same with a session | 2627 (2275..2931) | 11.0 | 28.6 | 2965 | 10.1 | 24.4 |
| the same, `order=top` | 3717 (3559..4215) | 8.0 | 21.2 | | | |
| `view=log`, 50 events | 3886 (3225..4410) | 7.6 | 20.8 | | | |
| page reads at 200/s | 200 | 2.7 | 4.5 | 200 | 3.0 | 5.1 |
| **the same beside one busy room** | 199 | **51.1** | 73.4 | 199 | **56.9** | 149.9 |
| comments mix at 500/s | 500 | 2.6 | 6.8 | | | |
| comments mix, 32 workers | 2743 (2521..3918) | 10.2 | 34.3 | | | |

Delivery, from when the send was due until a subscriber has it:

| run | deliveries/s | p50 | p99 | gaps seen | server CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| 100 subscribers, 50 sends/s | 5,000 | 4.1 | 14.1 | 0 | 0.2 |
| 300 subscribers, 50 sends/s (quick) | 15,000 | 9.6 | 103 | 161 | 0.6 |
| 1000 subscribers, 20 sends/s | 20,000 | 10.5 | 20.8 | 0 | 0.6 |
| 1000 subscribers, 100 sends/s | 100,000 | 13.7 | 55.8 | 30,028 of 1.2 M | 2.5 |
| the same (quick) | 100,000 | 8.6 | 30.5 | 2,202 of 1.2 M | 2.5 |
| 2000 sockets on 3 of 2000 rooms, 200 sends/s | 600 | 3.4 | 10.9 | 0 | 0.2 |
| NATS, 1 server, 1000 subscribers, 20 sends/s | 20,000 | 10.4 | 21.9 | 0 | 0.6 |
| NATS, from one server to another, 100 subscribers, 50 sends/s | 5,000 | 4.6 | 7.5 | 0 | 0.2 |
| NATS, from one server to another, 1000 subscribers, 20 sends/s | 20,000 | 11.1 | 21.6 | 0 | 0.6 |
| NATS, 2 servers, 1000 subscribers, 100 sends/s | 100,000 | 16.4 | 72.4 | 129,065 of 1.2 M | 2.5 |

In these runs every subscriber got every event over its socket. A "gap" is an event that came before one
with a smaller seq. The bench waits 200 ms for the missing one; a client that asks over
HTTP at once would have made that many reads.

Two servers over NATS took 3850 sends/s (3132..5227) in 100 rooms, against 4710 of
one: they share the machine and the database, so this says that the bus is not in the
way, not how servers add up. NATS itself is not in the CPU column.

10,000 idle sockets with 3 rooms each: opened at 2,555 a second, none lost, **51 to
52 KiB** of the server's memory each (539 MiB in all, without the kernel's part), and
no CPU to speak of over 10 s.

## Where the time goes

**A busy room waits for its own row.** `insertEvent` updates `rooms.head_seq` and holds
that lock through the commit, so a room does one commit at a time. With 32 senders the
statement takes 27 ms of which about 1 is work: of the backends caught not idle, 89 %
(3504 of 3847 samples) waited for the row, by `Lock:transactionid`, `Lock:tuple` or the lock
manager's own lock. 32 sockets get no more through than one or two do.

**And it takes the others along.** Each of those waiting sends holds one of the 20
connections. A reader of another room then waits for a connection: 2.7 ms becomes 51.
This is the one finding that a visitor of an ordinary site would feel, since any one
busy room does it to every tenant of the server. In production the rate of a room,
6000 a minute with bursts of 1000, softens it: 100 sends/s are a tenth of what
saturates a room.

**Sends in many rooms wait for the disk and for CPU.** Of samples, 68 % are
`LWLock:WALWrite`, which is waiting for the flush of somebody else, and 6 % the flush
itself (1.8 ms on average). PostgreSQL puts about 5 commits in one flush by itself. It takes 3.2
cores to flux's 1.5, and the machine is full, so more sockets add latency only.
In flux, a quarter of the CPU is system calls, the store's code a third,
and encoding the event for the bus and again for the ack 8 %.

**Fan-out is one system call per frame.** 100,000 deliveries/s cost 2.5 cores, 25 µs
each, and half of the profile is `write(2)`. Another 13 % is `context.WithTimeout` for
every frame, and 4 % the second timeout inside the WebSocket library.
The encoding is done once per event and does not show.

**Events leave in another order than they were stored.** `Server.send` publishes after
`Append` returned, each sender on its own, so two sends to a room race. At 100 sends/s
to 1000 subscribers 0.2 % to 9 % of the deliveries opened a gap with one server and 1 % to
18 % with two, more when the machine was busier.
Nothing is lost, but each is a gap to the client. In one extra pass, with a profiler
attached, the server fell behind so far that late events passed the 200 ms: 6,443
reads to fill gaps, 19 % of the server's CPU for them, and delivery at 1.6 s. The
reads that repair a gap come when the server can afford them least.

**The sender waits for the fan-out.** The local bus calls `room.deliver` within the
send, so the ack comes after 1000 queues were filled and with their writers in line for
the CPU: 8.9 ms, against 3.3 ms when the subscribers are on another server.

**Pages are encoding and scanning.** A page (24 KB of JSON) costs 0.8 ms of CPU in
flux and 0.7 ms in PostgreSQL. In flux 31 % is encoding JSON, 26 % reading the rows into
events. With a session it is a quarter slower for the second round trip that looks up `my_reactions`,
also when the page has few reactions.

**Memory of a socket.** Half of the live heap is the two 4 KiB buffers of `net/http`
that the WebSocket keeps, and the queue of 256 slices, 6 KiB, made in
advance. The heap profile was of the last collection and shows 108 MB of the 533; the
rest is stacks of two goroutines per socket and what the collector had not returned.

## What to do, as it was seen then

1, 2, 4 to 7, 9 and half of 8 (the tokens) are done, see above; 3 is not needed any more.

Estimates come from `bench/batch.sh`, which runs the insert on PostgreSQL alone, twice:

| | connections | events in a commit | events/s, two runs |
| --- | ---: | ---: | ---: |
| one room, as it is | 20 | 1 | 667, 667 |
| one room, put together | 1 | 16 | 5524, 6458 |
| one room, put together | 1 | 64 | 8871, 9418 |
| 100 rooms, as it is | 20 | 1 | 4993, 4137 |
| 100 rooms, put together | 8 | 16 | 27693, 20564 |

1. **One writer per room that commits what is waiting together** (`msg/store/append.go`,
   `append` and `insertEvent`; `msg/api/send.go`, `send`). The first send of a room
   starts a commit; those that come meanwhile form the next one. No timer, so a lone
   send waits no longer than now. Expected: a busy room from 800 to several thousand
   a second; one connection per busy room instead of all 20, which ends the 51 ms of
   the others; much less WAL per event. Effort: medium. To mind:
   - `UPDATE rooms SET head_seq = head_seq + n`, and a multi-row insert from arrays.
     `joined`, `mentions`, `files`, `held`, search and `effect` run in the same
     transaction. The simplest cut is to batch plain `m.message` and `m.reaction`
     without any of these, and let the rest go alone through the same queue.
   - A duplicate id fails the whole batch: on `23505` do its members one by one, as now.
     `ON CONFLICT DO NOTHING` would leave holes in the seqs.
   - Several servers still meet at the row, one connection each. That is fine.
   - Bound the batch at 64 or 256 KB, and the queue; past it answer `unavailable`.
2. **Publish in the order of seq** (`msg/api/send.go` `publish`, `msg/api/hub.go`
   `publishEvent`). With 1 the room's writer publishes its batch, in order, and gaps
   within one server end. Do it after answering the senders, which takes the fan-out
   out of the ack. Across servers order needs more; have the SDK wait 100 to 200 ms
   before it fills a gap and say so in the protocol, which costs nothing. Effort: small after 1.
3. **Until 1 is there: keep some connections from sends.** A semaphore of about half of the
   pool around `SendBatch` in `append`. A few lines, and readers no longer wait for a busy
   room; sends of other rooms still do. Not needed after 1.
4. **Fewer system calls on sockets** (`msg/api/ws.go`, `writeAll`). Take all that waits
   in `c.out` and write it with one flush. The library flushes after each message, so it
   takes a buffering `net.Conn` under it, handed over through `Hijack` in `serveWS`. It
   helps only when frames queue up, which is when it matters: rooms with much traffic, slow
   clients. At 100 sends/s spread evenly there is mostly one frame, and no gain. Effort: medium.
5. **No context per frame** (`msg/api/ws.go`, `writeAll`). Set a write deadline on that
   same connection, or have the ping timer look at when the current write began. Up to
   13 to 17 % of the CPU of fan-out. Effort: small.
6. **Keep the first public page for a second** (`msg/api/http.go`, `listEvents`).
   Only without a session, `order=new` or `top`, no cursor: the encoded bytes, by room and query, with
   one reader at a time filling it. The answer says `max-age=2` already, so the limit is
   stated; a redacted message is shown that much longer. A post that is in the news then costs
   a request and no page. With a CDN in front it wins little. Effort: small.
7. **`my_reactions` in the same round trip** (`msg/store/list.go`, `Messages` and
   `addMyReactions`), as a lateral join or a third statement of the batch that repeats
   the page's conditions. Up to a quarter of the cost of a page with a session. Effort: small.
8. **Encode an event once** for the bus, the ack and the HTTP answer
   (`hub.go` `publishEvent`, `ws.go` `encode(ackFrame)`), and keep verified session
   tokens for HTTP: checking the JWT is 17 % of the CPU time of a `POST` outside the kernel (`msg/session`, `Verify`; a small map from
   token to session until it expires.) Together 10 to 20 % of flux's CPU on sends, while
   PostgreSQL is what limits them. Effort: small.
9. **Smaller sockets** (`ws.go`, `serveWS`): grow the queue on demand instead of
   256 slots at once. 6 of 51 KiB. Effort: small, and not urgent.

`synchronous_commit = off`, for the operator to choose and not for flux: in a single run
with the machine as noisy, a busy room did 1554 sends/s instead of 758, many rooms 6692 instead of
4249, one socket 1262 instead of 814. The limit to state is that a crash of PostgreSQL loses what
was acknowledged in about the last 0.6 s, and `head_seq` goes back with it, so that clients
hold events whose seqs are then given to others. That breaks a promise of the protocol,
and 1 gives more without it.

**Prepared statements** are in use already (pgx caches them per connection). A
**larger pool** was not measured. It would not help a busy room, which has one lock.

### Is `events_sender` worth it

Its cost could not be seen in throughput: 4594 sends/s with it and 4615 without (128
senders, a database each, three runs from 3570 to 5795). A send writes 1025 bytes of WAL
with it and 879 without, and the statement takes 0.63 ms instead of 0.57. With 100,000 writers and
a million events, where it touches a page at random, it is a quarter of the WAL
(2.5 to 2.6 KB instead of 2.0, pages after a checkpoint included), and PostgreSQL alone
was no faster without it (4342 and 3835 against 4993 and 4137, which is noise). So: keep
it while everything fits in memory. Not measured is a log larger than memory, where an
index with random places costs reads.

`events_top_score` looks dearer: without it as well, PostgreSQL alone did 23 to 33 % more, in both
runs, put together or not (5596 and 4706 against 4342 and 3835 one by one). It serves `order=top` only, so boards without that pay for
it too. That was tried, [above](#what-did-not-help-and-is-not-there): in flux as a whole it does not show.

## Measuring again

```sh
PROFILE=1 bench/run.sh                                   # everything, about 50 minutes
REPEAT=1 PROFILE=1 bench/run.sh send-ws fanout read-     # the core, in some 8
SERVER_SRC=../other-checkout OUT=/tmp/other bench/run.sh # another version, to compare
bench/batch.sh                                           # PostgreSQL alone
```

With `PROFILE=1` a further pass writes, for each run, the CPU profile, the metrics and
what PostgreSQL ran and waited for into `profile/`. They come from `FLUX_DEBUG_LISTEN`, which the script
sets. The profiles of the suite on `5894acf`, which had no such port, were taken with `perf` from
outside and show no time in the kernel. By hand:
`go tool pprof 'http://127.0.0.1:16491/debug/pprof/profile?seconds=30'`.

To compare two versions, let them take turns, and judge by the CPU of one operation before the rate:

```sh
bench/compare.sh ../before . /tmp/compared send-ws-hot read-messages-auth   # six rounds
```

It ends with a table of medians and ranges, and says what others took of the machine meanwhile.
