# Limits

flux states its limits instead of enforcing them strictly. Each row says what is
checked, by whom, and how far the real number can be from the stated one.

| limit | default | checked | how far off |
| --- | --- | --- | --- |
| life of a session | 1 h | when a call comes and by a timer on a socket | policy and origins are read anew on each call, but roles and names in a user token, and the end of it or its key, are noticed only at renewal, up to 1 h later |
| clocks of sites | 30 s | when a user token is verified | a token is good for 30 s after its `exp` |
| strength of a seed | none | not checked | whoever guesses a seed is that participant; use 128 random bits |
| directory file | read every 5 s | each server on its own | a change is in effect up to 5 s later; turning presence on or off waits until the room has no sockets on a server |
| control plane: a change of a board, key or tenant | asked for every 5 s (`FLUX_DIRECTORY_INTERVAL`) | each server on its own | in effect at the first use after that, which waits for the new settings, 3 s at most. A change that the control plane took over 10 s to commit is not listed, and is in effect up to 5 min later and one call more |
| control plane: something new | the same | the same | an id that was asked about before it existed is "not found" until the next poll, 30 s at most |
| control plane: a tenant closed, a key erased | the same | the same | sessions already open are refused with `not_found` on their next call for a closed tenant, and go on until they end for an erased key. Sockets stay open and hear nothing new, as nobody can write |
| control plane away | 24 h (`FLUX_DIRECTORY_STALE`) | each server | what a server has used before works as it was last known, that long after the last answer; a board, key or tenant it has not used, or all of them after a restart, are `unavailable`. A change made just before the outage may be missed until it is over. Every 5 s one call for each thing in use tries again, and whoever makes it may wait 3 s when it is known to have changed |
| calls to the control plane | 64 at once, 3 s each | each server | more wait within their 3 s, and are `unavailable` then. Each id is asked about once at a time. Ids that are no UUIDs are not asked about |
| what a server remembers of the control plane | 100,000 boards, tenants and keys each; 10,000 ids that do not exist | on insertion | past it one that was read long ago makes room; the ids that do not exist are all forgotten at once |
| rates of boards of a control plane | those of the board there, or the defaults, `120/m:20` and `6000/m:1000` | each server on its own | a change is noticed as any change of a board above. A bucket that is not full keeps when it will be full, so a lower rate may refuse for some moments more |
| staff passes | remembered 1 min; 8 calls at once about unknown ones | each server | whoever sends made-up passes fast can make new ones `unavailable`, but not boards. A pass ends by the control plane's clock, or up to 1 min later. What somebody may do is as it was when the pass was made, 5 min at most. With the control plane away a new pass is `unavailable`; static tokens work |
| `GET /v1/admin/tenants` | | | only tenants with rooms. The control plane lists all |
| room policy | remembered 10 s | each server, on sends and typing | an override made elsewhere is noticed up to 10 s later. A deleted room is noticed at the next send |
| participant row | remembered 1 h | each server, on sends | `last_seen` is up to 1 h behind and more for who only reads, who has no row at all |
| session tokens whose signature was checked | 10,000 remembered | each server, on each call | until they expire, to the second. Past it all are forgotten at once, and each is checked once more. Bans, mutes and roles are not in it and are looked at as above |
| what a server remembers | 100,000 rooms and as many participants | on insertion | past it everything is forgotten at once, and the next sends each cost a lookup or two more |
| sends to one room at the same moment | committed together, 64 or 256 KiB at a time | by each server, in memory | whoever comes while a commit is under way waits for the next one, and nobody waits for company. What the database refuses of one (a resent id, a reaction that is there already) makes the transaction run again in halves: the others are stored all the same, a few ms later. Somebody who resends all the time takes some of the room's speed, not its order |
| sends waiting for a room | 1024 on each server | on arrival | one more is `unavailable` and stores nothing. Each waits as long as it would for the database, 10 s, and leaves without being stored after that. One that is being committed is seen to the end, 10 s more at most, whoever left |
| what a name shows | control characters, those that turn the direction, and names with nothing to see are taken out | when the session is made | look-alike letters and the names of others are not looked for: `kind` and `id` tell people apart |
| sender's name | as written | at the send | events keep the name of their time |
| body, content, key, type, room | 16 KiB, 64 KiB, 64 B, 64 B, 200 B | each call | exact, in bytes of UTF-8. `content` is measured as sent, spaces included |
| time to take an answer | 2 min from the end of the request's header, 1 h for a file from a directory | by a timer on the connection | cut off then, whatever is left. Exports have a minute for each part instead, and sockets a limit of their own |
| nesting of `content` | 100 levels | each send | exact. Deeper is `invalid` |
| request, frame | 256 KiB; 16 KiB for a session | while reading | HTTP answers 413. A socket that gets a longer frame is closed without a `bye` |
| page | 50, at most 200 | each call | more is taken for 200. Pages are not bounded in bytes: 200 events of the largest size are 16 MiB |
| reaction keys on an event | 50 different | before the insert, without a lock | senders at the same moment can each add one more |
| `order=top` | | | scores move between pages, so a message may come twice or not at all. In a thread every reply is read to sort them |
| public reads | cached 2 s | by browsers and CDNs, and for up to 1 s of it by the server | a redacted, hidden or edited message may be served for that much longer, and a new one be missing. The server that takes the redaction in does not do so itself. The server keeps the first page of a room as it was made for somebody without a session, 64 MiB of them at most, and tells caches `max-age=1` with it, so that it is 2 s in all. A proxy that puts its own time in place of `max-age` adds that second |
| CORS preflight | cached 10 min | by browsers | says yes to any origin; the request itself is refused |
| subscriptions | 50 per connection | by the connection | exact. How many connections there are is not limited, only how fast an address opens them |
| frames waiting for a client | 256 | on delivery | those being written count, those in the kernel's and the network's buffers do not. The `bye: slow` itself is lost when the client does not read within 10 s |
| time to say `hello` | 10 s | by a timer | |
| a socket whose peer vanished | ping every 30 s, 10 s to answer | by a timer | counted in `presence` until then, 40 s at most |
| presence | every 10 s | each server counts its own and adds what it heard from others | sockets, not people. 10 s behind, twice that across servers; a server that died, or is cut off from NATS, is counted for 30 s, and a cut off one counts only its own after that |
| stored events waiting to be sent to sockets | about 2000 a room | by each server, in memory | sends to the room wait for them past that. It takes a NATS that does not read, or a server without CPU. A server that is killed loses them, as in the row below; one that is stopped sends them first |
| delivery to sockets | at most once | not checked | an event stored right before a crash of the server that took it in is heard of when the next one shows the gap |
| telling a room that events may have been missed | over 2 s when it has more than 100 sockets | by each server, after the bus was away | sockets are told in 40 parts, and those that are behind read at once, so 10,000 sockets on a server are some 5,000 reads a second for that long. Smaller rooms are told in one go, as fast as 4 heads at a time are read |
| delivery across servers, NATS lost | tried again every 1 to 1.5 s | each server, by its connection | meanwhile a socket hears only what its own server takes in. About 1 s after a server is back, every server reads the heads of all rooms it has sockets for, 4 at a time, and tells the sockets; a room with thousands of others before it waits some seconds more. Until then a quiet room does not show that it is behind |
| noticing that NATS is gone | ping every 10 s, 2 unanswered | each server | at once when the connection is closed, up to 30 s when it just goes silent. Up to 2 s of that a send may hang on a full buffer |
| events waiting within a server | 8192 or 16 MiB a room | on arrival from NATS | more are dropped, and the sockets of the room are told its head about 1 s later. NATS and the publishers do not wait |
| a subscription across servers | in effect when `sub` answers | by a round trip to NATS, 2 s at most | exact with one NATS server. In a NATS cluster the others learn of it a moment later, and an event published there in that moment is missed until the next one |
| bans, mutes, granted roles | remembered 30 s | each server, on sends, subscriptions and new sessions | in effect at once on the server that made the change and on those that hear it over the bus. One that does not hear notices up to 30 s later, and leaves the sockets open until they send a `hello` again: a session's life, 1 h. The end of a ban goes by each server's clock |
| a ban on an anonymous participant | | | whoever makes a new seed is somebody new. With anonymity `session` a ban or a mute lasts as long as the session: asking for another one, without any seed, is enough to be somebody new. Nothing is built against it. Choose `board` or `tenant` where bans should be more than a nuisance |
| what a ban stops | sends, sockets, new sessions | | reading over HTTP goes on until the session ends, and without one on a public board |
| closing sockets of the banned, telling the others (`standing`) | at most once | by looking at every socket of the server | subscribing and connecting wait for that moment. A `standing` that is lost shows with the next refusal. `GET R` right after it may be served by a server that has not heard yet, and say what was |
| closed room, override by staff | | as `room policy` above | servers that hear it over the bus notice at once |
| staff credentials | the directory file | each server, each call | one taken out works up to 5 s longer. Guesses are not counted or slowed down |
| deleting a room | 1 min | | 0.5 s for 300,000 small events on a development machine with everything in memory. Sends to the room wait for it. One that takes over a minute answers `unavailable` and deletes nothing |
| rooms by `order=recent` or `prefix` | | | reads all rooms of the board: 0.2 s for 100,000. Rooms move between pages while they are written to |
| totals of usage | when asked | | reads the row of every room: 0.2 s for a million, all in memory. Over 10 s it answers `unavailable` |
| number of events stored | | from the seqs, on reading | the holes that retention leaves count as events |
| bytes stored | | | what was sent as `body` and `content`. A redaction does not lower it, and rows and indexes take several times as much on disk |
| usage per day | written every 10 s | each server counts what it stored | 10 s behind. A server that is killed forgets its last 10 s; one that loses the database at the wrong moment may count them twice |
| active participants per day | | | those who wrote anything, a reaction included. Exact but for the row above; a seed each is a participant each |
| a sweep and the deletion of a room | | by the lock of the room | one waits for the other. A sweep that meets a room being deleted, and all rooms after it, wait up to the minute it may take |
| recent events of a participant | | | reactions are left out. Those of deleted rooms and past retention are gone |
| staff log | | in the transaction of the change | kept for good, nothing removes old entries |
| stats | | | of the one server that answers; behind a balancer each call may ask another |
| `ref` of a frame | 256 B | each frame | exact |
| `retry_after` of `unavailable` | 1 to 3 s | | a guess, by chance. Nothing is known of when it is over |
| typing | repeat 3 s, idle 5 s, gone after 6 s | by the clients | somebody who vanished is shown as typing for 6 s, and so is a lost `on: false` |
| generation of a room | when it was created, in microseconds | | a room deleted and written again has the same only if the database's clock was set back to that very microsecond. A client that subscribed before the room existed does not know it until it asks |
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
| messages of a room (`messages`) | | counted with each send, redaction and sweep, under the lock of the room | exact, but for what a server of the version before 0003 took in after the first new one had updated the database: those messages are missing from it for good, and nothing counts again. A cache on a public board may add its 2 s |
| rooms of one `counts` | 100 | each call | exact. With long names the URL gets long, and a proxy may refuse it before flux does: many take 8 KB |
| `unread` | | from the seqs, on reading | never less than the unread messages. Reactions, edits, redactions, the reader's own events and what retention or a redaction took out of the middle count as well |
| rooms of a participant | | on each `mine` and `unread` | reads all rooms the participant is in: 4 ms for 400. A position is kept for as long as the room, and nobody can leave a room |
| who is in a room | from the first message or `read` | on sends, remembered 1 h | a reaction does not count. A position that a first message made is at that message, so what came before is not unread |
| `features.room_list` | off | | reads all rooms of the board for `order=recent`: up to 0.2 s for 100,000, and without a session on a public board. Meant for boards with channels, not for one with a room for each post |
| pins of a room | 10 | before the pin, without a lock | those who pin at the same moment can each add one more. `GET R` has all of them in full, so 10 of the largest are 800 KB |
| mentions of a message | 20 | each send | exact, as sent. Nobody looks whether they exist, or may read the room |
| `mention` and `read` frames | at most once | not checked | as delivery to sockets above. Every server hears those of all participants and drops what is not for its sockets, so they do not get cheaper with more servers. What was missed is in `mentions` and `unread`; no `sub` tells of it |
| the end of a server | 10 s (`FLUX_SHUTDOWN_GRACE`), after `FLUX_SHUTDOWN_DELAY` | by itself | sockets are told 2000 a second, and what is left when the time is up is cut off without a `bye`, and then an `ack` of a send under way may be lost, not the event. Webhooks under way are sent again by another server |
| waiting for a lock, in an update of the database | 10 s for each lock | at the start of a server | while it waits, whatever else wants the table waits as well. It fails then, and is tried again when the server is started again. How long the update itself takes once it has the lock is not limited |
| metrics | since the start of the process | each server | of the one that is asked. A socket is in `flux_http_requests_total` only once it is closed |
| update of the database to 0003 | | at the start of the first new server | counts what is there, about a minute for a million events, while nothing can be read or written |
| messages that wait for staff | 20 of a participant in a room, 10,000 on a board | before the insert, without a lock | those who send at the same moment can each add one more. Somebody with many seeds can fill the 10,000, and then nobody's message can wait there: it is refused until staff decide |
| how long a message waits | 30 days | every 10 min, each server | dropped then without a word to anybody. A rejected one is remembered for the rest of its 30 days, and the same id sent after that waits anew |
| what waits on a board that is gone | 1 h after | every 30 s, one of the servers | dropped once the directory has said for an hour, at every look of one server, that the tenant has no such board. A directory that does not answer, or a server that starts, begins the hour anew. A tenant that is closed for longer loses its queue as well. `flux sweep` does not do it |
| approval | | | the message is judged when it is sent: a ban, a policy or a word added later does not stop its approval |
| `moderation` of a room, blocklists | remembered 10 s and 30 s | each server, on sends | in effect at once on the server that made the change and on those that hear it over the bus |
| patterns of a blocklist | 500 of 100 characters, 4 `*` each | when added | exact but for two who add at the same moment. Each message is searched for all: 0.02 ms for 100 bytes and 6 ms for 16 KiB with 500 patterns, on a development machine |
| what a blocklist finds | | on sends of who has no role | parts of words count, so a short pattern hits harmless ones. Spaces, dots and look-alike letters of other scripts between or for the letters are not seen through. Nothing written before a pattern was added is looked at |
| where a blocklist looks | `body`, the strings in `content`, the name of an anonymous participant, the key of a reaction | the same | in `content` words are refused or held but not masked, and may be found in data that nobody reads as text. In names of files a word to be masked holds the message. What is in files and behind links is not looked at |
| links in a message | none, by board | by a pattern: `http(s)://`, `www.` and names in some 30 common domains | bare names in other domains are not seen, and `a.co` in running text may be taken for one. Only `body` is looked at |
| the same message again | none, by board | each server, in memory, 100,000 texts | N servers allow N times as much. A token bucket: `3/m:3` lets a fourth through 20 s after the first. One changed character makes another text, and short ones like "ㅋㅋ" count |
| reports of a participant | 20 an hour, 10 at once, by board | each server, in memory | N times with N servers. They count as sends as well |
| reports that hide a message | none, by board | after each report, without a lock | anonymous participants count, so whoever makes that many seeds hides anything until staff look. Set `reports: users` where that matters. Two reports at the same moment may write two `m.hold`, which does no harm |
| the text of a hidden message | | at each read | who has read it has it. A public page may be served from a cache for 2 s more, and an edit sent at the very moment is told to sockets |
| list of reports | when asked | | reads all open reports of the tenant. Those of messages that retention removed are left out, and gone within 10 min. Dismissed ones are remembered for 30 days, and then the same participant may report again |
| webhooks | 20 a tenant | when added, without a lock | two added at the same moment may make it 21 |
| what a webhook is told of | | after the event is stored, in a statement of its own | a server that is killed between the two, or a database that fails in that moment, loses the notice. The send does not fail for it, and takes about 1 ms longer on boards with a webhook for its kind |
| a delivery | at least once, 5 attempts over some 70 min, 5 s each | by any server | a server killed while it sends has it sent again a minute later. No order. One queued before a message is redacted still has the text |
| deliveries waiting | 2000 a webhook | when queued, without a lock | senders at the same moment can each add one more. Each may have 80 KiB, so 160 MB in the worst case |
| speed of webhooks | 10 at once to one webhook, 64 webhooks at once, on each server | | an endpoint that answers in 50 ms gets some 200 a second. More than 64 slow endpoints at once delay the others by seconds |
| a webhook that fails | off after 6 h of failures | with each failure | counted from the first failure after a success, so with two events 6 h apart that both fail it is off as well |
| outcomes of deliveries | 1 day | every 10 min | the payload is erased as soon as the delivery is over |
| where webhooks go | addresses of the internet | at each connection, after the name is resolved | an address of the operator's own that is public is reached. The text of an error may tell a refused connection from a timeout |
| update of the database to 0004 | | at the start of the first new server | takes no time to speak of, but a server of the version before does not know of hidden messages and shows their text until it is replaced |
| an export | no limit in size or time | 200 rows at a time | no snapshot: what is written or deleted meanwhile may be in it or not. Some 60,000 events a second for a whole tenant on a development machine. One that breaks off, as when the server is shut down, has no line `end` and starts over. A client that takes nothing for a minute is cut off. How many run at once is not limited |
| what an export of a participant has | the rows of the message server | | not the staff log, not what others wrote about them other than where they were mentioned, and not what webhooks were sent |
| an erasure | 20 s for each call | between one event and the next | call it until `done`. Each event is redacted as if by hand, some 500 a second, so a room waits no longer than for any send. Sockets of a busy room that do not keep up get `bye: slow`. Every redacted event adds one to the log |
| writing while being erased | | not checked | what comes in at that moment may be missed, and is there for the next call; so may the row of the participant be, up to 1 h, on a server that did not hear over the bus |
| what an erasure leaves | bans, mutes, grants, the staff log, others' words, `mentions` in others' messages, the id of the last 2 days they were active | | text that waits for a webhook goes out for up to 70 min more. Backups have everything: after restoring one, erase again. `bytes` of a room do not go down |
| a purge of a tenant | 40 s for each call, 5000 rows in a transaction | | some 200,000 events a second. Halfway through, rooms are there with some of their events and wrong counts. Whoever is still writing starts rooms anew; other servers forget what they remember when they hear over the bus, and do not hear of `flux purge`: up to 10 s for rooms, 30 s for bans, blocklists and webhooks, 1 h for who is known |
| what a purge finds | every table with a column `tenant`, and what hangs on rooms and webhooks | | it empties the database, not the directory or the backups. Of a file one row stays, with its tenant and no name, until a server that has the store removed the bytes: 10,000 every 30 s for each server, never when no server has `FLUX_FILES` |
| links to files in an export | as in any read | | on a board that is not public they are good for half an hour at least, counted from the line and not from the end. An export that takes longer has links that expired |
| update of the database to 0007 | | at the start of the first new server | four indexes, about a second for a million events, while nothing can be written |
| size of a file | 10 MiB, by board | when it is asked for, and by the store on the upload | exact: the size is part of what is signed. A store that ignores a signed `Content-Length` takes any, and the message is refused then, but the bytes are there for a day |
| type of a file | by board | when it is asked for | what the sender says. Nobody looks into the file |
| files of a message | 10, by board | each send | exact |
| uploads asked for | 300 an hour, 40 at once, of a participant on a board | each server, in memory | N times with N servers; somebody with a new seed is a new participant |
| uploads that no message carries | 50 of a participant on a board | before the insert, without a lock | those asked for at the same moment can each add one more. They count from the asking, uploaded or not, until a day later |
| files stored in all | no limit | | usage tells. `max_bytes` of the retention does not count them |
| an upload link | 15 min | by the store | an upload that began before goes on. **Until then a bucket takes the bytes again**: the sender can replace a file by another of the same size, after it was sent or approved as well. With a directory that ends with the message |
| a link to a file | half an hour to an hour (`FLUX_FILES_TTL`), forever on a public board | by the server's clock | good for whoever has it, a banned reader included. The redirection to a bucket is good for up to 15 min more, whatever becomes of the message, or until the bytes are removed |
| a file that was removed, or hidden | links stop at once | on each download | browsers keep what they loaded for an hour, and on public boards a CDN may as well; a redirection for 5 min |
| removing the bytes | every 30 s, 10,000 files a turn | each server | later when there are more, or when the store is away: tried again every 5 min. One removed within 20 min of its asking is removed a second time, since it could be uploaded again until then |
| uploads never sent | 1 day | the same | removed that much later, never earlier |
| bytes without a message | not looked for | | only from uploads that ended after their file was removed, a restored database, or a store no longer used. [files.md](files.md) says how to find them |
| `width` and `height` of an image | | on upload to a directory; never with a bucket | what the sender said, up to 100,000. A photo that has to be turned is the wrong way round when the sender said nothing |
| files in usage | when asked | | the sizes asked for, of files that messages carry, those that wait for staff included. Reads an index over all files of the tenant |
| the same file in two messages sent at once | | on the send | refused for one of them, but where both wait for staff: then it goes with the first that does |
| update of the database to 0006 | | at the start of the first new server | takes no time to speak of. A server of the version before does not know of files, and answers messages without them |
| `features.search` | off | | about doubles what a message takes on disk, and lets who reads the board learn the names of its rooms. [search.md](search.md) has the numbers |
| a query | 100 characters, 10 words | each search | exact, counted after normalization |
| what of a message is searched | 4,000 characters of `body`, and the names of files | on sends and edits | the rest is not found, and nobody is told |
| time of a search | 1 s for each of its statements, 4 rounds of them | by the database | `unavailable` then, or a short page with a `next` when some were found. A search takes 2 or 3 s at most. It hits common syllables over some millions of messages first |
| searches at once | a quarter of the database connections | each server | one more waits for a second and is `unavailable` then |
| searches of a participant, or of an address without a session | 60 a minute, 20 at once | each server, in memory | N times with N servers. A new seed is a new participant. Staff have none |
| a page of a search | | | may be short or empty and have a `next`: most often with words whose pairs of letters are common |
| search turned on | noticed at the first call about the board | each server, remembered 10 s | what is sent within the first 10 s may be missing until old messages are filled in, a minute later or more |
| filling in old messages | one board at a time, half of the time | by one server at a time, every 30 s | some 1500 messages a second, so 3 hours for 16 million, and a large board holds up the others. A room takes no sends for a batch of 200, some 0.1 s |
| search turned off | noticed every 30 s | by one server | searches are refused at once; the index is erased 5000 messages at a time. A server that still has the old settings may turn it on again for that long, and it starts over |
| the index of a board that is not in the directory | kept | | as its rooms are; it goes with them |
| merging the search index | once 512 kB wait | on a send | that send and its room wait 15 to 50 ms, one in 1000 |
| update of the database to 0005 | | at the start of the first new server | takes no time. A server of the version before does not index what it is sent, nor erase what is redacted there: turn search on when all are new |
| SDK: pages that a search list reads | 5 empty ones for each call | in the browser | it stops then with nothing new and more to come (`hasMore`), and asks for the next five when told to |
| `<flux-chat>`: how far it goes back to a message | 20 pages of 50, some 1000 events | when a found or quoted message is pressed | further back it says that the message is too far away. Reactions and edits are events as well, so it may be far fewer messages |
| SDK: an upload that broke off | | on `retry` | starts from zero. The bytes that went are not used |
| `<flux-chat>`: messages on the page | 10,000 events, then the oldest tenth goes | with each event | all that are loaded are drawn, those out of sight too. It should become slow after some thousands; not measured |
| the tags: browsers | those with `light-dark()`: Chrome 123, Firefox 120, Safari 17.5 | not checked | colours are missing in older ones. Tried in Chromium only |
| SDK: a mute made, or a role given, between the first read of a room and the opening of the socket | | not checked | not shown until the room is read again or a write is refused. The server refuses the write in any case |
