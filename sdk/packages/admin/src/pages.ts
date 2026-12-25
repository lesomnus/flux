/** One page of a list. */
export interface Page<T> {
	readonly items: readonly T[];
	/** Pass it as `cursor` to go on from here; null on the last page. */
	readonly next: string | null;
}

/** One page of a search. */
export interface SearchPage<T> extends Page<T> {
	/** False while older messages are still being made ready to be found. */
	readonly complete: boolean;
}

/** One page of the events of a room. */
export interface EventsPage<T> extends Page<T> {
	/**
	 * True for a conversation of which staff read only what has open reports and what is
	 * around it. That is all of it then, the oldest first, whatever was asked for.
	 */
	readonly onlyReported: boolean;
}

/**
 * A list that is read page by page as it is walked. Nothing is read before
 * something is asked of it, and every walk begins at the start.
 *
 * ```ts
 * for await (const room of board.rooms({ order: 'recent' })) { ... } // all of them
 * const { items, next } = await board.rooms({ limit: 20, cursor }).page(); // one screen
 * ```
 */
export class Pages<T, P extends Page<T> = Page<T>> implements AsyncIterable<T> {
	readonly #read: (cursor: string | undefined) => Promise<P>;
	readonly #cursor: string | undefined;

	/** @internal */
	constructor(read: (cursor: string | undefined) => Promise<P>, cursor?: string) {
		this.#read = read;
		this.#cursor = cursor;
	}

	/** Reads the first page: the one at the query's `cursor`. */
	page(): Promise<P> {
		return this.#read(this.#cursor);
	}

	/** Walks the pages. */
	async *pages(): AsyncGenerator<P, void, undefined> {
		let cursor = this.#cursor;
		for (;;) {
			const page = await this.#read(cursor);
			yield page;
			if (page.next === null) return;
			cursor = page.next;
		}
	}

	/** Walks the items of every page. */
	async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
		for await (const page of this.pages()) yield* page.items;
	}

	/** Reads up to `max` items into an array. */
	async take(max: number): Promise<T[]> {
		const out: T[] = [];
		if (max <= 0) return out;
		for await (const item of this) if (out.push(item) >= max) break;
		return out;
	}
}
