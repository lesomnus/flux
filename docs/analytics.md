# Analytics

How much is written on a board, by how many people, where, when, and what staff had to do about
it: by day, for a board, a tenant and the whole deployment. The [console](console.md) shows it
under Analytics, and [section 9 of the protocol](protocol.md#analytics) has the calls.

They are counts for looking at, not for billing: bills are made from the
[usage](protocol.md#usage), which is counted with each send.

## How it is counted

No send writes a counter for it. Every minute one of the servers goes around the rooms,
reads what came to each log since the last time, and adds it to the row of its day. It
remembers for each room how far it got, in the same transaction, so it can be stopped at any
moment and nothing is counted twice. What waits for staff, what is reported and what staff decide
is counted the same way from their tables.

- It costs one read of each event, a while after it was written, and a look at the row of every room a
  minute. The one that counts rests for as long as it works.
- **What retention removes before it is counted is missed.** A room is swept once it is over its
  limit, every 30 s at the soonest, and counted every minute, so it takes a room that overflows within
  a minute. `flux_rollup_missed_total` says whether it happens.
- After an update from a version without analytics the servers count what is there by themselves,
  up to 400 days back. To have it at once:

  ```sh
  flux rollup          # -database-url, or FLUX_DATABASE_URL
  ```

  It waits for its turn, does one round without resting, and says how many events it counted. Run it
  again whenever you like: it goes on from where counting is.
- With `FLUX_ROLLUP_INTERVAL=0` on the servers cron can run it instead. Then nobody counts sockets.

## What the numbers are

| number | |
| --- | --- |
| messages | sent, replies among them, those removed since as well. One that waited counts on the day it was approved |
| polls, votes | polls are messages; a vote is not, and one that was changed counts twice |
| replies, reactions | as sent. A reaction that was taken back still counts |
| people | who wrote a message that day: users your site vouched for, and anonymous ones. A visitor who makes a new identity is somebody new, so on a board with an identity for each session it is about sessions |
| new people | of those, who was never seen before |
| waited, approved, rejected | messages held for staff, by the day they came, without those of a shadow ban; decisions by the day they were made |
| reported, dismissed | reports made; messages whose reports staff set aside |
| removed, taken back | messages redacted by staff or a moderator; by who wrote them, or as they were erased |
| connections at once | the most sockets at the beginning of any minute of the day. **It is a sample**, and counts sockets: somebody with two tabs is two |
| when people write | messages by the hour and the day of the week |

- **Days and hours are of UTC**, whatever the zone of the reader or of the board: nothing on a board
  says its zone. Midnight UTC is 9 in the morning in Seoul.
- People of several days cannot be added up: who writes daily is in each. The console shows them as
  a line of days, and never as a sum.
- Searches are not counted by board. How many a server had is in `flux_searches_total`.

## Private rooms and conversations

- **A room for members** ([private-rooms.md](private-rooms.md)) is like any: it is in the totals and, by name, among the
  busiest rooms. Staff can read it anyway.
- **A conversation is in the totals only.** Its messages, reactions, files and people count, by board and by
  tenant. It is never among the busiest rooms, and what somebody wrote in conversations does not
  count in the list of who wrote the most: who writes nowhere else is not in it. This does not depend on `direct.staff`.
- So the messages of the lists may add up to less than the total. On a board where nobody but two people writes, the
  totals are theirs, and nothing here hides that.

## Whose names are in it

The lists of who wrote the most have users of the site only, with the id that the site gave
them. Anonymous people are counted and never listed. To tell people apart, flux keeps who wrote on a day,
as an id, until nothing new came for that day for a day; then only the 50 users who wrote the most are
left, for 400 days. Erasing a participant takes them out of the lists at once; the counts stay.

Moderators see all of it, as they see who wrote what in any case.

[limits.md](limits.md) has a row, beginning with "analytics", for how far off each can be.
