# Limits

flux states its limits instead of enforcing them strictly. Each row says what is
checked, by whom, and how far the real number can be from the stated one.

| limit | default | checked | how far off |
| --- | --- | --- | --- |
| life of a session | 1 h | when a call comes and by a timer on a socket | policy and origins are read anew on each call, but roles, names and the end of a user token or key are noticed only at renewal, up to 1 h later |
| clocks of sites | 30 s | when a user token is verified | a token is good for 30 s after its `exp` |
| strength of a seed | none | not checked | whoever guesses a seed is that participant; use 128 random bits |
| directory file | read every 5 s | each server on its own | a change is in effect up to 5 s later; turning presence on or off waits until the room has no sockets on a server |
| room policy | remembered 10 s | each server, on sends and typing | an override made elsewhere is noticed up to 10 s later. A deleted room is noticed at the next send |
| participant row | remembered 1 h | each server, on sends | `last_seen` is up to 1 h behind and more for who only reads, who has no row at all |
| what a server remembers | 100,000 rooms and as many participants | on insertion | past it everything is forgotten at once, and the next sends each cost a lookup or two more |
| sender's name | as written | at the send | events keep the name of their time |
| body, content, key, type, room | 16 KiB, 64 KiB, 64 B, 64 B, 200 B | each call | exact, in bytes of UTF-8. `content` is measured as sent, spaces included |
| request, frame | 256 KiB; 16 KiB for a session | while reading | HTTP answers 413. A socket that gets a longer frame is closed without a `bye` |
| page | 50, at most 200 | each call | more is taken for 200. Pages are not bounded in bytes: 200 events of the largest size are 16 MiB |
| reaction keys on an event | 50 different | before the insert, without a lock | senders at the same moment can each add one more |
| `order=top` | | | scores move between pages, so a message may come twice or not at all. In a thread every reply is read to sort them |
| public reads | cached 2 s | by browsers and CDNs | a redacted message may be served for that much longer |
| CORS preflight | cached 10 min | by browsers | says yes to any origin; the request itself is refused |
| subscriptions | 50 per connection | by the connection | exact. How many connections there are is not limited, only how fast an address opens them |
| frames waiting for a client | 256 | on delivery | those in the kernel's and the network's buffers are not counted. The `bye: slow` itself is lost when the client does not read within 10 s |
| time to say `hello` | 10 s | by a timer | |
| a socket whose peer vanished | ping every 30 s, 10 s to answer | by a timer | counted in `presence` until then, 40 s at most |
| presence | every 10 s | each server counts its own and adds what it heard from others | sockets, not people. 10 s behind, twice that across servers; a server that died, or is cut off from NATS, is counted for 30 s, and a cut off one counts only its own after that |
| delivery to sockets | at most once | not checked | an event stored right before a crash of the server that took it in is heard of when the next one shows the gap |
| delivery across servers, NATS lost | tried again every 1 to 1.5 s | each server, by its connection | meanwhile a socket hears only what its own server takes in. About 1 s after a server is back, every server reads the heads of all rooms it has sockets for, 4 at a time, and tells the sockets; a room with thousands of others before it waits some seconds more. Until then a quiet room does not show that it is behind |
| noticing that NATS is gone | ping every 10 s, 2 unanswered | each server | at once when the connection is closed, up to 30 s when it just goes silent. Up to 2 s of that a send may hang on a full buffer |
| events waiting within a server | 8192 or 16 MiB a room | on arrival from NATS | more are dropped, and the sockets of the room are told its head about 1 s later. NATS and the publishers do not wait |
| a subscription across servers | in effect when `sub` answers | by a round trip to NATS, 2 s at most | exact with one NATS server. In a NATS cluster the others learn of it a moment later, and an event published there in that moment is missed until the next one |
| `ref` of a frame | 256 B | each frame | exact |
| events of a participant | 120 a minute, 20 at once, by board | each server, on sends, in memory | N servers allow N times as much. Counted per board, and somebody with a new seed, or any new session where anonymity is `session`, is a new participant: only the rates of the room and of the address hold them back. Resending the same id and sends refused later count too |
| events of a room | 6000 a minute, 1000 at once, by board | the same | N times with N servers. Redactions are not counted. One flooder can use up a room's rate for everybody |
| sessions opened | 300 a minute, 100 at once, per address | each server, in memory | N times with N servers. People behind one NAT share it; an IPv6 /64 is one address. Behind a proxy it is everybody together until `FLUX_CLIENT_IP_HEADER` is set |
| sockets opened | 300 a minute, 100 at once, per address | the same | the same. A renewing `hello` is not counted |
| typing signals | 2 a second, 10 at once, per connection | by the connection | exact for a connection; a participant may have many |
| burst | the second number of a rate | | in its first minute a full bucket lets through the rate and the burst together: 140 for 120/m:20 |
| what a rate limiter remembers | 100,000 keys each | when a new key comes | full buckets are forgotten without loss, at most once a minute. When 100,000 are in use at once all are forgotten, and everybody has a new burst. A restart does the same |
| reads | no limit | | leave them to the proxy or the CDN |
| retention | none, by board | by one server at a time, 5000 rooms every 30 s in a circle | a room is over its limit until its next visit: rooms / 5000 x 30 s, longer when sweeps take longer than that, plus what is written meanwhile. A visit removes some 100,000 events at most, so a room that takes more than 3000 a second for long is never within its limits |
| `max_age` | none | on a visit, by the database's clock | removed that much later, never earlier |
| `max_events` | none | on a visit, by seq | counts events of every type. Reactions that went with their messages leave holes, which count as well, so fewer may be left |
| `max_bytes` | none | on a visit, by the sizes as sent | without rows and indexes, a few hundred bytes each: a room of reactions is 0 bytes. An event larger than the limit does not survive a visit |
| what a removed message leaves | | on a visit | reactions and edits go with it. Replies, redactions, taken-back reactions, custom events, and a reaction or an edit sent at the very moment stay until they are the oldest |
| a sweep's transaction | about 1000 events | before removing | the reactions to one message and its edits go at once, however many. The room takes no sends meanwhile |
| idempotency of an event id | as long as the event is kept | on the send | the same id sent after the sweep is a new event |
