import { asFluxError, FluxError } from './errors.ts';
import { Derived, type Store } from './store.ts';
import type { FluxEvent } from './types.ts';

/** What a search is asked with. */
export interface SearchQuery {
	/** `next` of the page before. */
	before?: string;
	/** 50 by default, 200 at most. */
	limit?: number;
	signal?: AbortSignal;
}

/** A message that was found. */
export interface SearchResult {
	readonly room: string;
	readonly event: FluxEvent;
	/**
	 * Where in `event.body` the words are, from and to, the first 20 of them: see
	 * {@link highlight}. None when only the name of a file has them.
	 */
	readonly matches: readonly (readonly [from: number, to: number])[];
}

/** One page of a search. */
export interface SearchPage {
	/** The newest first. There may be few of them, or none, on a page that is not the last. */
	readonly results: readonly SearchResult[];
	/** False while older messages are still being made ready to be found. */
	readonly complete: boolean;
	/** Pass it as `before` to read on; null on the last page, and only there. */
	readonly next: string | null;
}

/** A piece of a text, and whether it is what was looked for. */
export interface Segment {
	readonly text: string;
	readonly match: boolean;
}

/** Cuts a text where its matches begin and end, to draw them apart. */
export function highlight(body: string | null, matches: SearchResult['matches']): Segment[] {
	const text = body ?? '';
	const out: Segment[] = [];
	let at = 0;
	const put = (to: number, match: boolean) => {
		if (to > at) out.push({ text: text.slice(at, to), match });
		at = Math.max(at, to);
	};
	for (const [from, to] of [...matches].sort((a, b) => a[0] - b[0])) {
		put(Math.min(from, text.length), false);
		put(Math.min(to, text.length), true);
	}
	put(text.length, false);
	return out;
}

/** What {@link SearchList} takes. */
export interface SearchOptions {
	/** Only in this room. Without it, in all of the board. */
	room?: string;
	/** Results per page: 20 by default, 200 at most. */
	limit?: number;
	/** How long to wait for another keystroke before asking, in ms. 300 by default. */
	delay?: number;
}

/** What a {@link SearchList} holds. */
export interface SearchSnapshot {
	/** What is looked for now, without the space around it. */
	readonly query: string;
	/** The newest first, as they were when they were found. Those of the query before stay until the answer is there. */
	readonly results: readonly SearchResult[];
	/** `idle` when there is nothing to look for: without a query, and with one that the server finds no word in, such as a lone `"`. */
	readonly status: 'idle' | 'loading' | 'ready' | 'error';
	readonly error: FluxError | null;
	/** Whether there may be more. That holds also for no results: it was not all looked through. */
	readonly hasMore: boolean;
	readonly loadingMore: boolean;
	/** False while older messages are still being made ready to be found. */
	readonly complete: boolean;
}

/** How many pages with nothing on them are read for one call before the visitor is asked. */
const EMPTY_PAGES = 5;

/** A search as somebody types it: it waits for a pause, and drops the answers to what was typed before. */
export class SearchList implements Store<SearchSnapshot> {
	readonly #read: (q: string, o: SearchQuery) => Promise<SearchPage>;
	readonly #limit: number;
	readonly #delay: number;
	readonly #store: Derived<SearchSnapshot>;
	#query = '';
	#results: readonly SearchResult[] = [];
	#status: SearchSnapshot['status'] = 'idle';
	#error: FluxError | null = null;
	#next: string | null = null;
	#complete = true;
	#more: Promise<void> | null = null;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#abort = new AbortController();

	/** @internal */
	constructor(read: (q: string, o: SearchQuery) => Promise<SearchPage>, options: SearchOptions) {
		this.#read = read;
		this.#limit = options.limit ?? 20;
		this.#delay = options.delay ?? 300;
		this.#store = new Derived(() => ({
			query: this.#query,
			results: this.#results,
			status: this.#status,
			error: this.#error,
			hasMore: this.#next !== null,
			loadingMore: this.#more !== null,
			complete: this.#complete,
		}));
	}

	readonly getSnapshot = (): SearchSnapshot => this.#store.getSnapshot();
	readonly subscribe = (listener: () => void): (() => void) => this.#store.subscribe(listener);

	/** Looks for this instead: call it with every keystroke. The same again does nothing, unless it had failed. */
	search(query: string): void {
		const q = query.trim();
		if (q === this.#query && this.#status !== 'error') return;
		this.#cancel();
		this.#query = q;
		this.#error = null;
		this.#next = null;
		if (q) {
			this.#status = 'loading';
			this.#timer = setTimeout(() => void this.#run(true), this.#delay);
		} else {
			this.#status = 'idle';
			this.#results = [];
			this.#complete = true;
		}
		this.#store.invalidate();
	}

	/** Looks further. When there is nothing for a while it stops with `hasMore` still true. Never rejects. */
	loadMore(): Promise<void> {
		if (this.#more) return this.#more;
		if (this.#status !== 'ready' || this.#next === null) return Promise.resolve();
		const p = this.#run(false).finally(() => {
			if (this.#more !== p) return;
			this.#more = null;
			this.#store.invalidate();
		});
		this.#more = p;
		this.#store.invalidate();
		return p;
	}

	/** Empties it, and cancels what is on its way. */
	clear(): void {
		this.search('');
	}

	async #run(first: boolean): Promise<void> {
		const { signal } = this.#abort;
		let found: readonly SearchResult[] = first ? [] : this.#results;
		const had = found.length;
		let next = first ? null : this.#next;
		try {
			for (let n = 0; n < EMPTY_PAGES; n++) {
				const page = await this.#read(this.#query, { limit: this.#limit, signal, ...(next ? { before: next } : {}) });
				if (signal.aborted) return;
				found = [...found, ...page.results];
				next = page.next;
				this.#complete = page.complete;
				if (next === null || found.length > had) break;
			}
			this.#error = null;
			this.#status = 'ready';
		} catch (e) {
			if (signal.aborted) return;
			const error = asFluxError(e);
			// Such as a quote that was just opened: whoever types is not done, and nothing failed.
			const nothing = first && error.code === 'invalid';
			this.#error = nothing ? null : error;
			if (first) this.#status = nothing ? 'idle' : 'error';
			if (nothing) this.#complete = true;
		}
		this.#results = found;
		this.#next = next;
		this.#store.invalidate();
	}

	#cancel(): void {
		clearTimeout(this.#timer);
		this.#abort.abort(new FluxError('aborted', 'another search began'));
		this.#abort = new AbortController();
		this.#more = null;
	}
}
