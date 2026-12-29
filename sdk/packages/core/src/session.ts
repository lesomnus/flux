import { asFluxError, FluxError, isFluxError } from './errors.ts';
import { type Http, retrying } from './http.ts';
import { type CaptchaParams, type Challenge, challengeOf, type ProofSnapshot, type WireChallenge } from './proof.ts';
import { Value } from './store.ts';
import { type Board, renderOf, type Participant, type Restriction, type WireSession } from './types.ts';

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
	captcha?: ((params: CaptchaParams) => string | Promise<string>) | undefined;
	proofWorker?: string | false | undefined;
}

/** A kept session with less than this left is not worth taking up, in ms. */
const KEPT_MIN_MS = 60_000;

const unasked: ProofSnapshot = { status: 'none', kind: null, progress: 0, error: null };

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

	/** What the visitor has to prove before they write. */
	readonly proof = new Value<ProofSnapshot>(unasked);
	#challenge: Challenge | null = null;
	#proving: { done: Promise<void>; abort: AbortController; waiting: number } | null = null;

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
		this.#proving?.abort.abort();
	}

	/**
	 * Proves what the board asks of the visitor, if it asks for anything: once, for however many wait
	 * for it. When all of them have gone by their signals it stops. With `refused`, for want of a proof,
	 * the server is asked what it wants when nothing here knows of it.
	 */
	async prove(signal?: AbortSignal, refused = false): Promise<void> {
		const s = await this.get();
		if (signal?.aborted) throw new FluxError('aborted', 'aborted');
		if (!this.#challenge) {
			if (!refused) return;
			const { challenge } = await this.#ask(s);
			if (!challenge) return;
			this.#asked(challengeOf(challenge));
		}
		const { p, leave } = this.#join();
		if (!signal) return p.done;
		return new Promise((resolve, reject) => {
			const gone = () => {
				leave();
				reject(new FluxError('aborted', 'aborted'));
			};
			signal.addEventListener('abort', gone, { once: true });
			p.done.then(resolve, reject).finally(() => signal.removeEventListener('abort', gone));
		});
	}

	#join() {
		let p = this.#proving;
		if (!p) {
			const abort = new AbortController();
			p = this.#proving = { done: this.#prove(abort.signal).finally(() => (this.#proving = null)), abort, waiting: 0 };
			p.done.catch(() => {}); // those who wait hear of it
		}
		const mine = p;
		mine.waiting++;
		return { p: mine, leave: () => --mine.waiting === 0 && mine.abort.abort() };
	}

	#ask(s: Session): Promise<{ challenge: WireChallenge | null }> {
		return this.#http.once({ method: 'POST', path: '/v1/session/challenge', token: s.token, idle: true });
	}

	#asked(c: Challenge | null): void {
		this.#challenge = c;
		if (this.#proving) return;
		this.proof.set(c ? { status: 'needed', kind: c.kind, progress: 0, error: null } : unasked);
	}

	async #prove(signal: AbortSignal): Promise<void> {
		await null; // whoever began it is told first
		let wrong = 0;
		try {
			for (let c = this.#challenge; c; c = this.#challenge) {
				const { kind } = c;
				// The time that sending it takes is taken off.
				if (c.kind === 'pow' && c.expires - Date.now() < 10_000) {
					this.#challenge = challengeOf((await this.#ask(await this.get())).challenge);
					continue;
				}
				this.proof.set({ status: 'working', kind, progress: 0, error: null });
				const given = c.kind === 'pow' ? { puzzle: c.puzzle, solution: await this.#solve(c, signal) } : { captcha: await this.#captcha(c, signal) };
				if (signal.aborted) throw new FluxError('aborted', 'aborted');
				// It may have been renewed meanwhile, or be of somebody else now.
				const s = await this.get();
				if (this.#challenge?.kind !== kind) continue;
				try {
					const w = await this.#hand(s, given, c.kind === 'pow');
					if (this.#beenAs !== null) this.#keep(w);
					this.#adopt(w);
				} catch (e) {
					// The board may ask for something else by now.
					if (c.kind !== 'pow' || !isFluxError(e, 'invalid') || wrong++ > 0) throw e;
					this.#challenge = challengeOf((await this.#ask(s)).challenge);
				}
			}
			this.proof.set(unasked);
		} catch (e) {
			const error = this.#closed ? new FluxError('closed', 'the client is closed') : asFluxError(e);
			const kind = this.#challenge?.kind ?? null;
			if (!kind) return this.proof.set(unasked); // somebody else is here, who need not
			this.proof.set({ status: error.code === 'aborted' ? 'needed' : 'failed', kind, progress: 0, error: error.code === 'aborted' ? null : error });
			throw error;
		}
	}

	/** A solution can be given twice, a captcha's token not. */
	#hand(s: Session, given: object, again: boolean): Promise<WireSession> {
		return retrying(again ? 3 : 1, 500, undefined, this.#http.closing, () =>
			this.#http.once<WireSession>({ method: 'POST', path: '/v1/session/proof', body: given, token: s.token, idle: true }),
		);
	}

	async #solve(c: Challenge & { kind: 'pow' }, signal: AbortSignal): Promise<string> {
		const { solve } = await import('./pow.ts');
		let told = 0;
		return solve(c, {
			signal,
			worker: this.#identity.proofWorker,
			onProgress: (tried) => {
				if (signal.aborted || Date.now() - told < 100) return;
				told = Date.now();
				// How likely it was to be found by now.
				this.proof.set({ status: 'working', kind: 'pow', progress: 1 - Math.exp(-tried / 2 ** c.difficulty), error: null });
			},
		});
	}

	async #captcha({ provider, siteKey }: Challenge & { kind: 'captcha' }, signal: AbortSignal): Promise<string> {
		const { captcha } = this.#identity;
		const none = (why: string, cause?: unknown) => new FluxError('forbidden', why, { reason: 'challenge', cause });
		if (!captcha) throw none(`the board asks for a captcha of ${provider}, and the client was given no \`captcha\``);
		// A widget that nobody answers does not hold who left.
		const token = await new Promise<string>((resolve, reject) => {
			signal.addEventListener('abort', () => reject(new FluxError('aborted', 'aborted')), { once: true });
			(async () => captcha({ provider, siteKey, signal }))().then(resolve, (e: unknown) => reject(none('the captcha failed', e)));
		});
		if (!token) throw none('the captcha gave no token');
		return token;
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
			// What was proven with the one before stays proven, for the same participant.
			if (!user && this.#current) body['session'] = this.#current.token;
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

			if (user || seed !== this.#beenAs) this.#been.clear();
			this.#beenAs = seed;
			return this.#adopt(w, restriction);
		} catch (e) {
			const error = asFluxError(e);
			if (error.code === 'rate_limited') this.#notBefore = Date.now() + (error.retryAfter ?? 0);
			this.state.set({ ...this.state.getSnapshot(), status: 'error', error });
			throw error;
		}
	}

	#adopt(w: WireSession, restriction: Restriction | null = null): Session {
		const now = Date.now();
		this.#ahead = Date.parse(w.expires_at) - w.expires_in * 1_000 - now || 0;
		// Never less than a second, or a session that is all but over would be
		// renewed without a pause.
		const s: Session = { token: w.token, expires: now, renew: Infinity };
		this.#current = s;
		this.left(w.token, w.expires_in);
		// A second more, since the server tells whole ones.
		const until = Date.parse(restriction?.until ?? '') - this.#ahead + 1_000;
		if (until < s.renew) s.renew = Math.max(until, now + 1_000);
		clearTimeout(this.#ban);
		this.#asked(challengeOf(w.challenge));
		// They signed in, say.
		if (!this.#challenge) this.#proving?.abort.abort();
		// Nothing else may ask for a session while the page shows no form.
		if (until) this.#ban = setTimeout(() => void this.renew(s.token).catch(() => {}), s.renew - now);
		if (w.participant) this.#been.add(w.participant.id);
		const { member_rooms, direct, content: _, ...board } = w.board;
		this.state.set({
			status: 'open',
			participant: w.participant ?? null,
			canWrite: w.can_write,
			board: {
				...board,
				presence: { list: board.presence?.list ?? 'off' },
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
				render: renderOf(w.board),
				access: w.board.access ?? 'open',
				memberRooms: member_rooms ?? null,
				direct: direct ? { from: direct.from, maxPeople: direct.max_people, staff: direct.staff } : null,
			},
			restriction,
			error: null,
		});
		return s;
	}

	async #userToken(): Promise<string | null> {
		try {
			return (await this.#identity.userToken?.()) || null;
		} catch (e) {
			throw new FluxError('unavailable', 'the userToken function failed', { cause: e });
		}
	}
}
