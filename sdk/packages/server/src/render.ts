import { toText } from '@lesomnus/flux-content';
import { bareTag, countText, drawStill, inScript, type Strings } from '@lesomnus/flux-elements/static';

/** What everybody may read of a room, for `initial` of the hooks of flux-react and of `room.list()`. It passes through JSON. */
export interface CommentsData {
	readonly board: string;
	readonly room: string;
	readonly order: 'new' | 'old' | 'top';
	readonly limit: number;
	/** What the message server answered of the room, and as the first page. */
	readonly info: object;
	readonly page: object;
	/** The first page of replies, by the id of the root. */
	readonly threads: Readonly<Record<string, object>>;
	/** When it was read, in ms since 1970, and for how many seconds a browser need not read it again. */
	readonly at: number;
	readonly maxAge: number;
}

interface Where {
	/** Where this server reaches the message server, such as `http://flux.internal:8080`. */
	url: string;
	/** Where browsers reach it, when that is another address. */
	publicUrl?: string;
	/** One that everybody may read. */
	board: string;
	/** The language of the texts and dates, `en` by default. English and Korean are built in. */
	lang?: string;
	/** Texts in place of the built-in ones, as `configure()` of the elements takes them. */
	strings?: Record<string, string>;
	/** Further attributes of the tags, such as `theme` or `reactions`. */
	attributes?: Record<string, string>;
	/** For how many seconds browsers use what is read here before they read it themselves. 60 by default. */
	maxAge?: number;
	/** How long the message server may take, in ms, before the page goes on without. 2000 by default. */
	timeout?: number;
	fetch?: typeof fetch;
}

export interface RenderCommentsOptions extends Where {
	room: string;
	/** `new` by default. It becomes the `sort` of the tag. */
	order?: 'new' | 'old' | 'top';
	/** How many comments, 20 by default and 100 at most. */
	limit?: number;
	/** Of how many comments the replies are shown, 20 of each. 10 by default; each is one more read. */
	replies?: number;
	/**
	 * What the comments are about, for search engines: an object of schema.org, such as
	 * `{ '@type': 'BlogPosting', headline, url }`. A `WebPage` by default.
	 */
	subject?: Record<string, unknown>;
	/** The nonce of the page's Content-Security-Policy, where styles need one. */
	nonce?: string;
}

export interface RenderedComments {
	/** Null when the message server could not be asked. */
	data: CommentsData | null;
	/** The `<flux-comments>` tag, with the comments in it unless there is no `data`. */
	html: string;
	/** For search engines, as an object, and as the `<script>` to put into the page. Null and empty without `data`. */
	jsonLd: Record<string, unknown> | null;
	jsonLdScript: string;
	/** Why there is no `data`. The page works all the same: the tag reads the comments in the browser. */
	error: Error | null;
}

interface Wire {
	id: string;
	ts: string;
	sender?: { id: string; kind: string; name: string } | null;
	body?: string | null;
	files?: { name: string }[] | null;
	held?: boolean;
	redacted?: boolean;
	reply_count?: number;
	score?: number;
}
interface WirePage {
	events: Wire[];
}

/** The message server refused, and will the next time: the options are wrong. */
class Refused extends Error {}

const THREAD = 20;

/**
 * Reads the comments of a page and draws them on the server: they are there before any
 * script is, for search engines, and `<flux-comments>` goes on from them in the browser.
 * The board has to be one that everybody may read.
 *
 * It rejects when an option is wrong or the board is not public. When the message server
 * does not answer it does not: `html` is the tag alone then, and `error` says why.
 */
export async function renderComments(options: RenderCommentsOptions): Promise<RenderedComments> {
	const { url, publicUrl = url, board, room, order = 'new', limit = 20, replies = 10, lang = 'en', maxAge = 60 } = options;
	if (!room || room === '.' || room === '..') throw new TypeError('room is not a name of a room');
	const attributes = { ...options.attributes, room, lang, ...(order === 'new' ? {} : { sort: order }) };
	const path = `/v1/boards/${encodeURIComponent(board)}/rooms/${encodeURIComponent(room)}`;
	const read = reader(options);
	let data: CommentsData;
	try {
		const at = Date.now();
		const [info, page] = await Promise.all([
			read<object>(path),
			read<WirePage>(`${path}/events?view=messages&order=${order}&limit=${Math.min(Math.max(1, limit), 100)}`),
		]);
		const roots = page.events.filter((e) => (e.reply_count ?? 0) > 0).slice(0, replies);
		const threads = await Promise.all(
			roots.map(async ({ id }) => [id, await read<object>(`${path}/events?view=messages&order=old&limit=${THREAD}&thread=${id}`)] as const),
		);
		data = { board, room, order, limit, info, page, threads: Object.fromEntries(threads), at, maxAge };
	} catch (e) {
		if (e instanceof Refused) throw e;
		const error = e instanceof Error ? e : new Error(String(e));
		return { data: null, html: bareTag('flux-comments', { url: publicUrl, board, ...attributes }), jsonLd: null, jsonLdScript: '', error };
	}
	const jsonLd = describe(data, options.subject);
	return {
		data,
		html: drawStill(data, { url: publicUrl, board, attributes, strings: options.strings as Partial<Strings>, nonce: options.nonce }),
		jsonLd,
		jsonLdScript: `<script type="application/ld+json">${inScript(jsonLd)}</script>`,
		error: null,
	};
}

