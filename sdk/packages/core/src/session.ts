import { asFluxError, FluxError, isFluxError } from './errors.ts';
import type { Http } from './http.ts';
import { Value } from './store.ts';
import type { Board, Participant, Restriction, WireSession } from './types.ts';

/** What `flux.session` holds. */
export interface SessionSnapshot {
	/** `idle` until something needs a session, `error` when the last attempt to open one failed. */
	readonly status: 'idle' | 'opening' | 'open' | 'error';
	/** Who this client is; null for a reader and before the session opened. */
	readonly participant: Participant | null;
	/** Whether the board lets this participant write. A room may say otherwise: see `room.info()`. */
	readonly canWrite: boolean;
	readonly board: Board | null;
	/** Set when the visitor is banned from the board; the session is a reader's then. */
	readonly restriction: Restriction | null;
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

/** @internal Holds the board's session token and gets a new one when it is time. */
export class Sessions {
	readonly state = new Value<SessionSnapshot>({
		status: 'idle',
		participant: null,
		canWrite: false,
		board: null,
		restriction: null,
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
	/** Local time before which the server will not open a session. */
	#notBefore = 0;
	/** By how much the server's clock is ahead of the one here. */
	#ahead = 0;
	#ban: ReturnType<typeof setTimeout> | undefined;

	constructor(http: Http, board: string, identity: Identity) {
		this.#http = http;
		this.#board = board;
		this.#identity = identity;
	}

	get current(): Session | null {
		return this.#current;
	}

	/** What time it is for the server, to a second or so; the visitor's clock may be wrong. */
	readonly serverNow = (): number => Date.now() + this.#ahead;

	/** The server said how many seconds a token has left. */
	left(token: string, seconds: number): void {
		const s = this.#current;
		if (!s || s.token !== token || !(seconds >= 0)) return;
		const now = Date.now();
		const ttl = Math.max(1_000, seconds * 1_000);
		s.expires = now + ttl;
		s.renew = Math.min(s.renew, now + ttl * 0.9);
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
		clearTimeout(this.#ban);
		this.#current = null;
	}

	async #open(): Promise<Session> {
		if (this.#closed) throw new FluxError('closed', 'the client is closed');
		if (!this.#current) this.state.set({ ...this.state.getSnapshot(), status: 'opening', error: null });
		try {
			const wait = this.#notBefore - Date.now();
			if (wait > 0) throw new FluxError('rate_limited', 'too many sessions were opened', { retryAfter: wait });

			const body: Record<string, string> = { board: this.#board };
			const user = await this.#userToken();
			const seed = user ? null : this.#identity.seed();
			if (user) body['user_token'] = user;
			else if (seed) body['seed'] = seed;
			if (this.#identity.name) body['name'] = this.#identity.name;

			const open = (body: object) => this.#http.once<WireSession>({ method: 'POST', path: '/v1/session', body });
			let restriction: Restriction | null = null;
			const w = await open(body).catch(async (e: unknown) => {
				if (!isFluxError(e, 'banned')) throw e;
				// Whoever is banned may read as nobody. A board that makes somebody of
				// nobody would let them write again.
				const reader = await open({ board: this.#board });
				if (reader.participant) throw e;
				restriction = { code: 'banned', until: e.until ?? null };
				return reader;
			});
			if (this.#closed) throw new FluxError('closed', 'the client is closed');

			const now = Date.now();
			this.#ahead = Date.parse(w.expires_at) - w.expires_in * 1_000 - now || 0;
			// Never less than a second, or a session that is all but over would be
			// renewed without a pause.
			const s: Session = { token: w.token, expires: now, renew: Infinity };
			this.#current = s;
			this.left(w.token, w.expires_in);
			// A second more, since the server tells whole ones.
			const until = Date.parse((restriction as Restriction | null)?.until ?? '') - this.#ahead + 1_000;
			if (until < s.renew) s.renew = Math.max(until, now + 1_000);
			clearTimeout(this.#ban);
			// Nothing else may ask for a session while the page shows no form.
			if (until) this.#ban = setTimeout(() => void this.renew(s.token).catch(() => {}), s.renew - now);
			if (user || seed !== this.#beenAs) this.#been.clear();
			this.#beenAs = seed;
			if (w.participant) this.#been.add(w.participant.id);
			this.state.set({
				status: 'open',
				participant: w.participant ?? null,
				canWrite: w.can_write,
				board: {
					...w.board,
					features: {
						typing: w.board.features?.typing ?? false,
						presence: w.board.features?.presence ?? false,
						search: w.board.features?.search ?? false,
						roomList: w.board.features?.room_list ?? false,
						files: w.board.features?.files ?? false,
						notifications: w.board.features?.notifications ?? false,
					},
					files: w.board.files
						? { maxBytes: w.board.files.max_bytes, maxCount: w.board.files.max_count, types: w.board.files.types }
						: null,
				},
				restriction,
				error: null,
			});
			return s;
		} catch (e) {
			const error = asFluxError(e);
			if (error.code === 'rate_limited') this.#notBefore = Date.now() + (error.retryAfter ?? 0);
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
