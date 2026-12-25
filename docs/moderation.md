# Moderating a site

What flux does about messages that you may not want, for the people who run a site. The
calls are in section 9 of the [protocol](protocol.md#9-administration), and how far each
number can be off is in [limits.md](limits.md).

## What happens to a message

Somebody presses send. In this order:

1. **Are they allowed to write?** Banned and muted participants are not, nor is anybody
   in a closed room.
2. **Are they too fast?** Each participant and each room has a rate.
3. **Do you trust them?** Whoever has the role `writer` or `moderator`, from your site's
   user token or granted by your staff, skips the rest.
4. **Has it too many links?** More than `max_links`, and it is refused.
5. **Has it words from your blocklist?** It is refused, held or masked, as the entry says.
   With several entries the strictest wins; masking is done to a held message as well.
6. **Is it the same text again?** More often than `repeat` allows, and it is refused.
7. **Does the room hold messages?** Then it waits for you.

What is left is published. A refused writer is told why, in general words: "words that
are not welcome here", never which.

Afterwards readers may **report** it, and enough reports can hide it.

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
and closed rooms. Register a URL and a secret, choose the kinds, and send a test.
**Check the signature** ([how](protocol.md#webhooks)): anybody can find your URL.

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
