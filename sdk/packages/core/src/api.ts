import { isFluxError } from './errors.ts';
import { type Http, type Request, retrying } from './http.ts';
import type { Sessions } from './session.ts';

/** @internal */
export interface Answer<T> {
	answer: T;
	/** It was read without a session, so a cache may have kept it for a while. */
	shared: boolean;
	/** The participant it was read as. */
	as: string | null;
}

/** @internal Reading and calling with whatever session there is, or with none where that will do. */
export class Api {
	readonly http: Http;
	readonly sessions: Sessions;
	readonly retryDelay: number;
	/** Whether reads go without a session. */
	#bare: boolean;

	constructor(http: Http, sessions: Sessions, options: { retryDelay: number; bare: boolean }) {
		this.http = http;
		this.sessions = sessions;
		this.retryDelay = options.retryDelay;
		this.#bare = options.bare;
	}

	/** Whether reads go without a session, so that they are the same for everybody. */
	get bare(): boolean {
		return this.#bare;
	}

	/** Makes a call with the session's token, and once more with a new one after a 401. */
	async authed<T>(call: (token: string) => Promise<T>): Promise<T> {
		const s = await this.sessions.get();
		try {
			return await call(s.token);
		} catch (e) {
			if (!isFluxError(e, 'unauthenticated')) throw e;
			return call((await this.sessions.renew(s.token)).token);
		}
	}

	/**
	 * Makes a write that the board may ask a proof for, and once more when it was refused for the lack of
	 * one. It goes around the tries of the write, so that nobody is shown a captcha for each of them.
	 */
	async proven<T>(write: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		// What keeps a session from being opened is for the tries of the write.
		await this.sessions.get().catch(() => {});
		if (this.sessions.current) await this.sessions.prove(signal);
		try {
			return await write();
		} catch (e) {
			if (!isFluxError(e, 'forbidden') || e.reason !== 'challenge') throw e;
			await this.sessions.prove(signal, true);
			return write();
		}
	}

	/**
	 * Reads. With `mine` the answer has something about the caller, who is named
	 * when a session is open; with `session` it is about nothing else, and one is
	 * opened.
	 */
	get<T>(
		path: string,
		query: Request['query'],
		signal: AbortSignal | undefined,
		opts: { mine?: boolean; fresh?: boolean; session?: boolean; tries?: number } = {},
	): Promise<Answer<T>> {
		return retrying(opts.tries ?? 3, this.retryDelay, signal, this.http.closing, async () => {
			const r: Request = { method: 'GET', path, query: query ?? {}, fresh: opts.fresh ?? false, signal };
			// A read that must be fresh carries the token so a shared cache lets it by.
			if (this.#bare && !opts.session && !opts.fresh && !(opts.mine && this.sessions.current)) {
				try {
					return { answer: await this.http.once<T>(r), shared: true, as: null };
				} catch (e) {
					if (!isFluxError(e, 'unauthenticated')) throw e;
					this.#bare = false;
				}
			}
			let as: string | null = null;
			const answer = await this.authed((token) => {
				as = this.sessions.participant?.id ?? null;
				return this.http.once<T>({ ...r, token });
			});
			return { answer, shared: false, as };
		});
	}
}
