# Private rooms and conversations

By default whoever reads a board reads all of its rooms. This page is for sites that need rooms for
some people only, and direct messages. The calls are in [section 10 of the protocol](protocol.md#10-rooms-for-members).

## What nobody should be surprised by

**flux is not end-to-end encrypted.** Messages are stored as text. Whoever runs the server, has its database or a
backup of it can read all of them, direct messages included, and no setting changes that. Tell the people who
use your site so, next to what `direct.staff` says your moderators see.

| who | reads of a conversation |
| --- | --- |
| the people in it | everything, or from where they joined |
| staff, `direct.staff: reported` | messages with an open report and 10 seqs on each side, and messages that wait for approval |
| staff, `direct.staff: all` | everything, also by search |
| an `admin` with an export of the tenant | everything |
| your webhooks | every message of the kinds you asked for, marked `private` and `direct` |
| your `hook` of a board's `guard` | every message before it is stored, marked the same |
| the operator of flux | everything |

**What staff read of a conversation is in the staff log** as `read_direct`, written before the answer is sent; when it cannot
be written there is no answer. The first look is always there. After it the same member of the staff is not logged again for the
same conversation for 10 minutes, by each server, so an entry means "looked, and maybe read on for a while"
and not how much. What shows staff something of conversations, and what the log has of it:

| call | what of a conversation | in the log |
| --- | --- | --- |
| `GET B/rooms/{room}/events`, whatever is asked for | with `all` everything, with `reported` what is near an open report | `read_direct`, also when there is nothing to see |
| `GET B/rooms/{room}` | with `all` the pinned messages, with `reported` none | `read_direct` when there are any |
| `GET T/search`, `B/search` | with `all` the messages found, with `reported` nothing | `read_direct` for each conversation on the page |
| `GET T/participants/{p}`, `B/participants/{p}` and `.../events` | with `all` what they wrote, with `reported` nothing | the same |
| `GET T/reports`, `B/reports` | the reported messages, in either case | the same |
| `GET T/held`, `B/held` | the messages that wait, in either case; those of a shadow ban only with `all` | the same |
| `POST T/held/approve`, `B/held/approve` | the message that was approved | `approve` |
| `POST T/participants/{p}/purge` | nothing of it; it removes what they sent there too, and says how many events it removed in all | `purge`, without the conversations |
| `POST T/export`, `POST T/participants/{p}/export` | everything, or what one wrote | `export`, without the conversations in it |
| files | their links come with the messages above | the call that gave the link. Not the download: a link works for up to an hour for whoever has it |
| webhooks | the site gets every message of the kinds it asked for | `add_webhook` and `set_webhook`, not the messages. The list of deliveries has no text |
| analytics, usage | numbers. Conversations are in the totals and in no list | no |
| the list of rooms, `.../members` | that there is a conversation, whose, and when it was last active; no text | no |
| `flux export`, the database | everything | `export` for the first; nothing for the second |

A room that an import made of a conversation is one for members, which staff read in full. It is logged in the
same way while it has its old name, `~dm-...`.

`reported` is about what the administration API shows, so that moderators do not read along by habit. It is no
protection against an admin who means to. Rooms for members that are no conversations are read by staff like any.

## Which way in

| your site | use |
| --- | --- |
| knows who is in which group, and groups change | `POST B/rooms/{room}/members` from your backend, when they change. In effect at once |
| has few private rooms for each user, and an hour of delay is no harm | `rooms` in the user token. Nothing to keep in step |
| has every room for somebody (a ticket, an order) | the board's `access: members`, and either of the above |
| lets its users make groups | `member_rooms` |

The trade of the `rooms` claim: it costs no call and no row, and **it cannot be taken back** before the session
ends, up to an hour after the user token was made out (`FLUX_SESSION_TTL`). Somebody taken off the list keeps reading until then,
unless you ban them from the room, which ends their sending and sockets but not reading over HTTP. It names no
conversations. Where that hour matters, use the API.

## Settings

Of a board in the directory file:

```yaml
    access: open             # or members: of rooms that do not say
    member_rooms:            # rooms that participants make and look after
      create: off            # anyone, users or writers
      max: 20                # that one participant owns
    direct:                  # conversations
      from: off              # users, shared (with whom one shares a room for members) or staff
      anonymous: false       # visitors who are not signed in, too
      max_people: 8          # in one, 2 to 20
      staff: reported        # or all: what moderators read
```

A control plane sends the same as `access`, `memberRooms` (`create`, `max`) and `direct` (`from`, `anonymous`, `maxPeople`,
`staff`); what it does not send is the default, so a board of an earlier one has none of it.

- Turning `member_rooms` off keeps the rooms there are, and only staff change who is in them. Anybody may still leave.
- Turning `direct` off begins no new conversations. Those there are go on; close them one by one if they are not to.
- `access` of a board that has rooms already closes all that do not say `open` themselves: their readers get
  `unsub` within a minute, not at once, since no server is told of a change in the directory.

## In the page

`<flux-chat>` shows a room for members and `<flux-directs>` the conversations of the visitor; with hooks they are
`useMembers`, `useDirects` and `useBlocks`: [the SDK's page](../sdk/README.md#rooms-for-members-and-conversations). Comments of a room for members cannot be
[drawn on a server](seo.md) for search engines, since nobody reads them without a session.

## Unwanted messages

`from: shared` is the setting for a community of strangers. With `users` anybody signed in may write to anybody whose id
they have, 60 new conversations a minute at most, and only blocking stops one of them. A blocked person can tell, and
can come back under another account if your site gives them one.

What a board does about messages counts here as well: blocklists, held messages, repeats, bans and reports. A ban
from the board ends somebody's conversations on it for as long.

With the feature `notifications` people hear of what is said in their conversations when their level is `mentions` or `all`
([notifications.md](notifications.md)). The text is in a push message only where the board has `snippet` on.

## What happens to the data

- **Leaving or being removed** deletes the membership and the read position. What they wrote stays.
- **Retention** is that of the board. A conversation whose messages are all gone is still there, empty.
- **Erasing a participant** redacts what they wrote in private rooms, too, and deletes their memberships and blocks. The
  others keep their own messages.
- **An export of a participant** has the messages they wrote, their memberships and whom they block. It does not have what others
  wrote to them, since that is of the others. It does not say who blocks them.
- **An export of the tenant** has all rooms with their members, and **a purge** removes them.
- **An import** makes such a room private before anything is in it, and brings its members. [import.md](import.md#another-flux)

## Links, emoji and polls

- **Previews of links work in private rooms, too.** Where the board has `previews` on, flux asks the site behind a link
  that a member posts for its page. That site sees a request from flux, with the address of the page, but not from
  which room or whom. A sender turns it off for a message with `previews: false`.
- **Images of previews and of custom emoji are open to anyone who has their URL.** They say nothing of the room, but
  whoever has the URL of a preview's image sees that image. Emoji are of the board or the tenant and never of a room.
- **Polls and their votes** are for members like messages are; with `since_join` a poll from before somebody joined is
  not there for them.
