# @lesomnus/flux-content

Reads the markup of flux messages, and writes it as HTML that is safe to put in a page, or as plain
text. It has no dependencies and touches no DOM, so it works the same in a browser, in Node and on the edge.

The markup, a small part of Markdown, is in [docs/content.md](../../../docs/content.md#the-markup).

```ts
import { parse, toHTML, toText } from "@lesomnus/flux-content";

toHTML("**hi** <b>");  // <p><strong>hi</strong> &lt;b&gt;</p>
toText("**hi** ||x||"); // hi ▒▒▒
parse("**hi**");       // [{ type: "paragraph", children: [{ type: "bold", children: [{ type: "text", text: "hi" }] }] }]
```

Give it what the board says, which is `content` of the board in the session's answer. The format is `markdown`
unless the board says `plain`, which has only links, emoji and mentions. Images are links without `images: true`:

```ts
const options = {
  format: board.content.format,
  images: board.content.images,
  emoji: (name: string) => emoji.get(name)?.url, // from GET /v1/boards/{board}/emoji
  name: (id: string) => names.get(id),           // of participants, for <@p_...>
};
```

## In a page

```ts
element.innerHTML = toHTML(event.body, options);
```

`toHTML` writes these tags and no others: `p br strong em s code pre blockquote ul ol li a span img`. Every attribute
is its own. Links go to `http:`, `https:` and `mailto:` alone, have `rel="nofollow ugc noopener noreferrer"` and
`target="_blank"`, and show where they go in their `title`. It is tested with some 100,000 hostile texts. A
Content-Security-Policy is still a good idea.

It has no styles. Spoilers need some:

```css
.flux-spoiler:not(:focus, :hover) { background: currentColor; border-radius: 3px; }
.flux-spoiler:not(:focus, :hover) * { visibility: hidden; }
.flux-emoji { height: 1.4em; vertical-align: -0.3em; }
.flux-image { max-width: 100%; }
```

A screen reader reads a spoiler out. For one that takes a press, render the tree yourself.

## React

The short way, on the server as well:

```tsx
<div dangerouslySetInnerHTML={{ __html: toHTML(event.body ?? "", options) }} />
```

Or with components of your own, from the tree. Here nothing is HTML at any time. Links and images in a tree of
`parse` are safe already; pass others through `safeURL` first.

```tsx
import { type Block, type Inline, parse } from "@lesomnus/flux-content";

const spans = { bold: "strong", italic: "em", strike: "s" } as const;

function Inlines({ nodes }: { nodes: Inline[] }) {
  return nodes.map((n, i) => {
    switch (n.type) {
      case "text": return n.text;
      case "break": return <br key={i} />;
      case "code": return <code key={i}>{n.text}</code>;
      case "spoiler": return <Spoiler key={i}><Inlines nodes={n.children} /></Spoiler>;
      case "link": return <a key={i} href={n.href} rel="nofollow ugc noopener noreferrer"><Inlines nodes={n.children} /></a>;
      case "image": return <img key={i} src={n.src} alt={n.alt} referrerPolicy="no-referrer" />;
      case "mention": return <Mention key={i} id={n.id} />;
      case "emoji": return <Emoji key={i} name={n.name} />;
      default: { const Tag = spans[n.type]; return <Tag key={i}><Inlines nodes={n.children} /></Tag>; }
    }
  });
}

export function Blocks({ nodes }: { nodes: Block[] }) {
  return nodes.map((n, i) => {
    switch (n.type) {
      case "paragraph": return <p key={i}><Inlines nodes={n.children} /></p>;
      case "code": return <pre key={i}><code>{n.text}</code></pre>;
      case "quote": return <blockquote key={i}><Blocks nodes={n.children} /></blockquote>;
      case "list": {
        const items = n.items.map((item, j) => <li key={j}><Blocks nodes={item} /></li>);
        return n.ordered ? <ol key={i} start={n.start}>{items}</ol> : <ul key={i}>{items}</ul>;
      }
    }
  });
}

<Blocks nodes={parse(event.body ?? "", options)} />
```

## Text

`toText` is for a notification, a list of rooms or `<meta name="description">`. It is no HTML: escape it, with `escapeHTML`
if nothing else does. Spoilers show as `▒▒▒`, unless `spoiler` is another text, or null for what they hide.
A link has its URL after it, unless `urls` is false.

## Limits

A text is read up to 64 Ki characters (a body is 16 KiB), in time that grows with its length alone: some
milliseconds for a full body. Quotes and lists go 4 deep; deeper ones are text.
