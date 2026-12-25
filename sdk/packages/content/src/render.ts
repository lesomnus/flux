import { type Block, type Inline, type ParseOptions, parse, safeImageURL, safeURL } from "./parse.ts";

/** Trees may come from anywhere: what is nested deeper than any text can be is left out. */
const maxNesting = 32;

export interface RenderOptions extends ParseOptions {
	/** The name of a participant, for a mention. Without one the id shows. */
	name?: (id: string) => string | undefined;
}

export interface HTMLOptions extends RenderOptions {
	/** The URL of the image of an emoji, `https:`. Without one `:name:` shows. */
	emoji?: (name: string) => string | undefined;
	/** The `rel` of links. Default `nofollow ugc noopener noreferrer`. */
	rel?: string;
	/** The `target` of links; empty for none. Default `_blank`. */
	target?: string;
}

export interface TextOptions extends RenderOptions {
	/** What shows in the place of a spoiler; null for the text itself. Default `▒▒▒`. */
	spoiler?: string | null;
	/** Whether the URL of a link follows its text when that is another. Default true. */
	urls?: boolean;
}

const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Makes a text good between tags and within a quoted attribute. */
export function escapeHTML(s: unknown): string {
	return String(s ?? "").replace(/[&<>"']/g, (c) => entities[c]!);
}

/**
 * HTML that is safe to put in a page, of a text or of its tree. The tags are p, br, strong, em,
 * s, code, pre, blockquote, ul, ol, li, a, span and img; every attribute is made here.
 */
export function toHTML(body: string | Block[], options: HTMLOptions = {}): string {
	const tree = typeof body === "string" ? parse(body, options) : body;
	const rel = escapeHTML(options.rel ?? "nofollow ugc noopener noreferrer");
	const target = options.target ?? "_blank";
	const attributes = `rel="${rel}"${target ? ` target="${escapeHTML(target)}"` : ""}`;

	const inline = (nodes: Inline[], deep: number): string => (deep > maxNesting ? "" : nodes.map((n) => one(n, deep + 1)).join(""));
	const one = (n: Inline, deep: number): string => {
		switch (n.type) {
			case "text":
				return escapeHTML(n.text);
			case "break":
				return "<br>";
			case "code":
				return `<code>${escapeHTML(n.text)}</code>`;
			case "bold":
				return `<strong>${inline(n.children, deep)}</strong>`;
			case "italic":
				return `<em>${inline(n.children, deep)}</em>`;
			case "strike":
				return `<s>${inline(n.children, deep)}</s>`;
			case "spoiler":
				return `<span class="flux-spoiler" tabindex="0">${inline(n.children, deep)}</span>`;
			case "link": {
				const href = safeURL(n.href);
				const text = inline(n.children, deep);
				return href ? `<a href="${escapeHTML(href)}" title="${escapeHTML(href)}" ${attributes}>${text}</a>` : text;
			}
			case "image": {
				const src = safeImageURL(n.src);
				const alt = escapeHTML(n.alt);
				return src ? `<img class="flux-image" src="${escapeHTML(src)}" alt="${alt}" loading="lazy" referrerpolicy="no-referrer">` : alt;
			}
			case "mention":
				return `<span class="flux-mention" data-id="${escapeHTML(n.id)}">@${escapeHTML(options.name?.(n.id) ?? n.id)}</span>`;
			case "emoji": {
				const name = escapeHTML(`:${n.name}:`);
				const src = emojiURL(options.emoji?.(n.name));
				return src ? `<img class="flux-emoji" src="${escapeHTML(src)}" alt="${name}" title="${name}">` : name;
			}
			default:
				return "";
		}
	};
	const blocks = (nodes: Block[], deep: number): string => (deep > maxNesting ? "" : nodes.map((n) => block(n, deep + 1)).join(""));
	const block = (n: Block, deep: number): string => {
		switch (n.type) {
			case "paragraph":
				return `<p>${inline(n.children, deep)}</p>`;
			case "code":
				return `<pre><code${n.lang ? ` data-lang="${escapeHTML(n.lang)}"` : ""}>${escapeHTML(n.text)}</code></pre>`;
			case "quote":
				return `<blockquote>${blocks(n.children, deep)}</blockquote>`;
			case "list": {
				const tag = n.ordered ? "ol" : "ul";
				const start = n.ordered && Number.isInteger(n.start) && n.start !== 1 ? ` start="${n.start}"` : "";
				return `<${tag}${start}>${n.items.map((i) => `<li>${blocks(i, deep)}</li>`).join("")}</${tag}>`;
			}
			default:
				return "";
		}
	};
	return blocks(tree, 0);
}

/** The site says where its emoji are, so `http:` is good for one that is being developed. */
function emojiURL(url: string | undefined): string | null {
	return url && /^https?:/i.test(url) ? safeURL(url) : null;
}

/** The text without its marks, for a notification, a page's description or a search. It is not HTML. */
export function toText(body: string | Block[], options: TextOptions = {}): string {
	const tree = typeof body === "string" ? parse(body, options) : body;
	const inline = (nodes: Inline[], deep: number): string => (deep > maxNesting ? "" : nodes.map((n) => one(n, deep + 1)).join(""));
	const one = (n: Inline, deep: number): string => {
		switch (n.type) {
			case "text":
			case "code":
				return n.text;
			case "break":
				return "\n";
			case "bold":
			case "italic":
			case "strike":
				return inline(n.children, deep);
			case "spoiler":
				return options.spoiler === null ? inline(n.children, deep) : (options.spoiler ?? "▒▒▒");
			case "link": {
				const text = inline(n.children, deep);
				const same = text === n.href || safeURL(text) === n.href;
				return same || options.urls === false ? text : `${text} (${n.href})`;
			}
			case "image":
				return n.alt || n.src;
			case "mention":
				return `@${options.name?.(n.id) ?? n.id}`;
			case "emoji":
				return `:${n.name}:`;
			default:
				return "";
		}
	};
	const indent = (s: string, first: string, rest: string) => first + s.replaceAll("\n", `\n${rest}`);
	const blocks = (nodes: Block[], deep: number, between: string): string =>
		deep > maxNesting ? "" : nodes.map((n) => block(n, deep + 1)).join(between);
	const block = (n: Block, deep: number): string => {
		switch (n.type) {
			case "paragraph":
				return inline(n.children, deep);
			case "code":
				return n.text;
			case "quote":
				return indent(blocks(n.children, deep, "\n"), "> ", "> ");
			case "list":
				return n.items.map((i, at) => indent(blocks(i, deep, "\n"), n.ordered ? `${n.start + at}. ` : "- ", "  ")).join("\n");
			default:
				return "";
		}
	};
	return blocks(tree, 0, "\n\n");
}
