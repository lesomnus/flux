/** What a text is made of. Nothing in it is HTML, and no `href` was looked at yet but by {@link safeURL}. */
export type Block =
	| { type: "paragraph"; children: Inline[] }
	| { type: "code"; lang: string; text: string }
	| { type: "quote"; children: Block[] }
	| { type: "list"; ordered: boolean; start: number; items: Block[][] };

export type Inline =
	| { type: "text"; text: string }
	| { type: "break" }
	| { type: "code"; text: string }
	| { type: "bold" | "italic" | "strike" | "spoiler"; children: Inline[] }
	| { type: "link"; href: string; children: Inline[] }
	| { type: "image"; src: string; alt: string }
	| { type: "mention"; id: string }
	| { type: "emoji"; name: string };

export interface ParseOptions {
	/** `board.content.format`. `plain` finds only links, emoji and mentions. Default `markdown`. */
	format?: "plain" | "markdown";
	/** `board.content.images`: `![alt](https://...)` is an image, and not a link. Default false. */
	images?: boolean;
}

/** How much of a text is read. A body is 16 KiB at most, so this is for texts from elsewhere. */
export const maxLength = 64 * 1024;
/** How deep quotes and lists go, together. What is deeper is text. */
export const maxDepth = 4;

const maxURL = 2000;

/**
 * The URL as it may be followed, or null: `http:`, `https:` and `mailto:` and nothing else.
 * Browsers skip control characters in a scheme, so it is what `URL` makes of it that counts.
 */
export function safeURL(raw: string): string | null {
	return checkURL(raw, ["http:", "https:", "mailto:"]);
}

/** As {@link safeURL} for what a page loads by itself: `https:` alone. */
export function safeImageURL(raw: string): string | null {
	return checkURL(raw, ["https:"]);
}

