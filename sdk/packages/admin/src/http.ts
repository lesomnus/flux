import { answered, FluxAdminError } from './errors.ts';
import type { Page } from './pages.ts';

/** @internal */
export type Query = Record<string, string | number | undefined>;

/** @internal */
export interface Call {
	method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
	path: string;
	query?: Query;
	body?: unknown;
	signal?: AbortSignal | undefined;
	timeout?: number;
}

const TIMEOUT_MS = 15_000;
const RETRY_MS = 300;

/** @internal */
export class Http {
	readonly #base: string;
	readonly #token: (refused?: string) => string | Promise<string>;
	readonly #fetch: typeof fetch;
	readonly #retries: number;

	constructor(base: string, token: (refused?: string) => string | Promise<string>, fetcher: typeof fetch, retries: number) {
		this.#base = base;
		this.#token = token;
		this.#fetch = fetcher;
		this.#retries = retries;
	}

	/** Makes a call; one that only reads is made again when it may help. */
	async call<T>(c: Call): Promise<T> {
		let token = await this.#token();
		let renewed = false;
		for (let tried = 0; ; tried++) {
			try {
				return await this.#once<T>(c, token);
			} catch (e) {
				if (e instanceof FluxAdminError && e.code === 'unauthenticated' && !renewed) {
					// Nothing was done, so a change can be asked for again as well.
					renewed = true;
					const next = await this.#token(token);
					if (next === token) throw e;
					token = next;
					continue;
				}
				const again = e instanceof FluxAdminError && e.retryable && (c.method ?? 'GET') === 'GET';
				if (!again || tried >= this.#retries) throw e;
				const wait = RETRY_MS * 2 ** tried * (0.5 + Math.random() / 2);
				await new Promise((r) => setTimeout(r, Math.max(e.retryAfter ?? 0, wait)));
			}
		}
	}

	/** Reads a page of the list that the answer has under `name`. */
	async page<T>(name: string, c: Call): Promise<Page<T>> {
		const { [name]: items, next } = await this.call<Record<string, unknown>>(c);
		return { items: items as T[], next: (next as string | undefined) || null };
	}

	async #once<T>({ method = 'GET', path, query = {}, body, signal, timeout = TIMEOUT_MS }: Call, token: string): Promise<T> {
		const q = new URLSearchParams();
		for (const [k, v] of Object.entries(query)) if (v !== undefined) q.set(k, String(v));

		const gone = () => new FluxAdminError('aborted', 'aborted', { cause: signal?.reason });
		if (signal?.aborted) throw gone();
		const abort = new AbortController();
		const stop = () => abort.abort();
		signal?.addEventListener('abort', stop, { once: true });
		const timer = setTimeout(stop, timeout);
		try {
			const res = await this.#fetch(`${this.#base}/v1/admin${path}${q.size > 0 ? `?${q}` : ''}`, {
				method,
				headers: {
					Authorization: `Bearer ${token}`,
					...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
				},
				credentials: 'omit',
				signal: abort.signal,
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
			const text = await res.text();
			let json: unknown;
			try {
				json = text ? JSON.parse(text) : undefined;
			} catch {
				json = undefined;
			}
			if (!res.ok) throw answered(res.status, json);
			if (res.status !== 204 && (typeof json !== 'object' || json === null)) {
				throw new FluxAdminError('unavailable', 'the answer was not JSON', { status: res.status });
			}
			return camel(json) as T;
		} catch (e) {
			if (e instanceof FluxAdminError) throw e;
			if (signal?.aborted) throw gone();
			const message = abort.signal.aborted ? 'timed out' : e instanceof Error ? e.message : String(e);
			throw new FluxAdminError('network', message, { cause: e });
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener('abort', stop);
		}
	}
}

/** Fields whose keys are not names of the protocol but somebody's data. */
const opaque = new Set(['content', 'reactions']);

/** Names every field the way this package's types do. */
function camel(v: unknown): unknown {
	if (Array.isArray(v)) return v.map(camel);
	if (typeof v !== 'object' || v === null) return v;
	return Object.fromEntries(
		Object.entries(v).map(([k, x]) => [
			k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
			opaque.has(k) ? x : camel(x),
		]),
	);
}

/** @internal A name as one segment of a path. */
export function segment(name: string | number): string {
	const s = String(name);
	// These would name another path.
	if (s === '' || s === '.' || s === '..') {
		throw new FluxAdminError('invalid', `${JSON.stringify(s)} is not a name`);
	}
	return encodeURIComponent(s);
}
