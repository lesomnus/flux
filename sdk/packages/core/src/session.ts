import { asFluxError, FluxError, isFluxError } from './errors.ts';
import type { Http } from './http.ts';
import { Value } from './store.ts';
import { type Board, contentOf, type Participant, type Restriction, type WireSession } from './types.ts';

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

/**
 * Where the session of an anonymous visitor is kept between two starts of an app.
 * What it is given is a secret, good for an hour or so; what it gives must be of the
 * same server, board and seed.
 */
export interface SessionKeeper {
	/** What was saved last, or null. */
	load(): string | null | Promise<string | null>;
	/** Null when there is none to keep. */
	save(session: string | null): void | Promise<void>;
}

/** @internal */
export interface Identity {
	seed(): string | null | Promise<string | null>;
	keeper?: SessionKeeper | undefined;
	userToken?: (() => string | null | undefined | Promise<string | null | undefined>) | undefined;
	name?: string | undefined;
}

/** A kept session with less than this left is not worth taking up, in ms. */
const KEPT_MIN_MS = 60_000;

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
	/** A kept session is looked for once, before any other is opened. */
	#looked = false;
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
			return await this.#once(!this.#looked);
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
		return this.#once(false);
	}

	#once(kept: boolean): Promise<Session> {
		return (this.#opening ??= this.#open(kept).finally(() => {
			this.#opening = null;
		}));
	}

	/** The kept session, as the server would tell of it now. */
	async #kept(): Promise<WireSession | null> {
		try {
			const kept = JSON.parse((await this.#identity.keeper?.load()) ?? 'null') as (WireSession & { until: number }) | null;
			const left = (kept?.until ?? 0) - Date.now();
			// One that lasts longer than it was given for is of a clock that was set back.
			return kept && left > KEPT_MIN_MS && left <= kept.expires_in * 1_000 ? { ...kept, expires_in: left / 1_000 } : null;
		} catch {
			return null; // unreadable is the same as absent
		}
	}

	#keep(w: WireSession | null): void {
		const { keeper } = this.#identity;
		if (!keeper) return;
		const save = async () => keeper.save(w && JSON.stringify({ ...w, until: Date.now() + w.expires_in * 1_000 }));
		save().catch(() => {}); // the next start opens one
	}

	close(): void {
		this.#closed = true;
		clearTimeout(this.#ban);
		this.#current = null;
	}

	async #open(mayKeep: boolean): Promise<Session> {
		this.#looked = true;
		if (this.#closed) throw new FluxError('closed', 'the client is closed');
		if (!this.#current) this.state.set({ ...this.state.getSnapshot(), status: 'opening', error: null });
		try {
			const wait = this.#notBefore - Date.now();
			if (wait > 0) throw new FluxError('rate_limited', 'too many sessions were opened', { retryAfter: wait });

			const body: Record<string, string> = { board: this.#board };
			const user = await this.#userToken();
			const seed = user ? null : await this.#identity.seed();
			if (user) body['user_token'] = user;
			else if (seed) body['seed'] = seed;
			if (this.#identity.name) body['name'] = this.#identity.name;

			const open = (body: object) => this.#http.once<WireSession>({ method: 'POST', path: '/v1/session', body, idle: true });
			let restriction: Restriction | null = null;
			const kept = mayKeep && seed ? await this.#kept() : null;
			const w = kept ?? await open(body).catch(async (e: unknown) => {
				if (!isFluxError(e, 'banned')) throw e;
				// Whoever is banned may read as nobody. A board that makes somebody of
				// nobody would let them write again.
				const reader = await open({ board: this.#board });
				if (reader.participant) throw e;
				restriction = { code: 'banned', until: e.until ?? null };
				return reader;
			});
			if (this.#closed) throw new FluxError('closed', 'the client is closed');
			// A site's user may be another one at the next start, and a ban may be over.
			if (!kept && !user) this.#keep(seed && !restriction ? w : null);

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
			const { member_rooms, direct, ...board } = w.board;
			this.state.set({
				status: 'open',
				participant: w.participant ?? null,
				canWrite: w.can_write,
				board: {
					...board,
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
					content: contentOf(w.board.content),
					access: w.board.access ?? 'open',
					memberRooms: member_rooms ?? null,
					direct: direct ? { from: direct.from, maxPeople: direct.max_people, staff: direct.staff } : null,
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
