# What messages may have in them

Formatting, previews of links, polls, emoji, messages of the site and messages that end. The
wire format is in the [protocol](protocol.md#richer-messages); here is what the settings of a
board do, how to show it all, and what it costs. flux renders nothing: it stores what was sent,
and `@lesomnus/flux-content` in [`sdk/packages/content`](../sdk/packages/content) makes HTML of it.
The tags `<flux-comments>` and `<flux-chat>` show all of it, and [the SDK](../sdk/README.md#more-than-text) has calls and hooks.

Bodies are Markdown unless the board says `format: plain`. The rest is off until the board says otherwise, but for emoji, `silent`, `expires_in` and
messages of the site, which nobody gets who does not ask. The settings are `render` of a board, in
[the directory file](msg.md#the-directory-file), or in the answer of a control plane.

**`render` was `content` before v0.1.0**, which was also the name of something else: the `content` of a message, the
site's own data, which keeps its name. What takes the old name until v0.2.0, and what does not, is in
[operations.md](operations.md#renamed-in-v010-content-of-a-board-is-render).

## The markup

`format: markdown` tells clients that bodies are in the markup below. It is the default: a board whose `format` is
left out or empty has it. The server does not look, but to leave links in code and spoilers without
previews, and the marks out of notifications. `format: plain` is for bodies that show as they were typed. A
change of it changes how old messages show.

**It was `plain` before.** A board that never set a format goes over to Markdown with the update of the
server, and its old messages are read as markup from then on: a `*word*` becomes italic, a line that begins with
`- ` a list. The text of its notifications has no marks any more. To keep it as it was, set
`format: plain` before the update. Nothing stored changes, so it can be set later as well. Images by URL stay off.
Boards of [the control plane](control.md) stay as they are: until then it wrote `plain` into each that said nothing.
Choose Markdown in the console for those. Only one from before there were these settings has none, and goes over.

It is a small part of Markdown with no HTML in it: `<b>` is the text `<b>`. Any text is
good, and what does not match is text as it stands.

```
body       = block *( newline block )           ; a blank line ends a paragraph
block      = code / quote / list / paragraph
code       = "```" [ lang ] newline *line "```" ; or to the end of the text. lang: 32 of A-Z a-z 0-9 _ + # . -
quote      = 1*( ">" [ " " ] line )             ; blocks inside
list       = 1*( ( "-" / "*" / "+" / 1*3digit ( "." / ")" ) ) space line *( 2*space line ) )
                                                ; blocks inside. After a line of text a numbered one begins with 1
paragraph  = 1*line                             ; a line break is one

inline     = "**" inline "**"                   ; bold
           / "*" inline "*" / "_" inline "_"    ; italic; "_" not within a word
           / "~~" inline "~~"                   ; strikethrough
           / "||" inline "||"                   ; spoiler
           / "`" text "`" / "```" text "```"    ; code, on one line, with nothing read in it
           / "[" inline "](" url ")"            ; link: http, https or mailto
           / "![" text "](" url ")"             ; image: https, where the board has images: true
           / url                                ; http:// or https://, without the punctuation after it
           / ":" name ":"                       ; emoji: 2 to 32 of a-z 0-9 _
           / "<@" participant ">"               ; the name of a participant
           / "\" punctuation                    ; that character
           / text
```

- An opening mark has no space after it, and a closing one none before it. No mark is within itself.
- Quotes and lists go 4 deep together. What is deeper is text.
- There are no headings, tables, footnotes or HTML entities.
- Notifications have a text without its marks, and `▒▒▒` for a spoiler. flux makes that itself (`msg/markup`).
- `![text](url)` is a `!` and a link to it, unless the board has `images: true`.
- On a `plain` board only `url`, `:name:` and `<@...>` are looked for.
- An image by URL is loaded by every reader from wherever the writer said, who learns their
  addresses. That is why `images` is off; [files](files.md) do not have that.

## Previews

`previews: 3` has the server look at the first three links of each message.

1. A send with a link in it adds a row to `preview_jobs`, and is answered without waiting.
2. Some server takes it, within a second (`FOR UPDATE SKIP LOCKED`, as webhooks do), and reads the
   message as it is by then.
3. What a page said within a day is remembered for the tenant. Other pages are asked, for their
   `og:` and `twitter:` tags, their description and title, in the encoding they are in.
4. An `m.preview` goes in the log, with a seq like any event, and sets `previews` of the message in the
   same transaction. So who follows the log misses none, and who reads the room has them at once.

An edit starts over, and what is found after that for the text before is dropped. The sender opts
out with `previews: false`. Staff take them off for good with `remove_previews`, those still
being looked for as well. A preview with words of the board's blocklist in it is left out,
whatever the action is.

**What it may ask.** Anybody who writes chooses the URL, so: `http` and `https` on ports 80 and 443, no
credentials in it, 3 redirects of which each is checked again, and only addresses of the
internet. The address is checked as it is connected to, after the name was resolved, so a name that says one
thing first and another later gets nowhere. No proxy is used, no cookies are kept and no `Referer` is
sent. 5 seconds, 512 KiB after unpacking, `text/html` alone. Still, a page learns the address of
your server; and whoever writes makes it ask, within the rates of the board and 60 pages a minute for each host.

It says `User-Agent: Mozilla/5.0 (compatible; flux-preview/1)`. **`robots.txt` is not looked at**: a page is
asked since a person linked to it, as a browser would be, and nothing is followed from there. A site that
does not want it can refuse the agent.

**Images.** `preview_images` says what readers get:

| | |
| --- | --- |
| `link`, the default | the URL that the page gave. Costs nothing. **The browsers of all readers load it from there, so that site learns their addresses and when they read, and a writer can link to a page of their own to learn just that.** Show them with `referrerpolicy="no-referrer"`, so that it does not learn where |
| `proxy` | a URL of flux, which gets the image each time and passes it on: 5 MiB at most, PNG, JPEG, GIF, WebP and AVIF. The other site sees flux alone. It takes your traffic, and `FLUX_PREVIEWS_URL` or `FLUX_FILES_URL`. Put a CDN in front of `/v1/boards/*/preview-image` |
| `none` | no images |

The URLs through flux are signed, so that nobody has it get other things, with a key made of
the tenant's secret. They do not end, as they are written down in the message, and another
`FLUX_SESSION_SECRETS` does not touch them. Another secret of the tenant ends them all: the
images of old previews are gone then, though not their texts. Private boards are no different: who has the URL has the image.

`FLUX_PREVIEWS=false` keeps a server from asking anything. If all of them are that way there are none.

## Polls

`polls` says who may make one, and `vote` who may vote. A vote is an event, one at a time for each
participant and poll by a unique key. The counts are in the row of the message, as those of reactions are.

- **`vote: anyone` lets one person vote as often as they like.** An anonymous participant is whoever
  has a seed, and a new seed is a new one. Only the sessions of an address are limited, 300 a
  minute. Good enough for lunch, and for nothing that matters: `users` has one vote for each user of the site.
- Polls are secret unless `named`. The log says that somebody voted, and when, not who; so do the lists
  of staff and the export of the tenant. The database does have it, or nobody could take a vote back.
- With `results: voted` or `closed` the counts are nowhere until they may be seen. How many voted always is.
- An erasure takes the votes of the participant back, on closed polls as well.
- Words of the blocklist in an option refuse or hold the message as those in its body do. They are not masked.

Show `poll.options` with their `votes`. On an `m.vote` with `options` add one for each and to
`voters`; on an `m.redaction` with `options` take them off. Without `options`, read `.../poll` again a few seconds later.

## Emoji and reactions

Staff add emoji to a board, or for all boards of a tenant. The images are in
[the store of files](files.md), so that has to be set up; they do not need `features.files`. Anybody who
has the URL of one can load it. They count as files in the usage of the tenant.

```sh
curl -X PUT $U/v1/admin/boards/demo/emoji/party -H "$A" --data-binary @party.png
```

A reaction with one is `:party:`. An emoji that is removed leaves its reactions with
their counts, which show as `:party:`. Another one of the name takes them over, so
do not give a name to something else.

`reactions: ["👍", "❤️", ":*:"]` has the board take these and all of its own emoji, and no other. It
compares bytes: `❤️` and `❤` are two. Clients should offer what the session lists.

## Messages of the site

`POST /v1/admin/boards/{board}/rooms/{room}/messages` writes one in the name of the site or a bot: "Ann joined",
"your order is on its way". `sender.kind` is `system`, which no visitor can get, so show it: the name is
free text, and could be anybody's. The avatar is loaded from where it is by every reader.
It takes an `admin` token, which belongs in a backend and never in a page.

## Quiet and short-lived ones

`silent` keeps the server from telling who is mentioned: no `mention` frame, no `mention.created` webhook and no [notification](notifications.md). The
message still counts as unread, and `message.created` is still delivered, with `silent` in it.

`expires_in` has the message redacted, some 30 seconds late as a rule. The row stays as that of a
redacted message, without text, until retention takes it. This is tidiness and no secrecy: who read it may have
kept it, and webhooks were told. One that somebody reported stays until staff looked.
