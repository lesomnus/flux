import { asFluxError, FluxError, type WireError, wireError } from './errors.ts';
import { backoff, sleep } from './util.ts';

/** @internal */
export interface Request {
	method: 'GET' | 'POST' | 'PUT' | 'DELETE';
	path: string;
	query?: Record<string, string | number | readonly string[] | undefined>;
	body?: unknown;
	token?: string | null;
	/** Ask the browser's cache not to answer. */
	fresh?: boolean;
	signal?: AbortSignal | undefined;
}

const TIMEOUT_MS = 15_000;
/** A server that asks to wait longer than this is not waited for: the caller hears of it. */
const MAX_WAIT_MS = 30_000;

/** @internal */
export class Http {
	readonly #base: string;
	/** @internal */
	readonly fetch: typeof fetch;

	constructor(base: string, fetcher: typeof fetch) {
		this.#base = base;
		this.fetch = fetcher;
	}

	/** Makes one attempt. */
	async once<T>(r: Request): Promise<T> {
		let url = this.#base + r.path;
		const q = new URLSearchParams();
		for (const [k, v] of Object.entries(r.query ?? {})) {
			if (typeof v === 'object') for (const x of v) q.append(k, x);
			else if (v !== undefined) q.append(k, String(v));
		}
		// Not `size`, which older URLSearchParams lack, as those of React Native did.
		const search = q.toString();
		if (search) url += `?${search}`;

		const headers: Record<string, string> = {};
		if (r.token) headers['Authorization'] = `Bearer ${r.token}`;
		if (r.body !== undefined) headers['Content-Type'] = 'application/json';

		const abort = new AbortController();
		const stop = () => abort.abort();
		if (r.signal?.aborted) throw new FluxError('aborted', 'aborted');
		r.signal?.addEventListener('abort', stop, { once: true });
		const timer = setTimeout(stop, TIMEOUT_MS);
		try {
			const res = await this.fetch(url, {
				method: r.method,
				headers,
				signal: abort.signal,
				// The token goes in a header; a cookie would only be refused by CORS.
				credentials: 'omit',
				...(r.fresh ? { cache: 'no-store' as const } : {}),
				...(r.body !== undefined ? { body: JSON.stringify(r.body) } : {}),
			});
			const text = await res.text();
			let json: unknown;
			try {
				json = text ? JSON.parse(text) : undefined;
			} catch {
				json = undefined;
			}
			if (!res.ok) {
				const after = Number(res.headers.get('Retry-After'));
				throw wireError((json as { error?: WireError } | null | undefined)?.error, {
					status: res.status,
					...(after > 0 ? { retryAfter: after * 1000 } : {}),
				});
			}
			if (json === undefined && r.method !== 'PUT') {
				throw new FluxError('unavailable', 'the answer was not JSON', { status: res.status });
			}
			return json as T;
		} catch (e) {
			if (r.signal?.aborted) throw new FluxError('aborted', 'aborted', { cause: e });
			if (abort.signal.aborted) throw new FluxError('network', 'timed out', { cause: e });
			throw asFluxError(e);
		} finally {
			clearTimeout(timer);
			r.signal?.removeEventListener('abort', stop);
		}
	}
}

/** @internal Calls `fn` again, a few times, while it fails with something that may pass. */
export async function retrying<T>(
	attempts: number,
	minDelay: number,
	signal: AbortSignal | undefined,
	fn: (attempt: number) => Promise<T>,
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await fn(attempt);
		} catch (e) {
			const err = asFluxError(e);
			if (!err.retryable || attempt + 1 >= attempts || (err.retryAfter ?? 0) > MAX_WAIT_MS) throw err;
			await sleep(Math.max(err.retryAfter ?? 0, backoff(attempt, minDelay, 10_000)), signal);
		}
	}
}
