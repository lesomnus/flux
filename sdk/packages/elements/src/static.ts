// What `@lesomnus/flux-server` draws with: `<flux-comments>` as the HTML it would have
// drawn, without a DOM. It is the element itself that describes it, so the two cannot come
// apart, and the element finds what it would have made.
import { createFlux, type Flux, type InitialRoom } from '@lesomnus/flux';
import { making } from './base.ts';
import { FluxComments } from './comments.ts';
import * as files from './files.ts';
import { have } from './later.ts';
import { type Child, flatten } from './node.ts';
import * as poll from './poll.ts';
import * as rich from './rich.ts';
import { en, fill, ko, type Strings } from './strings.ts';
import { css } from './style.ts';

export type { Strings };

export interface StillOptions {
	url: string;
	board: string;
	/** Attributes of the tag, `room` and `lang` among them. */
	attributes: Readonly<Record<string, string>>;
	strings?: Partial<Strings> | undefined;
	/** Of the page's Content-Security-Policy, for the styles. */
	nonce?: string | undefined;
}

// Nothing can come later here.
have({ files, poll, rich });

class Still extends FluxComments {
	readonly #flux: Flux;
	readonly #data: InitialRoom;
	readonly #attributes: Readonly<Record<string, string>>;

	constructor(flux: Flux, data: InitialRoom, attributes: Readonly<Record<string, string>>) {
		super();
		this.#flux = flux;
		this.#data = data;
		this.#attributes = attributes;
	}

	override get shadowRoot(): null {
		return null;
	}
	override get flux(): Flux {
		return this.#flux;
	}
	override get initial(): InitialRoom {
		return this.#data;
	}
	override get language(): string {
		return this.getAttribute('lang') ?? 'en';
	}
	override getAttribute(name: string): string | null {
		return this.#attributes[name] ?? null;
	}
	override hasAttribute(name: string): boolean {
		return Object.hasOwn(this.#attributes, name);
	}
	/** The page may be kept for a while, and "a minute ago" is wrong then. */
	override ago(ts: string): string {
		return this.when(ts, { dateStyle: 'medium' });
	}
	override update(): void {}
	override tell(): void {}
	/** Nobody is here to follow anything. */
	override get live(): boolean {
		return false;
	}

	describe(): Child[] {
		this.start(this.#flux);
		try {
			this.beforeDraw();
			return this.view();
		} finally {
			this.halt();
		}
	}
}

/** The tag with everything in it. */
export function drawStill(data: InitialRoom, { url, board, attributes, strings, nonce }: StillOptions): string {
	const all = { url, board, ...attributes };
	const flux = createFlux({
		url,
		board,
		publicRead: true,
		seed: '',
		fetch: () => Promise.reject(new Error('nothing is read while it is drawn')),
	});
	let still: Still;
	making.still = true;
	try {
		still = new Still(flux, { ...data, at: Date.now(), maxAge: Number.MAX_SAFE_INTEGER }, all);
	} finally {
		making.still = false;
	}
	if (strings) still.strings = strings;
	const rules: string[] = [];
	let html = '';
	try {
		html = markup(still.describe(), rules);
	} finally {
		flux.close();
	}
	const style = (text: string) => `<style${nonce ? ` nonce="${escape(nonce)}"` : ''}>${text}</style>`;
	// Without a script there is nothing that a button could do. What says something stays.
	const idle = `<noscript>${style('form, select, button:not(.chip) { display: none !important; }')}</noscript>`;
	const root = `<template shadowrootmode="open">${style(css + rules.join('\n'))}${idle}<div>${html}</div></template>`;
	return `<flux-comments${attributesOf(all)}>${root}<script type="application/json" data-flux>${inScript(data)}</script></flux-comments>`;
}

/** The tag alone, which reads everything itself. */
export const bareTag = (name: string, attributes: Readonly<Record<string, string>>, text = ''): string =>
	`<${name}${attributesOf(attributes)}>${escape(text)}</${name}>`;

/** "3 comments", as `<flux-count>` says it, or the number alone. */
export function countText(n: number, lang: string, plain: boolean, strings: Partial<Strings> = {}): string {
	const base = /^ko\b/i.test(lang) ? ko : en;
	const number = n.toLocaleString(locale(lang));
	if (plain) return number;
	return n === 1 ? fill(strings.commentsOne ?? base.commentsOne) : fill(strings.comments ?? base.comments, { n: number });
}

function locale(lang: string): string | undefined {
	try {
		return Intl.getCanonicalLocales(lang)[0];
	} catch {
		return undefined;
	}
}

/** JSON inside of a `<script>`, which nothing in it can end. */
export const inScript = (v: unknown): string =>
	JSON.stringify(v).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
/** For a text and for the value of an attribute in quotes. */
export const escape = (s: string): string => s.replace(/[&<>"']/g, (c) => entities[c]!);

const NAME = /^[a-zA-Z][\w-]*$/;
function attributesOf(attributes: Readonly<Record<string, string>>): string {
	let out = '';
	for (const [k, v] of Object.entries(attributes)) {
		if (!NAME.test(k) || /^on/i.test(k)) throw new TypeError(`${JSON.stringify(k)} is no attribute of a flux tag`);
		out += ` ${k}="${escape(v)}"`;
	}
	return out;
}

const empty = new Set(['input', 'img']);
const urls = new Set(['href', 'src']);

function markup(children: Child[], rules: string[], selected?: unknown): string {
	let out = '';
	for (const c of flatten(children)) {
		if (typeof c === 'string') {
			out += escape(c);
			continue;
		}
		const { tag, props } = c;
		out += `<${tag}`;
		let inside: string | undefined;
		for (const [k, v] of Object.entries(props)) {
			if (k === 'key' || k === 'ref' || k.startsWith('on') || v === null || v === undefined || v === false) continue;
			if (k === 'style') {
				// The policy of a page may forbid them on an element, and allow a <style> with a nonce.
				const text = Object.entries(v as Record<string, string>)
					.filter(([p, x]) => /^[\w-]+$/.test(p) && /^[\w.%-]+$/.test(x))
					.map(([p, x]) => `${p}:${x}`)
					.join(';');
				out += ` data-s="${rules.length}"`;
				rules.push(`[data-s="${rules.length}"]{${text}}`);
			} else if (k === 'value' && tag === 'textarea') {
				inside = `\n${escape(String(v))}`;
			} else if (k === 'value' && tag === 'select') {
				continue;
			} else if (urls.has(k) && !(k === 'href' ? /^(https?:\/\/|mailto:)/i : /^https?:\/\//i).test(String(v))) {
				continue;
			} else {
				out += v === true ? ` ${k}` : ` ${k}="${escape(String(v))}"`;
			}
		}
		if (tag === 'option' && props['value'] === selected) out += ' selected';
		// Pressed before the script is there, it must not load the page again.
		if (tag === 'form') out += ' method="dialog"';
		out += '>';
		if (empty.has(tag)) continue;
		out += `${inside ?? markup(c.children, rules, tag === 'select' ? props['value'] : undefined)}</${tag}>`;
	}
	return out;
}
