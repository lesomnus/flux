# Moving in

`flux import` takes the comments of another system and writes them into rooms, with the
times and the names they had. It is in the same binary as the server, runs wherever the
export is, and needs no database: it speaks to the [administration
API](protocol.md#moving-in) with a staff token of the role `admin`.

```sh
export FLUX_URL=https://flux.example.com FLUX_TOKEN=...
flux import disqus -board blog -file chairs-2024.xml.gz -dry-run   # reads, counts, sends nothing
flux import disqus -board blog -file chairs-2024.xml.gz
```

`go run ./cmd/flux import` does it from a checkout, and so does the image:
`docker run --rm -i -e FLUX_URL -e FLUX_TOKEN flux import disqus -board blog < chairs.xml`.
The token is one of `staff` in the directory file, or a pass of the control plane. One with
`boards` has to have the board, or each room is `not_found`. A pass
ends after 5 minutes; when it does, run the same again with another, and it goes on.

| source | what it reads |
| --- | --- |
| [`disqus`](#disqus) | the XML of Community > Export |
| [`wordpress`](#wordpress) | the WXR of Tools > Export |
| [`giscus`](#giscus-and-utterances) | GitHub Discussions, over the API |
| [`utterances`](#giscus-and-utterances) | GitHub issues, over the API |
| [`remark42`](#remark42) | a backup |
| [`commento`](#commento) | the export of Commento and Commento++ |
| [`csv`, `json`](#a-table-of-your-own) | a table, with names for its columns; [Isso](#isso) goes this way |
| [`flux`](#another-flux) | `flux export`, or `POST T/export` |

## Before you start

- **Import first, then put the tags on the page.** History goes after what is in a room, never
  in front of it. A room that somebody wrote to refuses what is older, and the command says which.
- **Look at the board's retention.** A board with a `max_age` removes imports older than it at the
  next sweep, within minutes. The command warns after it wrote them; raise the limit before.
- Nobody is told: no webhooks, no mentions, no held messages. Who watches a room sees the import
  when they load the page again.

## Pages and rooms

The room is made of the page that the source names. `-room` is a template, `{path}` if it is not
given, which has to come to the same as `room` on your pages:

| | of `https://example.com/2019/05/oak-chair/?x=1` |
| --- | --- |
| `{path}` | `2019/05/oak-chair`, without the slashes around it |
| `{slug}` | `oak-chair`, the last part of the path, without `.html` |
| `{host}` | `example.com` |
| `{url}` | all of it |
| `{id}` | the source's own: the identifier at Disqus, the post at WordPress, the number at GitHub |
| `{title}` | the title of the page |

`-room 'post:{id}'` puts something around it. For pages that moved, or have no path such as
`/?p=77` or the front page, `-map rooms.csv` names rooms by the URL, the path or the id:

```csv
https://example.com/?p=77,2018/03/first-post
/old/address/,2019/05/oak-chair
```

Pages that come to the same room are put together there, by time. `-dry-run` shows which page goes
where, and which has no room and why.

## Authors

Those who wrote elsewhere are anonymous here, one for each author of the source, under the name
they had. Nobody can become them, so nobody edits or deletes their old comments but your staff.

For those who have an account on your site, `-users users.csv` says which: their id, username or
e-mail address at the source, then the `sub` that your backend signs. Their comments are theirs then.

```csv
ada@example.org,42
grace,43
```

**No e-mail address, IP address or link of an author is sent to flux**, not in the ids either.

## What comes along

Texts, times, names, and replies, whatever the depth: flux has one level, so a reply to a reply is in
the thread of the first comment and names the one it answers. HTML becomes text with its links
written out, and Markdown stays as it was typed. A board reads all of it as
[its markup](content.md#the-markup) unless it has `format: plain`, so a `*` in an old text may become italic.

What was deleted, spam or not approved is left out and counted. When something that is kept
answers it, it stays as a removed message, without its text and name.

Votes, pictures, files and pinned comments stay behind, as do the texts from before an edit: of
that it is only told that there was one. Texts over 16 KiB are cut.

## Again

Every event has an id that is made of the source and its id there, so a run that was cut off is run
once more and skips what is there. It does not follow changes: a comment that was edited or removed
at the source in between stays as it was, and one that is new there but
**older** than the last imported one, such as one approved late, is refused, and what is new after it. For another attempt from
nothing, delete the room. Two sites with the same kind of source that go into the same rooms need a
`-source` each, any word that stays the same, to tell their ids apart.

## Disqus

Admin > Community > Export sends a link by mail. The file can stay packed.

```sh
flux import disqus -board blog -file chairs-2024-05-01T10_00_00-all.xml.gz -users users.csv
```

```
2 comments (1 of them replies) and 0 reactions in 1 rooms
from 2019-05-01 to 2019-05-01
2 authors, 1 of them users of the site
1 are kept without text and author, for the replies below them
left out: 1 deleted
left out: 1 of a page without a room
left out: 1 spam
no room for "https://chairs.example/?p=77": its URL has no path
[1/1] 2019/05/oak-chair: 3 events written
```

Authors are by username; guests by their name. Disqus kept a thread for each address that a page
was ever opened with, so expect some that differ in a `?utm_source` or in `http`: `{path}` puts them
together. If your pages gave Disqus an identifier, `-room '{id}'` uses that.

## WordPress

Tools > Export, all content or posts. WooCommerce reviews, pingbacks and what other plugins keep
as comments are left out. Users of WordPress are by their number, others by e-mail address.

```sh
flux import wordpress -board blog -file chairs.WordPress.2024-05-01.xml -room '{path}'
```

## giscus and utterances

The token needs to read the repository and no more: a fine-grained one with *Discussions*, or
*Issues*, read-only. It goes to GitHub alone.

```sh
export GITHUB_TOKEN=...
flux import giscus     -board blog -repo chairs/site -category Announcements
flux import utterances -board blog -repo chairs/site -label comments
```

Only what the widget made is read, which its bot started. `-all` takes discussions and issues that
people started, too, as the first ones of utterances were; their opening text is not a comment and
stays behind. The page is the link that both widgets put into that text; without one, use
`-room '{title}'`, which is what the widget was told to look for. Reactions come along, up to 100 on
a comment. Authors are by login. `-github-api` is for GitHub Enterprise.

GitHub lets a token ask 5000 points an hour, and this uses about 3 for 30 comments. When it says no,
nothing was written yet: wait, and run it again.

## Remark42

```sh
docker exec remark42 backup -s chairs     # writes backup-chairs-20240501.gz
flux import remark42 -board blog -file backup-chairs-20240501.gz
```

Authors are by the id Remark42 has, such as `github_...`.

## Commento

Dashboard > Settings > Export sends the file. It is JSON, packed. Authors are by e-mail address
for `-users`.

```sh
flux import commento -board blog -file chairs.example.json.gz
```

## A table of your own

A CSV with a line of names, or JSON: an array of objects, or an object a line. `-fields` says what
your columns are called; those not named are looked for under their own name:

| field | |
| --- | --- |
| `time` | needed. `2019-05-01T10:00:00Z`, the same without a zone for UTC, or seconds or milliseconds since 1970 |
| `text` or `html` | needed. `html` is turned into text |
| `page` or `page_id` | needed. The URL or the path, or an id for `{id}` |
| `id`, `parent` | what `parent` names is an `id` on the same page. A row without an `id` is known by its time, author and text |
| `author`, `author_id`, `email` | the name, and what tells two of the same name apart |
| `edited`, `title` | |
| `status` | `approved`, `pending`, `spam` or `deleted`, or what WordPress and Isso say. None is approved |

```sh
flux import csv -board blog -file comments.csv \
  -fields 'id=nr,parent=answers,page=where,time=when,author=who,author_id=uid,text=message'
flux import json -board blog -file comments.json -fields 'author=user.name,author_id=user.id'
```

Discussions with reactions, edits and more: write the [lines](protocol.md#moving-in) and send them
with [`room.import()`](../sdk/README.md#moving-in).

### Isso

Its database is SQLite, and `sqlite3` makes the table:

```sh
sqlite3 -json comments.db "SELECT c.id, c.parent, t.uri AS page, t.title, c.created AS time, c.modified AS edited,
  c.author, c.email, c.text, c.mode AS status FROM comments c JOIN threads t ON t.id = c.tid" > isso.json
flux import json -board blog -file isso.json
```

## Another flux

```sh
FLUX_DATABASE_URL=... flux export -tenant acme > acme.ndjson      # there
flux import flux -board blog -file acme.ndjson -dry-run           # here
flux import flux -board blog -file acme.ndjson
```

It moves the rooms of one board; `-from-board` names it when it is called something else in the
export. Messages, replies, reactions, edits, pins, what staff hid, removed messages and the rooms'
own settings arrive as they were, with the ids they had. Users are the same users. Anonymous ones
keep their id: their browser is recognised only if the tenant here has the same id and `secret`.

Rooms for members arrive as such, with their title and members, and conversations as those of the same
people, when the board here has direct messages; otherwise, or when one of the people is gone, as a room
for members under the name it had. Where members read from when they joined, those who came later read
from the end of the import. A board whose rooms are all for members has to be so here before.

Not carried: blocks, bans, roles, filters and webhooks, messages that wait for approval, read positions,
reports, votes, whose polls become messages with the options in them, custom emoji, previews, and files, whose names stand in where a message was nothing else. The command counts the
lines it passes over. An export that was cut short is imported as far as it goes, with an error.

## Not supported

- **Hyvor Talk, Cusdis, FastComments, Coral, Facebook comments**: their formats are not documented
  well enough to be sure of, or there is no export. Where one gives a CSV or JSON, the table above
  takes it.
- **An Isso database** read directly, and **WordPress over its API**.
- Sources are read into memory as a whole. An export of another flux is read a room at a time.
