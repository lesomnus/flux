// The tree that `@lesomnus/flux-content` makes of a text, as nodes: what its `toHTML` writes,
// without HTML at any time, which a page may forbid with Trusted Types. A server that renders
// draws the same.
import type { BoardContent, Preview } from '@lesomnus/flux';
import { type Block, type Inline, parse, safeURL, toText } from '@lesomnus/flux-content';
import { type Child, h, type VNode } from './node.ts';

export interface Looks {
	content: BoardContent | null;
	emoji: (name: string) => string | undefined;
	name: (id: string) => string;
}

const link = { target: '_blank', rel: 'nofollow ugc noopener noreferrer' };
const tags = { bold: 'strong', italic: 'em', strike: 's' };
const web = (url: string | undefined) => (url && /^https?:/i.test(url) ? safeURL(url) : null);

/** `:name:` as its image, or as it is where there is none. */
export function emoji(name: string, url: string | undefined): Child {
	const src = web(url);
	return src ? h('img', { class: 'flux-emoji', src, alt: `:${name}:`, title: `:${name}:` }) : `:${name}:`;
}

/** Until the board is known a body shows as it was typed, with its links. */
const formatOf = (content: BoardContent | null) => content?.format ?? 'plain';

export function rich(body: string, { content, emoji: find, name }: Looks): Child[] {
	const inline = (nodes: Inline[]): Child[] =>
		nodes.map((n) => {
			switch (n.type) {
				case 'text':
					return n.text;
				case 'break':
					return '\n'; // `white-space` has it break
				case 'code':
					return h('code', null, n.text);
				case 'link':
					return h('a', { href: n.href, title: n.href, ...link }, inline(n.children));
				case 'image':
					return h('img', { class: 'flux-image', src: n.src, alt: n.alt, loading: 'lazy', referrerpolicy: 'no-referrer' });
				case 'mention':
					return h('span', { class: 'flux-mention', 'data-id': n.id }, `@${name(n.id)}`);
				case 'emoji':
					return emoji(n.name, find(n.name));
				case 'spoiler':
					return h('span', { class: 'flux-spoiler', tabindex: 0 }, h('span', null, inline(n.children)));
				default:
					return h(tags[n.type], null, inline(n.children));
			}
		});
	const blocks = (nodes: Block[]): Child[] =>
		nodes.map((n) => {
			switch (n.type) {
				case 'paragraph':
					return h('p', null, inline(n.children));
				case 'code':
					return h('pre', { tabindex: 0 }, h('code', n.lang ? { 'data-lang': n.lang } : null, n.text));
				case 'quote':
					return h('blockquote', null, blocks(n.children));
				case 'list':
					return h(n.ordered ? 'ol' : 'ul', n.ordered && n.start !== 1 ? { start: n.start } : null, n.items.map((i) => h('li', null, blocks(i))));
			}
		});
	const tree = parse(body, { format: formatOf(content), images: content?.images ?? false });
	const [first] = tree;
	return tree.length === 1 && first?.type === 'paragraph' ? inline(first.children) : blocks(tree);
}

/** A text in one line, without its marks. */
export const plain = (body: string, { content, name }: Looks): string => toText(body, { format: formatOf(content), name, urls: false });

/** What is behind a link. All of it was written by strangers. */
export function card(p: Preview): Child {
	const href = web(p.url);
	if (!href) return null;
	const src = web(p.image?.url);
	return h(
		'a',
		{ key: p.url, class: 'preview', part: 'preview', href, ...link },
		h(
			'span',
			{ class: 'about', dir: 'auto' },
			h('span', { class: 'muted small' }, p.site_name || new URL(href).hostname),
			h('span', { class: 'title' }, p.title),
			p.description && h('span', { class: 'muted small more' }, p.description),
		),
		src &&
			h('img', {
				src,
				alt: '',
				loading: 'lazy',
				referrerpolicy: 'no-referrer',
				onerror: (e: Event) => (e.target as HTMLElement).remove(),
			}),
	);
}

const COMMON = '👍 👎 ❤️ 🔥 🎉 👏 🙏 😂 😊 😍 😎 🤔 😮 😢 😭 😡 😴 🥳 😅 🙃 😉 🤝 💪 👀 🙌 ✅ ❌ 💯 ✨ 🚀 ☕ 🍀';

/** What can be picked: the board's own emoji, and common ones where it takes any, or those that it says. */
export function pickable(own: readonly { name: string }[], only: readonly string[] | null | undefined): string[] {
	const names = own.map((e) => `:${e.name}:`);
	return [...new Set((only ?? [...COMMON.split(' '), ':*:']).flatMap((k) => (k === ':*:' ? names : [k])))];
}

/** Small pictures to press, in a group with a name. */
export function picker(id: string, label: string, keys: readonly string[], look: (key: string) => Child, say: (key: string) => string, pick: (key: string) => void): VNode {
	return h(
		'div',
		{ key: id, id, class: 'picker', part: 'picker', role: 'group', 'aria-label': label },
		keys.map((k) => h('button', { key: k, type: 'button', 'aria-label': say(k), title: k, onclick: () => pick(k) }, look(k))),
	);
}
