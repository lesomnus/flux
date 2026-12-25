# Comments for search engines, and at first paint

Comments that a script draws come late, after the page, and many crawlers never see them.
`@lesomnus/flux-server` reads and draws them on your server instead: they are in the HTML, and the
`<flux-comments>` tag or your React components go on from there.

It is for boards with `public_read`, since a page that is the same for everybody can only have what
everybody may read. For any other board it refuses. Nothing of the visitor is in it: which comments are
theirs shows in the browser.

## On any server

```js
import { renderComments } from '@lesomnus/flux-server';

app.get('/posts/:slug', async (req, res) => {
  const post = await load(req.params.slug);
  const comments = await renderComments({
    url: 'https://flux.example.com', board: 'blog', room: post.slug,
    subject: { '@type': 'BlogPosting', headline: post.title, url: post.url, datePublished: post.date },
  });
  res.set('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=600');
  res.send(`<!doctype html><html lang="en"><head>…
    <script defer src="/flux-elements.iife.js"></script></head>
    <body>${post.html}${comments.jsonLdScript}${comments.html}</body></html>`);
});
```

The script loads [other files](../sdk/README.md#tags-to-paste) next to it. [`examples/ssr`](../sdk/examples/ssr/src/server.ts) is this with nothing but Node.

| it gives | |
| --- | --- |
| `html` | `<flux-comments>` with the comments in it, in the structure, classes and parts that the tag draws itself, so `::part()` and `--flux-…` work before the script is there |
| `jsonLd`, `jsonLdScript` | what the comments say, in the words of schema.org, as an object and as the `<script>` to put into the page |
| `data` | what was read, for the hooks below, or to draw it yourself |
| `error` | why there is nothing, when flux did not answer |

| option | |
| --- | --- |
| `url`, `publicUrl` | where your server reaches flux, and where browsers do if that is another address |
| `board`, `room`, `order` | as on the tag; `order` is its `sort` |
| `limit`, `replies` | 20 comments, and the replies of 10 of them. Each with replies is one more read |
| `lang`, `strings`, `attributes` | the language, texts of your own, and further attributes such as `theme`. Give the same `strings` to `configure()` in the browser |
| `subject` | what is commented on, an object of schema.org |
| `nonce` | of your Content-Security-Policy, for the two `<style>` in it |
| `maxAge` | for how many seconds browsers do not read again what is there; 60 |
| `timeout` | how long flux may take, 2000 ms |

**When flux is away the page is not.** After `timeout`, or an error of the server, `html` is the tag
alone, which tries again in the browser, and `error` is there to log. A wrong option and a board that is
not public throw, so that they are noticed.

Everything in it that somebody wrote is escaped. Do not take it apart and put it together again, and
in what you draw from `data` escape `body` and names yourself: they are text, not HTML.

### What the browser does with it

`html` has a [declarative shadow root](https://developer.mozilla.org/docs/Web/HTML/Element/template#shadowrootmode),
which Chrome 111, Firefox 123, Safari 16.4 and later show while the page loads. Older ones draw it when
the script is there, from the data next to it. The script keeps every element that is there, what
somebody typed meanwhile too, and adds what they can do. In Chromium the layout shift is 0.000.

Load the script with `defer` or as a module: one that runs before the tag was read finds it empty.

It reads nothing again while the data is younger than `maxAge` and the visitor was never here
before. Somebody who was gets a session, since some of the comments may be theirs: they see the page
as it is, and what was read again replaces it in place.

Without JavaScript the comments, reactions and replies show, and forms and buttons do not. Only the
first page is there, so link to the others yourself if you want them crawled, with `room` and
pages of your own from `data`.

## React and Next.js

A server component reads, and a client component draws, on the server too:

```tsx
// app/posts/[slug]/page.tsx
export const revalidate = 60;
export default async function Page({ params }) {
  const { slug } = await params;
  const { data, jsonLdScript } = await renderComments({ url, board, room: slug });
  return <>
    <div hidden dangerouslySetInnerHTML={{ __html: jsonLdScript }} />
    <Comments room={slug} initial={data ?? undefined} />
  </>;
}
```

```tsx
'use client';
function Comments({ room, initial }) { // inside of a <FluxProvider>, whose client has publicRead: true
  const { canWrite } = useRoom(room, { initial });
  const { messages, hasMore, loadMore } = useMessages(room, { limit: 20, initial });
  …
}
```

`useMessages(room, { order: 'old', thread, initial })` finds the replies in the same object. `order` has to be the one
that was read; for another one `initial` is ignored. Without `publicRead` on the client it
shows, and is read again. Write dates so that server and browser agree, who may be in different time zones.
[`examples/next-style`](../sdk/examples/next-style/app/posts) has it all, with a small server in the
place of Next.js: **it was not tried in Next.js itself.**

Without React: `flux.room(name).prime(data)`, `room.list({ initial: data })` and `flux.primeCounts(initial)`.

The tag in a React page is `<div dangerouslySetInnerHTML={{ __html: comments.html }} />`. After a
navigation in the browser no declarative shadow root is made; the tag draws from the data then.

## Counts in a list of posts

```js
const counts = await renderCounts({ url, board: 'blog', rooms: posts.map((p) => p.slug) });
posts.map((p) => `<li><a href="${p.url}">${p.title}</a> ${counts.html(p.slug)}</li>`);
```

One read for each 100 rooms. `html(room)` is `<flux-count>` with the number inside, which shows until the
script counted again, one call for the page. `count(room)` is the number, or null, and
`initial` is for `useCounts(rooms, { initial })`.

Where the page has no other tag of flux, load `flux-elements.count.iife.js`, 5 kB in place of 52, and mind
[what it does not do](../sdk/README.md#counts-alone).

## Structured data

```json
{ "@context": "https://schema.org", "@type": "BlogPosting", "headline": "…", "commentCount": 3,
  "comment": [{ "@type": "Comment", "text": "…", "datePublished": "2026-05-01T10:00:00Z",
    "author": { "@type": "Person", "name": "Ada" }, "commentCount": 1, "comment": [ … ] }] }
```

`subject` is what the comments are put on. For a forum, where the first post is a discussion itself, use
`{ '@type': 'DiscussionForumPosting', headline, text, url, datePublished, author }`. Reactions
are an `interactionStatistic` of likes. Removed and hidden comments are left out; one that has
replies is there as `Deleted`, for their sake.

Crawlers that run no script and do not know declarative shadow roots see this and not the HTML. Whether
a search engine shows any of it is up to the engine; try a page in its own test tool.

What visitors link to is not vouched for: the links in comments have
`rel="nofollow ugc"`, in the HTML as well.

## Caching

Each `renderComments` is two reads of flux and one for each comment with replies. So cache the page, or the
result, and not for each visitor, as nothing in it is theirs:

- `Cache-Control: public, max-age=0, s-maxage=60, stale-while-revalidate=600` has a CDN keep the page for a
  minute and answer with the old one while it gets a new one, also while your server or flux is slow.
- With a CDN's 60 seconds and a `maxAge` of 60 a first visitor may see comments that are up to one minute
  old, and the browser reads again when they are older. A `maxAge` of 0 always has it read again.
- For new comments at once, purge the page from a [webhook](moderation.md) for `message.created`.
- A page with a nonce can only be cached together with its policy header. Give a hash or leave the
  nonce out: with no exception for styles the comments show without them until the script is there.
- What flux itself answers without a session has `Cache-Control: public, max-age=2`, and the first page of a
  room that is read much comes out of its memory for a second. That is for bursts, and replaces no cache of yours.