function checkURL(raw: string, schemes: string[]): string | null {
	if (typeof raw !== "string" || raw.length > maxURL) return null;
	try {
		// Only `href`, since the rest is wrong in React Native, where `https://a.example/@ada` has a `username`.
		const { href } = new URL(raw);
		const [, scheme, authority] = /^([a-z][a-z\d+.-]*:)(?:\/\/([^/?#]*))?/i.exec(href) ?? [];
		if (!scheme || !schemes.includes(scheme.toLowerCase()) || authority?.includes("@")) return null;
		return href;
	} catch {
		return null;
	}
}

/** Reads a text. It takes any, and time in proportion to its length. */
export function parse(body: string, options: ParseOptions = {}): Block[] {
	const text = body.slice(0, maxLength).replace(/\r\n?/g, "\n");
	if (options.format === "plain") {
		const children = inline(text, false, true);
		return children.length ? [{ type: "paragraph", children }] : [];
	}
	return blocks(text.split("\n"), 0, options.images === true);
}

const fence = /^ {0,3}```([\w+#.-]{0,32})[ \t]*$/;
const fenceEnd = /^ {0,3}```[ \t]*$/;
const quote = /^ {0,3}> ?/;
const item = /^ {0,3}(?:[-*+]|(\d{1,3})[.)])[ \t]+(?=\S)/;

function blocks(lines: string[], depth: number, images: boolean): Block[] {
	const out: Block[] = [];
	let words: string[] = [];
	const flush = () => {
		const children = inline(words.join("\n"), images, false);
		if (children.length) out.push({ type: "paragraph", children });
		words = [];
	};
	for (let i = 0; i < lines.length; ) {
		const line = lines[i]!;
		if (!line.trim()) {
			flush();
			i++;
			continue;
		}
		const code = fence.exec(line);
		if (code) {
			flush();
			const start = ++i;
			while (i < lines.length && !fenceEnd.test(lines[i]!)) i++;
			out.push({ type: "code", lang: code[1]!, text: lines.slice(start, i).join("\n") });
			i++;
			continue;
		}
		if (depth < maxDepth && quote.test(line)) {
			flush();
			const inner: string[] = [];
			for (; i < lines.length && quote.test(lines[i]!); i++) inner.push(lines[i]!.replace(quote, ""));
			out.push({ type: "quote", children: blocks(inner, depth + 1, images) });
			continue;
		}
		const first = depth < maxDepth ? item.exec(line) : null;
		// "It was in\n1984. Then" is no list.
		if (first && (!words.length || first[1] === undefined || first[1] === "1")) {
			flush();
			const ordered = first[1] !== undefined;
			const items: Block[][] = [];
			for (let m: RegExpExecArray | null = first; m; ) {
				const inner = [lines[i]!.slice(m[0].length)];
				let indent = 0;
				for (i++; i < lines.length; i++) {
					const next = lines[i]!;
					const spaces = /^[ \t]*/.exec(next)![0].length;
					if (spaces === next.length) {
						// A blank line is in the list when something of the list comes after it.
						if (!/^(?: {2}|\t)[ \t]*\S/.test(lines[i + 1] ?? "")) break;
						inner.push("");
						continue;
					}
					if (spaces < 2 && next[0] !== "\t") break;
					indent ||= spaces;
					inner.push(next.slice(Math.min(indent, spaces)));
				}
				items.push(blocks(inner, depth + 1, images));
				const after = lines[i]?.trim() === "" ? i + 1 : i;
				m = item.exec(lines[after] ?? "");
				if (m && (m[1] !== undefined) !== ordered) m = null;
				if (m) i = after;
			}
			out.push({ type: "list", ordered, start: ordered ? Number(first[1]) : 1, items });
			continue;
		}
		words.push(line);
		i++;
	}
	flush();
	return out;
}

type Span = "bold" | "italic" | "strike" | "spoiler";

interface Open {
	/** What was written, for when nothing closes it. */
	mark: string;
	kind: Span | "link";
	children: Inline[];
}

const word = /[\p{L}\p{N}_]/u;
const bare = /https?:\/\/[^\s<>"`]{1,2000}/iy; // one of more than maxURL is no link
const mention = /<@([A-Za-z0-9_:-]{1,64})>/y;
const emoji = /:([a-z0-9_]{2,32}):/y;
const codeSpan = /```([^`\n]+)```|`([^`\n]+)`/y;
const plainRun = /[^\\`*_~|[\]!<:hH\n]+/y;

function at(re: RegExp, s: string, i: number): RegExpExecArray | null {
	re.lastIndex = i;
	return re.exec(s);
}

/**
 * One pass over the text with the marks that are open. No kind is open twice, so there are
 * never more than five, and each mark is opened and closed once.
 */
function inline(s: string, images: boolean, plain: boolean): Inline[] {
	const root: Inline[] = [];
	const open: Open[] = [];
	let i = 0;

	const top = () => open[open.length - 1]?.children ?? root;
	const add = (node: Inline) => {
		const to = top();
		const last = to[to.length - 1];
		if (node.type === "text" && last?.type === "text") last.text += node.text;
		else to.push(node);
	};
	const text = (t: string) => {
		add({ type: "text", text: t });
		i += t.length;
	};
	const find = (kind: Open["kind"]) => open.findIndex((o) => o.kind === kind);
	/** What was opened from there on was not, and is text. */
	const drop = (from: number) => {
		while (open.length > from) {
			const o = open.pop()!;
			add({ type: "text", text: o.mark });
			for (const c of o.children) add(c);
		}
	};
	const span = (kind: Span, mark: string) => {
		const before = s[i - 1] ?? " ";
		const after = s[i + mark.length] ?? " ";
		const inWord = mark === "_";
		const n = find(kind);
		if (n >= 0) {
			const o = open[n]!;
			const empty = n === open.length - 1 && o.children.length === 0;
			if (o.mark !== mark || /\s/.test(before) || empty || (inWord && word.test(after))) return text(mark);
			drop(n + 1);
			open.pop();
			add({ type: kind, children: o.children });
			i += mark.length;
			return;
		}
		if (/\s/.test(after) || (inWord && word.test(before))) return text(mark);
		open.push({ mark, kind, children: [] });
		i += mark.length;
	};

	while (i < s.length) {
		const c = s[i]!;
		const two = s.slice(i, i + 2);
		if (c === "\n") {
			add({ type: "break" });
			i++;
			if (!plain) while (s[i] === " " || s[i] === "\t") i++;
			continue;
		}
		if (c === "h" || c === "H") {
			const m = at(bare, s, i);
			const raw = m && trimLink(m[0], plain);
			const href = raw && find("link") < 0 ? safeURL(raw) : null;
			if (raw && href) {
				add({ type: "link", href, children: [{ type: "text", text: raw }] });
				i += raw.length;
			} else text(raw || c);
			continue;
		}
		if (c === "<") {
			const m = at(mention, s, i);
			if (m) {
				add({ type: "mention", id: m[1]! });
				i += m[0].length;
			} else text(c);
			continue;
		}
		if (c === ":") {
			const m = at(emoji, s, i);
			if (m) {
				add({ type: "emoji", name: m[1]! });
				i += m[0].length;
			} else text(c);
			continue;
		}
		if (plain) {
			text(at(plainRun, s, i)?.[0] ?? c);
			continue;
		}
		if (c === "\\" && /[!-/:-@[-`{-~]/.test(s[i + 1] ?? "")) {
			add({ type: "text", text: s[i + 1]! });
			i += 2;
			continue;
		}
		if (c === "`") {
			const m = at(codeSpan, s, i);
			if (m) {
				add({ type: "code", text: m[1] ?? m[2]! });
				i += m[0].length;
			} else text(c);
			continue;
		}
		if (c === "*") {
			// Of *** at the end the one that was opened last goes first.
			const single = two !== "**" || (open[open.length - 1]?.mark === "*" && s[i + 2] === "*");
			if (single) span("italic", "*");
			else span("bold", "**");
			continue;
		}
		if (c === "_") {
			span("italic", "_");
			continue;
		}
		if (two === "~~") {
			span("strike", "~~");
			continue;
		}
		if (two === "||") {
			span("spoiler", "||");
			continue;
		}
		if (c === "[" || two === "![") {
			if (find("link") >= 0) text(c);
			else {
				const mark = images && c === "!" ? "![" : c;
				if (mark === "!") text(mark);
				else {
					open.push({ mark, kind: "link", children: [] });
					i += mark.length;
				}
			}
			continue;
		}
		if (c === "]") {
			const n = find("link");
			if (n < 0) {
				text(c);
				continue;
			}
			const o = open[n]!;
			const raw = s[i + 1] === "(" ? target(s, i + 2) : null;
			const url = raw === null ? null : o.mark === "![" ? safeImageURL(raw) : safeURL(raw);
			if (raw === null || url === null || (o.children.length === 0 && n === open.length - 1 && o.mark === "[")) {
				// It goes on being text, and what was opened inside of it stays open.
				open.splice(n, 1);
				const to = open[n - 1]?.children ?? root;
				to.push({ type: "text", text: o.mark });
				if (n === open.length) for (const child of o.children) add(child);
				else to.push(...o.children);
				text(c);
				continue;
			}
			drop(n + 1);
			open.pop();
			if (o.mark === "![") add({ type: "image", src: url, alt: plainText(o.children) });
			else add({ type: "link", href: url, children: o.children });
			i += raw.length + 3;
			continue;
		}
		text(at(plainRun, s, i)?.[0] ?? c);
	}
	drop(0);
	return root;
}

/** What is between the parentheses of a link, those in pairs included. */
function target(s: string, from: number): string | null {
	let depth = 0;
	for (let i = from; i < s.length && i - from <= maxURL; i++) {
		const c = s[i]!;
		if (c <= " ") return null;
		if (c === "(" && ++depth > 32) return null;
		if (c === ")" && depth-- === 0) return s.slice(from, i);
	}
	return null;
}

/** Takes off what belongs to the sentence and not to the link, as the server does for previews. */
function trimLink(raw: string, plain: boolean): string {
	const cut = plain ? -1 : raw.indexOf("](");
	if (cut > 0) raw = raw.slice(0, cut);
	const count = { "(": 0, ")": 0, "[": 0, "]": 0 };
	for (const c of raw) if (c in count) count[c as "("]++;
	let end = raw.length;
	for (; end > 0; end--) {
		const c = raw[end - 1]!;
		if (".,;:!?'*_~|".includes(c)) continue;
		if (c === ")" && count[")"] > count["("]) count[")"]--;
		else if (c === "]" && count["]"] > count["["]) count["]"]--;
		else break;
	}
	return raw.slice(0, end);
}

function plainText(nodes: Inline[]): string {
	return nodes
		.map((n) => {
			if ("children" in n) return plainText(n.children);
			if (n.type === "text" || n.type === "code") return n.text;
			if (n.type === "emoji") return `:${n.name}:`;
			return " ";
		})
		.join("");
}
