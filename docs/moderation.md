# Moderating a site

What flux does about messages that you may not want, for the people who run a site. The
calls are in section 9 of the [protocol](protocol.md#9-administration), and how far each
number can be off is in [limits.md](limits.md).

## What happens to a message

Somebody presses send. In this order:

1. **Are they allowed to write?** Banned and muted participants are not, nor is anybody
   in a closed room.
2. **Are they too fast?** Each participant and each room has a rate.
   Slow mode and a daily number may slow each participant down further.
3. **Do you trust them?** Whoever has the role `writer` or `moderator`, from your site's
   user token or granted by your staff, skips the rest.
4. **Has it too many links?** More than `max_links`, and it is refused.
5. **Has it words from your blocklist?** It is refused, held or masked, as the entry says.
   With several entries the strictest wins; masking is done to a held message as well.
6. **Is it the same text again?** More often than `repeat` allows, and it is refused.
7. **Are they new here, or is it the same text from many people?** As "Against abuse" has it.
8. **Does the room hold messages?** Then it waits for you.
9. **What does your own server say?** If you gave a hook, it is asked last.

What is left is published. A refused writer is told why, in general words: "words that
are not welcome here", never which.

Afterwards readers may **report** it, and enough reports can hide it.

## Who does it

Staff of the tenant, for all boards, or staff whose credential is [for some boards](protocol.md#9-administration), such as the backend of one
of several apps. Those find all of this for each of their boards: the queue, the reports, bans and mutes, roles, search, the blocklist and webhooks.
They cannot see or lift a ban from the whole tenant, nor purge, export or erase somebody. Ask staff of the tenant for that.

## Settings

Of a board, in the [console](console.md) or, without a control plane, in the
[directory file](msg.md#the-directory-file):

| setting | |
| --- | --- |
| `mode` | `none`: publish at once. `hold_anonymous`: visitors who did not sign in wait. `hold_links`: messages with a link wait. `hold_all`: everybody waits |
| `reports` | `anyone`, `users` (only who is signed in at your site) or `off` |
| `hide_after` | so many reports by different participants hide a message until you look. `0` is never |
| `max_links` | links in one message. `0` is any number |
| `repeat` | how often one participant may send the same text: `3/m:3` is 3 times a minute, `off` as often as they like |

They do nothing unless you set them, but for reports, which everybody may make. A single
room can have a `mode` of its own: `PATCH` it with `{ "moderation": "hold_all" }`.

A place to begin for comments that anybody may write: `mode: hold_links`,
`max_links: 5`, `hide_after: 5`, and a short blocklist. For a chat add `repeat: "5/m:5"`.

## Messages that wait

The writer sees the message marked as waiting. Nobody else knows of it, but for your staff,
who find it in the queue and approve or reject it, one or up to 100 at a time.

- **Approve**: it is published at that moment, at the end of the conversation, not where
  it would have been when it was written.
- **Reject**: its text and its files are erased. The writer sees that it was removed, not why.
- Do nothing for 30 days, and it is dropped. So is what waits on a board that you delete.

What waits goes on waiting when you turn the `mode` off or give its writer a role: decide on it, or
it is dropped after those 30 days. The writer cannot get it, or what you rejected, posted by sending it once more; the
same words in a new message are a new message.

An edit waits as well, or somebody could write something harmless and change it later.
Until you approve it everybody sees the old text.

## The blocklist

Each entry is a word, or a part of one, and what to do: `reject`, `hold` or `mask`.

- **It finds parts of words.** `ass` is in `class`. Prefer longer entries, and use `hold`
  rather than `reject` for those you are not sure of.
- **`*` stands for anything on the same line**: `free*money` finds `free, easy money`.
- Case does not matter, nor full-width letters, nor invisible characters between the
  letters. Korean is compared by whole syllables: `바보` is found however it was typed, and
  is not found in `밥오`. `ㅅㅂ` is an entry of its own.
- **It does not see through spelling.** `바 보`, `b4d` or a letter borrowed from another alphabet
  gets past. Add `바*보` if you must, and mind what else that finds.
- It looks at the text, at whatever text your site sends along with it (there it refuses
  or holds, but does not mask), at the names of files (there it holds what it would mask), at the names of visitors who did not sign in, and at
  reactions.
- It applies from then on. What is there already stays.

500 entries a board. Your moderators may change them.

## Against abuse

All of this is off until you turn it on. It is for messages, the options of a poll included; votes need the
challenge and nothing else, and what your own backend posts is not looked at. You set it for a board under Guard in the [console](console.md), over the
[API](protocol.md#guard) or in the [directory file](msg.md#the-directory-file) under
`guard`. None of it touches your writers and moderators, but for shadow bans.

| to | use | it costs your visitors |
| --- | --- | --- |
| calm a heated chat | `slow_mode`: one message every so many seconds. A moderator can set it for one room, `PATCH` with `{ "slow_mode": 30 }` | waiting |
| stop somebody who never tires | `daily_messages`, 200 say | nothing, if it is high enough |
| stop links from accounts made for them | `newcomers: { minutes: 60 }`, or `anonymous: true` for all who did not sign in | new people cannot link |
| stop one text from many accounts | `flood: { writers: 3, seconds: 60 }` | a slogan that people chant waits |
| make bots cost something | `challenge` | a second or two at the first message, more in an app, or a captcha |
| use a classifier or rules of your own | `hook` | the time it takes, with each message |
| have a troll talk to the wall | a shadow ban | nothing |

**After an attack**: open one of the messages, and purge its author, which removes all they
sent and can ban them in the same call. Do it for each of the accounts. Their direct messages go as well, though you do
not get to read them: the number of removed messages is all you learn of those.

What each of them cannot do:

- **Slow mode and the daily number are approximate.** Each server counts on its own and in
  memory, so with N servers up to N times as much passes, and a restart forgets. Whoever
  makes a new seed begins at zero.
- **Being new is counted from the first message**, not from when somebody signed up, which flux
  does not know. A spammer who writes "hi" and waits an hour is not new any more.
- **The flood detector compares letters and digits.** Text that differs by one word is another
  text, and one of under 10 letters is not looked at. The first ones, before it was a flood, are published.

### Challenges

They are for visitors who did not sign in, once a session, before the first message.

**Proof of work** (`pow`) has the visitor's browser compute for a moment. It needs no
third party, and says nothing about who is there. Know what you get:

- It stops scripts that do not bother: those that post forms and never ran your page.
- **It does not tell people from bots, and does not stop anybody who wants to get in.** The
  default, 18 bits, is 260,000 hashes: a quarter of a second in a browser here, 1.5 s on average when
  that is slowed down six times to stand in for a phone, and three times as long for one in 20
  ([measured](limits.md)). In an app of React Native it takes far longer, some 15 s by a rough
  stand-in: use 14 bits or so for a board that has one, or sign its users in. For a program in a fast language some hundredths of a second, and
  a rented graphics card does it many thousand times a second. A bit more doubles the work
  for all of them, and your visitors with old phones are the first to notice.
- Work is per session, not per message: one proof is good for as many messages as the rates allow.

**A captcha** (`captcha`) asks Turnstile, hCaptcha or a service that is called the same way.
It is better at telling bots, and is no wall either: solving them is sold cheaply. Your visitors' browsers talk
to that company, so your privacy notice has to say so. flux sends it the token and your secret, not the
visitor's address. While the service is away nobody new can prove anything, and cannot write.

### Your own check

With `hook` flux asks a URL of yours about each message **before** anybody sees it, and
you allow it, hold it, reject it with a reason, or replace its text.
[The protocol](protocol.md#guard) has the question and the answers. **Check the signature.**

- **It adds its whole answer time to every message**, up to `timeout_ms`, 800 by default. Others in
  the room do not wait for it. Keep it close to flux and quick.
- When it fails or is late, `on_failure` decides: `allow` publishes unchecked, `hold` fills your
  queue. Choose `hold` only if somebody reads it.
- After 5 failures in a row a server does not ask for 30 s, and takes it for a failure at once.
  Then one message tries again. Your staff log says `hook_down` and `hook_up`.
- 64 messages of a board are asked about at once on each server. One more counts as a failure.
- It is not asked about reactions, nor about what is held anyway.
- **It gets direct messages as well**, and those of rooms for members, marked `direct` and `private`. If your server is not to
  have them, let it drop them unread and answer `{}`; flux sends them either way. Tell your users so.

### Shadow bans

A ban tells a troll to come back under another name. A shadow ban (`kind: shadow`) does not:
all looks as ever to them, and nobody else sees what they send. You find it with
`GET T/held?cause=shadow`, or `B/held` for one board, and can publish one after all. Lifting the ban shows nothing of what
was sent meanwhile; the messages from before the ban are still there for all.

**It fools those who do not look.** Whoever suspects it finds out in a minute:

- they open the page in another browser, or without signing in, and the message is not there;
- nobody ever answers or reacts, and the typing of others goes on as if they were not there;
- the number of messages, the search and the list of rooms do not have theirs, and
  they cannot pin or see that a report did anything;
- the number (`seq`) of a message of theirs is used again by the next one of somebody else,
  and on a page that was open the order may change when it is loaded again;
- links in their messages get no previews, and the list of who voted in a named poll does not have them;
- the latest 100 of theirs in a room are kept, and for 30 days. Older ones are gone for them as well.

It hides what they send, and not that they are there: where they may make rooms or begin conversations, others get to see
an empty one, with the title they gave it. Ban them if they write in titles.

Anonymous ones can do this too, of course, and then take a new seed. It is a way to win time, not a lock.
Webhooks tell your server of such messages as `message.held` with the cause `shadow`. If somebody asks
for their data, the export has these messages and the ban: that is their right, and it tells them.

## Reports

A participant reports a message once, and may say why. You see each reported message
with the number of reports and the reasons, and either **dismiss** them or **redact**
the message.

With `hide_after`, a message that got so many reports is replaced by a blank until you
look. Its writer still sees it. Dismissing brings it back, and the count begins at zero.
Anonymous visitors count too, and one person can be many of them, so a group, or one
person with patience, can hide what they do not like for a while. Where that happens, set
`reports: users`, or a higher number.

## Webhooks

Your own server can be told of new messages, messages that wait, reports, mentions, bans
and closed rooms, on all boards or on one. Register a URL and a secret, choose the kinds, and send a test.
**Check the signature** ([how](protocol.md#webhooks)): anybody can find your URL. It has to be
`https`, and on the internet, unless whoever runs flux allowed the address of your network
([how](msg.md#moderation-and-webhooks)).

Use them to alert your staff or to feed something of your own, not as the record of what
was said: a delivery may come twice, late, out of order, or, when your server was away
for more than an hour, not at all.

Two kinds are for your users and not for your staff, `notify` and `notify.digest`:
[notifications.md](notifications.md#by-your-own-server).

A program of yours can also moderate: have it hear `message.held`, decide, and approve or
reject with a staff credential.

## What flux does not do

- **It does not understand.** There is no classifier and no language model: no insult is
  found without its words, and quoting one is found like saying it.
- **It does not look into pictures or files**, only at their names, nor at the pages that links lead to.
- **It does not know who somebody is.** A visitor who did not sign in is a random key in
  their browser. Banning one stops that key, and a determined spammer comes back with a
  new one until you act: hold anonymous messages, or let only users of your site write.
- It does not translate, warn or score participants, nor ban anybody on its own.
- It does not tell writers when a message was rejected unless they look, nor those who
  reported what came of it. There are no appeals; that is for your site.
- It does not keep what was erased. The staff log has who rejected or redacted what, and
  when, not the text.
