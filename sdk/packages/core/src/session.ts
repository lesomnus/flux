import { asFluxError, FluxError } from './errors.ts';
import type { Http } from './http.ts';
import { Value } from './store.ts';
import type { Board, Participant, WireSession } from './types.ts';

/** What `flux.session` holds. */
export interface SessionSnapshot {
	/** `idle` until something needs a session, `error` when the last attempt to open one failed. */
	readonly status: 'idle' | 'opening' | 'open' | 'error';
	/** Who this client is; null for a reader and before the session opened. */
	readonly participant: Participant | null;
	/** Whether the board lets this participant write. A room may say otherwise: see `room.info()`. */
	readonly canWrite: boolean;
	readonly board: Board | null;
	readonly error: FluxError | null;
}

/** @internal */
export interface Session {
	token: string;
	/** Local time after which the token should not be used. */
	expires: number;
	/** Local time to renew it at. */
	renew: number;
}

/** @internal */
export interface Identity {
	seed(): string | null;
	userToken?: (() => string | null | undefined | Promise<string | null | undefined>) | undefined;
	name?: string | undefined;
}

const HOUR = 3_600_000;

/** @internal Holds the board's session token and gets a new one when it is time. */
export class Sessions {
	readonly state = new Value<SessionSnapshot>({
		status: 'idle',
		participant: null,
		canWrite: false,
		board: null,
		error: null,
	});

	/**
	 * Every participant this visitor has been without signing in or out: more than
	 * one on a board that makes a new one for each session.
	 */
	readonly #been = new Set<string>();
	/** The seed `#been` is for; null while the site vouches for the visitor. */
	#beenAs: string | null = null;

	readonly #http: Http;
	readonly #board: string;
	readonly #identity: Identity;
	#current: Session | null = null;
	#opening: Promise<Session> | null = null;
	#closed = false;

	constructor(http: Http, board: string, identity: Identity) {
		this.#http = http;
		this.#board = board;
		this.#identity = identity;
	}

	get current(): Session | null {
		return this.#current;
	}

	get participant(): Participant | null {
		return this.state.getSnapshot().participant;
	}

	/** Whether `id` is this visitor, now or in an earlier session. */
	isMe(id: string | undefined): boolean {
		return id !== undefined && this.#been.has(id);
	}

	/** A session that is good to use, opened or renewed when needed. */
	async get(): Promise<Session> {
		const s = this.#current;
		if (s && Date.now() < s.renew) return s;
		try {
			return await this.renew();
		} catch (e) {
			// The old one still works for a while: a failed renewal is not an outage.
			if (s && Date.now() < s.expires && asFluxError(e).retryable) return s;
			throw e;
		}
	}

	/**
	 * Opens a new session. With `stale`, only when that token is still the one in
	 * use, so that several calls refused at once renew once.
	 */
	renew(stale?: string): Promise<Session> {
		if (this.#opening) return this.#opening;
		if (stale !== undefined && this.#current && this.#current.token !== stale) {
			return Promise.resolve(this.#current);
		}
		const p = this.#open().finally(() => {
			this.#opening = null;
		});
		this.#opening = p;
		return p;
	}

	close(): void {
		this.#closed = true;
		this.#current = null;
	}

	async #open(): Promise<Session> {
		if (this.#closed) throw new FluxError('closed', 'the client is closed');
		if (!this.#current) this.state.set({ ...this.state.getSnapshot(), status: 'opening', error: null });
		try {
			const body: Record<string, string> = { board: this.#board };
			const user = await this.#userToken();
			const seed = user ? null : this.#identity.seed();
			if (user) body['user_token'] = user;
			else if (seed) body['seed'] = seed;
			if (this.#identity.name) body['name'] = this.#identity.name;

			const w = await this.#http.once<WireSession>({ method: 'POST', path: '/v1/session', body });
			if (this.#closed) throw new FluxError('closed', 'the client is closed');

			const now = Date.now();
			let ttl = Date.parse(w.expires_at) - now;
			// Only an absolute time is given, so a wrong clock here gives a wrong
			// lifetime. When it is absurd, assume the hour the protocol names and
			// let a 401 correct it.
			if (!(ttl > 0)) ttl = HOUR;
			ttl = Math.min(ttl, 24 * HOUR);
			const s: Session = { token: w.token, expires: now + ttl, renew: now + ttl * 0.9 };
			this.#current = s;
			if (user || seed !== this.#beenAs) this.#been.clear();
			this.#beenAs = seed;
			if (w.participant) this.#been.add(w.participant.id);
			this.state.set({
				status: 'open',
				participant: w.participant ?? null,
				canWrite: w.can_write,
				board: w.board,
				error: null,
			});
			return s;
		} catch (e) {
			const error = asFluxError(e);
			this.state.set({ ...this.state.getSnapshot(), status: 'error', error });
			throw error;
		}
	}

	async #userToken(): Promise<string | null> {
		try {
			return (await this.#identity.userToken?.()) || null;
		} catch (e) {
			throw new FluxError('unavailable', 'the userToken function failed', { cause: e });
		}
	}
}
