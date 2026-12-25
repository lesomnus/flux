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
| subscriptions | 50 per connection | by the connection | exact. The number of connections is not limited |
| frames waiting for a client | 256 | on delivery | those in the kernel's and the network's buffers are not counted. The `bye: slow` itself is lost when the client does not read within 10 s |
| time to say `hello` | 10 s | by a timer | |
| a socket whose peer vanished | ping every 30 s, 10 s to answer | by a timer | counted in `presence` until then, 40 s at most |
| presence | every 10 s | each server counts its own and adds what it heard from others | sockets, not people. 10 s behind, twice that across servers; a server that died, or is cut off from NATS, is counted for 30 s, and a cut off one counts only its own after that |
| delivery to sockets | at most once | not checked | an event stored right before a crash of the server that took it in is heard of when the next one shows the gap |
| delivery across servers, NATS lost | tried again every 1 to 1.5 s | each server, by its connection | meanwhile a socket hears only what its own server takes in. About 1 s after a server is back, every server reads the heads of all rooms it has sockets for, 4 at a time, and tells the sockets; a room with thousands of others before it waits some seconds more. Until then a quiet room does not show that it is behind |
| noticing that NATS is gone | ping every 10 s, 2 unanswered | each server | at once when the connection is closed, up to 30 s when it just goes silent. Up to 2 s of that a send may hang on a full buffer |
| events waiting within a server | 8192 or 16 MiB a room | on arrival from NATS | more are dropped, and the sockets of the room are told its head about 1 s later. NATS and the publishers do not wait |
| a subscription across servers | in effect when `sub` answers | by a round trip to NATS, 2 s at most | exact with one NATS server. In a NATS cluster the others learn of it a moment later, and an event published there in that moment is missed until the next one |
| rate of requests | none yet | | |
| retention | none yet | | a board's `retention` is read and not applied |
