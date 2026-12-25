# Searching messages

What readers and staff find when they search, and what it costs to have it. For the
people who run a site; the calls are in the [protocol](protocol.md#search), and how far
each number can be off is in [limits.md](limits.md).

## Turning it on

Search is off unless a board asks for it, in the
[directory file](msg.md#the-directory-file):

```yaml
boards:
  - id: acme-blog
    features: { search: true }
```

- From then on, whoever may read the board may search it, and one room or all of them.
  On a board with `public_read` that is everybody. **Rooms are not secret on it**: a
  search of the board tells the names of rooms, also where `room_list` is off.
- It begins with the first call about the board after the change. New messages are found
  at once. Those that were there before are added in the background, the first of them
  after a minute, some 1500 a second on a development machine; `complete` in the answers
  is `false` until then.
- Turned off, search stops at once and what it kept is erased within minutes. Turned on
  again, it is made anew.

Staff search all boards of their tenant that have it, and may ask for one participant.

## What it finds

- **Pieces of words.** `의자` finds `회의실의자를`, whatever particle follows. It also means
  that `art` finds `party`.
- One syllable is enough: `의` finds all that has it anywhere. A word with fewer letters
  finds more, and the newest come first.
- All words of the query, in any order. `"in quotes"` they have to follow each other.
- Upper and lower case, full and half width, and Hangul typed in one piece or in jamo are
  the same. Invisible characters are skipped.
- The text of a message as it is now, not as it was before an edit, and the names of the
  files it carries.

## What it does not find

- **Nothing is ranked.** The newest is first, however well an older one fits.
- **No other spelling, and no other form.** `회의싷` does not find `회의실`, `옮기다` does not
  find `옮겼어요`, and `meetings` does not find `meeting`: search for the shorter piece.
- No synonyms, no `or`, no `not`, and no placeholder like `*`.
- A half-typed syllable: `의ㅈ` finds nothing until it is `의자`.
- What is past the first 4,000 characters of a message.
- `content`, the data that your site sends along, what is in files, and names of people.
  Staff look up what somebody wrote with `participant`.
- Messages that wait for staff, that reports have hidden, that were redacted, and that
  retention removed. Nobody finds those, staff neither. What was redacted is erased from
  the index in the same moment.

## What it costs

Measured with a million made-up messages, Korean and English, 32 characters and 70 bytes
on average, on a development machine (arm64, 8 cores, PostgreSQL 17):

| | |
| --- | --- |
| disk for each message | 460 bytes, about as much again as the message itself takes with its indexes. Some 10 bytes for each character more |
| time for each send | 0.2 ms more on 1.2 ms. About one in 1000 waits 15 to 50 ms, when the index is merged, and so does its room |
| a search of a room or a board | 3 to 50 ms, 100 ms for a phrase of common words |
| over a tenant without a board | 2 ms for a rare word, 400 ms for a common syllable |
| one participant over a tenant | under 10 ms for somebody with 200 messages |

A board without search pays nothing on its sends but a look at what is in memory, and one
small read every 10 s on each server.

A search is stopped after a second and answered `unavailable`. That is what to expect of a
common syllable over a tenant with several millions of messages. Of the database
connections of a server, a quarter at most search at the same time. Each participant, or
address without a session, may search 60 times a minute, 20 at once (`FLUX_RATE_SEARCHES`).

## Filling it in by hand

```sh
flux reindex                     # what is not filled in yet, without pauses
flux reindex -board acme-blog    # all of a board again
```

take `-database-url` and the `-directory...` flags of `flux serve`, or their variables. It
is not needed in normal use: the servers do it, resting as long as they work. A board
that has had search for less than a minute is left to them.

## How it works, and why so

Each message is cut into pairs of neighbouring characters: `회의실의자` is `회의`, `의실`,
`실의`, `의자`, and `자` at the end. They are in a table of their own, `search_messages`, with
an index (GIN) over them, along with a mark for the board and one for the room, so that
nothing outside of those is read. The text itself has the last word on each hit. The latest
2,000 messages are looked at one by one before the index is asked, since a common word
fills a page from them, and a rare one is quick to find in the index.

The other ways that PostgreSQL has by itself, with 400,000 of the same messages:

| | index for each message | |
| --- | --- | --- |
| words as they are (`simple`) | 53 bytes | finds 983 of the 39,666 messages with `의자`: only where it stands alone |
| groups of three (`pg_trgm`) | 126 bytes | cannot look up two syllables: it reads everything, 1.1 s. Finds no Korean at all in a database with the locale `C` |
| **pairs** | 90 bytes | |

Pairs in numbers instead of text would save another 100 bytes a message, but could not
look up one syllable. Merging the index with every send, and not now and then, was four
times as slow. Nothing is needed but PostgreSQL: no extension and no other service. One
could take its place behind `Searcher` in `msg/api/search.go`.
