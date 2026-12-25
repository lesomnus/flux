import type { FluxError } from './errors.ts';
import type { SessionSnapshot } from './session.ts';
import { Derived, type Store } from './store.ts';
import { allows, type Policy, type Restriction, type RoomChange, type RoomInfo } from './types.ts';

/** What `room.state` holds. */
export interface RoomSnapshot {
	/** What `room.info()` read last; null until then. */
	readonly info: RoomInfo | null;
	/** Why the last read failed. `info` stays what it was. */
	readonly error: FluxError | null;
	/** Staff closed the room: it takes nothing but redactions. */
	readonly closed: boolean;
	/**
	 * Whether to show a form. Until a session is open it is what an anonymous
	 * visitor may do; the server has the last word.
	 */
	readonly canWrite: boolean;
	readonly canReact: boolean;
	/**
	 * That the visitor is muted or banned here, and until when. The server says so
	 * only when it refuses something, so a mute shows with the first write after it.
	 */
	readonly restriction: Restriction | null;
}

/** Readers of a room that staff changed ask again within this time, in ms, not all at once. */
const SPREAD_MS = 1_000;
const MAX_TIMEOUT = 2 ** 31 - 1;

/** @internal */
export class RoomState implements Store<RoomSnapshot> {
	readonly #session: Store<SessionSnapshot>;
	readonly #serverNow: () => number;
	readonly #read: () => Promise<unknown>;
	readonly #store = new Derived(() => this.#compute());

	#info: RoomInfo | null = null;
	/** Whose rights `#info` tells; null when nobody asked, or it is out of date. */
	#as: string | null = null;
	#error: FluxError | null = null;
	#restriction: Restriction | null = null;
	#reads = 0;
	#applied = 0;
	#reread: ReturnType<typeof setTimeout> | undefined;
	#end: ReturnType<typeof setTimeout> | undefined;
	#disposed = false;

	constructor(session: Store<SessionSnapshot>, serverNow: () => number, read: () => Promise<unknown>) {
		this.#session = session;
		this.#serverNow = serverNow;
		this.#read = read;
	}

	readonly getSnapshot = (): RoomSnapshot => this.#store.getSnapshot();
	readonly subscribe = (listener: () => void): (() => void) => this.#store.subscribe(listener);

	invalidate(): void {
		this.#store.invalidate();
	}

	/** A read begins; what it returns takes the outcome. An answer to an earlier read than the last is ignored. */
	reading(): (outcome: RoomInfo | FluxError, as?: string | null) => void {
		const n = ++this.#reads;
		return (outcome, as = null) => {
			if (n < this.#applied) return;
			if (outcome instanceof Error) {
				if (outcome.code === 'aborted') return;
				this.#error = outcome;
			} else {
				this.#info = outcome;
				this.#as = as;
				this.#error = null;
				if (outcome.canWrite || outcome.canReact) this.#restrict(null);
			}
			this.#applied = n;
			this.invalidate();
		};
	}

	/** Reads again what was read before, if it was. */
	reread(spread = SPREAD_MS): void {
		if (!this.#info || this.#disposed) return;
		clearTimeout(this.#reread);
		this.#reread = setTimeout(() => void this.#read().catch(() => {}), Math.random() * spread);
	}

	changed({ deleted, ...policy }: RoomChange): void {
		if (!this.#info) return;
		this.#info = { ...this.#info, ...policy, ...(deleted ? { headSeq: 0, floorSeq: 1, readSeq: 0 } : {}) };
		this.#as = null;
		this.invalidate();
		this.reread();
	}

	/** The server refused something. */
	refused(error: FluxError): void {
		const { code } = error;
		if (code === 'muted' || code === 'banned') this.#restrict({ code, until: error.until ?? null });
		else if (code !== 'forbidden') return;
		this.reread(0);
	}

	/** The server took something, which it does of nobody it restricts. */
	wrote(): void {
		if (!this.#restriction) return;
		this.#restrict(null);
		this.reread(0);
	}

	viewerChanged(): void {
		this.#restrict(null);
		this.reread(0);
	}

	dispose(): void {
		this.#disposed = true;
		clearTimeout(this.#reread);
		clearTimeout(this.#end);
	}

	#restrict(r: Restriction | null): void {
		clearTimeout(this.#end);
		if (r === this.#restriction) return;
		this.#restriction = r;
		if (r?.until && !this.#disposed) this.#waitFor(Date.parse(r.until));
		this.invalidate();
	}

	#waitFor(end: number): void {
		// A second more, since that is how well the server's clock is known.
		const left = Math.max(0, end - this.#serverNow()) + 1_000;
		this.#end = setTimeout(
			() => {
				if (left > MAX_TIMEOUT) return this.#waitFor(end);
				this.#restrict(null);
				this.reread(0);
			},
			Math.min(left, MAX_TIMEOUT),
		);
	}

	#compute(): RoomSnapshot {
		const info = this.#info;
		const session = this.#session.getSnapshot();
		const me = session.participant;
		const restriction = this.#restriction ?? session.restriction;
		const may = (policy: Policy | undefined, answer: boolean | undefined): boolean => {
			if (!policy || restriction || info?.closed) return false;
			if (!session.board) return policy === 'anyone'; // no session was opened yet
			return me !== null && me.id === this.#as ? answer === true : allows(policy, me);
		};
		return {
			info,
			error: this.#error,
			closed: info?.closed ?? false,
			canWrite: may(info?.write, info?.canWrite),
			canReact: may(info?.react, info?.canReact),
			restriction,
		};
	}
}