/** The object of schema.org with the comments below it. */
function describe(data: CommentsData, subject: Record<string, unknown> = {}): Record<string, unknown> {
	const threads = data.threads as Record<string, WirePage>;
	type Drawn = { format?: 'plain' | 'markdown' };
	const info = data.info as { render?: Drawn; content?: Drawn }; // `content` is of a server from before v0.1.0
	const format = (info.render ?? info.content)?.format ?? 'markdown';
	const read = (body: string) => (format === 'plain' ? body : toText(body, { format, urls: false, name: () => 'someone' }));
	const one = (e: Wire): Record<string, unknown> | null => {
		const below = (threads[e.id]?.events ?? []).map(one).filter((c) => c !== null);
		const more = below.length > 0 ? { comment: below } : {};
		const counted = (e.reply_count ?? 0) > 0 ? { commentCount: e.reply_count } : {};
		const text = (e.body && read(e.body)) || (e.files ?? []).map((f) => f.name).join(', ');
		if (e.redacted || e.held || !text) {
			// It is there for the replies alone.
			return below.length > 0 ? { '@type': 'Comment', creativeWorkStatus: 'Deleted', datePublished: e.ts, ...counted, ...more } : null;
		}
		const likes = e.score ?? 0;
		return {
			'@type': 'Comment',
			text,
			datePublished: e.ts,
			author: { '@type': e.sender?.kind === 'system' ? 'Organization' : 'Person', name: e.sender?.name || 'Anonymous' },
			...(likes > 0
				? { interactionStatistic: { '@type': 'InteractionCounter', interactionType: 'https://schema.org/LikeAction', userInteractionCount: likes } }
				: {}),
			...counted,
			...more,
		};
	};
	const comment = (data.page as WirePage).events.map(one).filter((c) => c !== null);
	return {
		'@context': 'https://schema.org',
		'@type': 'WebPage',
		...subject,
		commentCount: (data.info as { messages?: number }).messages ?? 0,
		...(comment.length > 0 ? { comment } : {}),
	};
}

export interface RenderCountsOptions extends Where {
	rooms: readonly string[];
	/** The number alone, without "comments". */
	plain?: boolean;
}

export interface RenderedCounts {
	/** `initial` of `useCounts` in flux-react. Null when the message server could not be asked. */
	initial: { counts: { room: string; messages: number; headSeq: number; lastActivity: string | null }[]; at: number; maxAge: number } | null;
	/** How many messages a room has, or null. */
	count(room: string): number | null;
	/** The `<flux-count>` tag with the number in it, or empty when it is not known. */
	html(room: string): string;
	error: Error | null;
}

/** Counts the comments of a list of pages, 100 with one read, for `<flux-count>`. */
export async function renderCounts(options: RenderCountsOptions): Promise<RenderedCounts> {
	const { url, publicUrl = url, board, lang = 'en', plain = false, maxAge = 60 } = options;
	const rooms = [...new Set(options.rooms)].sort();
	const read = reader(options);
	const at = Date.now();
	let initial: RenderedCounts['initial'] = null;
	let error: Error | null = null;
	try {
		const parts: string[][] = [];
		for (let i = 0; i < rooms.length; i += 100) parts.push(rooms.slice(i, i + 100));
		const answers = await Promise.all(
			parts.map((names) =>
				read<{ rooms: { room: string; messages: number; head_seq: number; last_activity: string | null }[] }>(
					`/v1/boards/${encodeURIComponent(board)}/counts?${names.map((n) => `room=${encodeURIComponent(n)}`).join('&')}`,
				),
			),
		);
		const counts = answers.flatMap((a) => a.rooms).map((c) => ({ room: c.room, messages: c.messages, headSeq: c.head_seq, lastActivity: c.last_activity }));
		initial = { counts, at, maxAge };
	} catch (e) {
		if (e instanceof Refused) throw e;
		error = e instanceof Error ? e : new Error(String(e));
	}
	const known = new Map(initial?.counts.map((c) => [c.room, c.messages]));
	return {
		initial,
		count: (room) => known.get(room) ?? null,
		html: (room) => {
			const n = known.get(room);
			const attributes = { url: publicUrl, board, ...options.attributes, room, lang, ...(plain ? { plain: '' } : {}) };
			return bareTag('flux-count', attributes, n === undefined ? '' : countText(n, lang, plain, options.strings as Partial<Strings>));
		},
		error,
	};
}

function reader({ url, fetch: fetcher = globalThis.fetch, timeout = 2_000 }: Where): <T>(path: string) => Promise<T> {
	const base = url.replace(/\/+$/, '');
	if (!/^https?:\/\//.test(base)) throw new TypeError('url must begin with http:// or https://');
	const signal = AbortSignal.timeout(timeout);
	return async <T>(path: string) => {
		const res = await fetcher(base + path, { signal, headers: { Accept: 'application/json' } });
		if (res.ok) return (await res.json()) as T;
		const { error } = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
		const said = `flux answers ${res.status}: ${error?.message ?? res.statusText}`;
		if (res.status === 401) throw new Refused(`${said}. Only a board with public_read can be rendered on a server`);
		if (res.status >= 400 && res.status < 500 && res.status !== 429) throw new Refused(said);
		throw new Error(said);
	};
}
