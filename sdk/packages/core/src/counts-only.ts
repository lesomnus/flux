import { CountList, Counter } from './counts.ts';
import { Http, retrying } from './http.ts';
import { baseURL } from './util.ts';

/** What {@link createCounts} takes. They are as for `createFlux`. */
export interface CountsOptions {
	url: string;
	board: string;
	fetch?: typeof fetch;
	/** The first pause before a failed read is tried again, in ms. 500 by default. */
	retryDelay?: number;
}

/**
 * Counts rooms and does nothing else, for a page with counts alone: a bundler leaves the rest of the
 * client out. It has neither session nor socket, so the board has to have public reads, and a count
 * changes with `refresh()` only. Returns `countList` as a client has it.
 */
export function createCounts({ url, board, fetch: fetcher, retryDelay = 500 }: CountsOptions): (names: readonly string[]) => CountList {
	const http = new Http(baseURL(url), fetcher ?? ((...args) => globalThis.fetch(...args)));
	const counter = new Counter(
		{
			get: async <T>(path: string, query: Record<string, string | number | readonly string[] | undefined> | undefined, signal: AbortSignal | undefined) => ({
				answer: await retrying(3, retryDelay, signal, http.closing, () => http.once<T>({ method: 'GET', path, query: query ?? {}, signal })),
				shared: true,
				as: null,
			}),
		},
		`/v1/boards/${encodeURIComponent(board)}/counts`,
	);
	return (names) => new CountList(counter, names);
}
