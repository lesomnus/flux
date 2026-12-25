import type { FluxError } from './errors.ts';
import type { SessionSnapshot } from './session.ts';
import { Derived, type Store } from './store.ts';
import {
	allows,
	type BoardContent,
	type FluxEvent,
	type Message,
	type Policy,
	type Restriction,
	type RoomChange,
	type RoomInfo,
} from './types.ts';

/** How long after a read that found the site restricted it is asked again; up to a fifth more. */
const LOOK_AGAIN_MS = 300_000;

/** What `room.state` holds. */
export interface RoomSnapshot {
	/** What `room.info()` read last; null until then. */
	readonly info: RoomInfo | null;
	/** Why the last read failed. `info` stays what it was, but is null with `not_member`: the room is not for the visitor. */
	readonly error: FluxError | null;
	/** Staff closed the room: it takes nothing but redactions. */
	readonly closed: boolean;
	/**
	 * Whether to show a form. Until a session is open it is what an anonymous
	 * visitor may do; the server has the last word.
	 */
	readonly canWrite: boolean;
	readonly canReact: boolean;
	readonly canPin: boolean;
	/** Whether to offer to make a poll. */
	readonly canPoll: boolean;
	/** Whether the visitor may vote in polls that are open. */
	readonly canVote: boolean;
	/** What messages may have in them; null until a session is open or the room was read. */
	readonly content: BoardContent | null;
	/**
	 * The pinned messages, the last pinned first; none until the room was read.
	 * They follow pins, edits and redactions that this page hears of. Their
	 * reactions are those there were when they were read.
	 */
	readonly pins: readonly Message[];
	/**
	 * That the visitor is muted or banned here, and until when; or that it is a conversation of two, of
	 * whom one blocks the other. While the socket is
	 * open the server tells when staff change it; otherwise it shows when the room is
	 * read again, and that is at the end of it and when a write is refused.
	 */
	readonly restriction: Restriction | null;
}

/** Readers of a room that staff changed ask again within this time, in ms, not all at once. */
const SPREAD_MS = 1_000;
const STANDING_MS = 300;
/** How many events are kept that an answer read before them may lack. */
const HEARD = 200;
const PINNING = new Set(['m.pin', 'm.unpin', 'm.edit', 'm.redaction', 'm.hold', 'm.release']);
const MAX_TIMEOUT = 2 ** 31 - 1;
const none: readonly Message[] = [];

/** @internal */
export class RoomState implements Store<RoomSnapshot> {
	readonly #session: Store<SessionSnapshot>;
	readonly #serverNow: () => number;
	readonly #read: () => Promise<unknown>;
	readonly #find: (id: string) => Message | undefined;
	readonly #veil: (m: Message) => Message;
	readonly #store = new Derived(() => this.#compute());

	#info: RoomInfo | null = null;
	/** Whose rights `#info` tells; null when nobody asked, or it is out of date. */
	#as: string | null = null;
	#error: FluxError | null = null;
	#restriction: Restriction | null = null;
	/** Events that may change the pins, with the message on a pin when it is known here. */
	#heard: { event: FluxEvent; message: Message | undefined }[] = [];
	/** The furthest read position told. */
	#readSeq = 0;
	#reads = 0;
	#applied = 0;
	#reread: ReturnType<typeof setTimeout> | undefined;
	#end: ReturnType<typeof setTimeout> | undefined;
	#disposed = false;

	constructor(
		session: Store<SessionSnapshot>,
		serverNow: () => number,
		read: () => Promise<unknown>,
		find: (id: string) => Message | undefined,
		veil: (m: Message) => Message,
	) {
		this.#session = session;
		this.#serverNow = serverNow;
		this.#read = read;
		this.#find = find;
		this.#veil = veil;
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
				this.#info = { ...outcome, readSeq: Math.max(outcome.readSeq, as === null ? 0 : this.#readSeq) };
				this.#as = as;
				this.#error = null;
				if (as !== null || outcome.refused) this.#restrict(outcome.refused ?? this.#unexplained(outcome, as));
			}
			if (this.#restriction?.code === 'restricted') this.#lookAgain();
			this.#applied = n;
			this.invalidate();
		};
	}

	/**
	 * The policies let this participant write and the server does not. Between two people it is that one blocks
	 * the other, unless nobody may on the board; elsewhere nobody may for now, and only a refusal says why.
	 */
	#unexplained(info: RoomInfo, as: string | null): Restriction | null {
		const me = this.#session.getSnapshot().participant;
		if (!me || me.id !== as || info.closed) return null;
		if ((info.canWrite || !allows(info.write, me)) && (info.canReact || !allows(info.react, me))) return null;
		if (this.#restriction?.code === 'restricted') return this.#restriction;
		if (info.direct?.people.length === 2 && this.#session.getSnapshot().canWrite) return { code: 'blocked', until: null };
		return { code: 'restricted', until: null, reason: null };
	}

	/** Nobody tells when a site is let write again. */
	#lookAgain(): void {
		clearTimeout(this.#end);
		if (!this.#disposed) this.#end = setTimeout(() => this.reread(SPREAD_MS), LOOK_AGAIN_MS * (1 + Math.random() / 5));
	}

	/** Whether it was read, or somebody tried to. */
	get asked(): boolean {
		return this.#reads > 0 || this.#info !== null;
	}

	get info(): RoomInfo | null {
		return this.#info;
	}

	/** The room is not for the visitor any more. An answer that is on its way is of before. */
	shut(error: FluxError): void {
		this.#applied = ++this.#reads;
		clearTimeout(this.#reread);
		this.forget();
		this.#restrict(null);
		this.#info = null;
		this.#as = null;
		this.#error = error;
		this.invalidate();
	}

	/** What a server read already, unless something is known. */
	prime(info: RoomInfo): void {
		if (this.#info) return;
		this.#info = info;
		this.invalidate();
	}

	/** Reads again what was read before, if it was, after `least` ms and up to `spread` more. */
	reread(spread = SPREAD_MS, least = 0): void {
		if (!this.#info || this.#disposed) return;
		clearTimeout(this.#reread);
		this.#reread = setTimeout(() => void this.#read().catch(() => {}), least + Math.random() * spread);
	}

	changed({ deleted, ...policy }: RoomChange): void {
		if (!this.#info) return;
		if (deleted) this.forget();
		const empty = { headSeq: 0, floorSeq: 1, readSeq: 0, messages: 0, pins: [] };
		this.#info = { ...this.#info, ...policy, ...(deleted ? empty : {}) };
		this.#as = null;
		this.invalidate();
		this.reread();
	}

	/** The room is in another life than what was heard. */
	forget(): void {
		this.#heard = [];
		this.#readSeq = 0;
	}

	/** The read position moved, maybe in another tab, and maybe told late. */
	readTo(seq: number): void {
		if (seq <= this.#readSeq) return;
		this.#readSeq = seq;
		if (!this.#info || seq <= this.#info.readSeq) return;
		this.#info = { ...this.#info, readSeq: seq };
		this.invalidate();
	}

	/** An event of the room, possibly more than once. */
	heard(event: FluxEvent): void {
		if (!PINNING.has(event.type) || !event.target || this.#heard.some((h) => h.event.id === event.id)) return;
		const message =
			event.type === 'm.pin'
				? (this.#find(event.target) ?? this.#info?.pins.find((p) => p.id === event.target))
				: undefined;
		this.#heard.push({ event, message });
		if (this.#heard.length > HEARD) this.#heard.shift();
		// Hidden messages are no pins for as long.
		if ((event.type === 'm.pin' && !message) || event.type === 'm.release') this.reread();
		this.invalidate();
	}

	#pins(info: RoomInfo): readonly Message[] {
		let pins = info.pins;
		const later = this.#heard.filter((h) => h.event.seq > info.headSeq);
		for (const { event: e, message } of later.sort((a, b) => a.event.seq - b.event.seq)) {
			if (e.type === 'm.edit') {
				pins = pins.map((p) => (p.id === e.target ? { ...p, body: e.body ?? '', content: e.content, edited: true } : p));
			} else if (e.type !== 'm.release') {
				pins = pins.filter((p) => p.id !== e.target);
				if (e.type === 'm.pin' && message && !message.redacted && !message.hidden) pins = [message, ...pins];
			}
		}
		return pins.filter((p) => !p.expiresAt || Date.parse(p.expiresAt) > this.#serverNow());
	}

	/** The server refused something. */
	refused(error: FluxError): void {
		const { code } = error;
		if (code === 'muted' || code === 'banned') this.#restrict({ code, until: error.until ?? null });
		else if (code === 'restricted') {
			this.#restrict({ code, until: null, reason: error.reason ?? null });
			// What was read before may still say that one may write.
			this.#lookAgain();
		} else if (code !== 'forbidden') return;
		this.reread(0);
	}

	/** Staff changed what the visitor may do. A server that did not hear of it yet may answer. */
	standing(): void {
		this.reread(200, STANDING_MS);
	}

	/** The server took something, which it does of nobody it restricts, but for what is taken back on a site that is. */
	wrote(type: string): void {
		if (!this.#restriction || ((this.#restriction.code === 'restricted' || this.#restriction.code === 'blocked') && type === 'm.redaction')) return;
		this.#restrict(null);
		this.reread(0);
	}

	viewerChanged(): void {
		this.#readSeq = 0;
		this.#restrict(null);
		this.reread(0);
	}

	dispose(): void {
		this.#disposed = true;
		clearTimeout(this.#reread);
		clearTimeout(this.#end);
	}

	#restrict(r: Restriction | null): void {
		const was = this.#restriction;
		if (r?.code === was?.code && r?.until === was?.until && r?.reason === was?.reason) return;
		clearTimeout(this.#end);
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
		const canWrite = may(info?.write, info?.canWrite);
		const canReact = may(info?.react, info?.canReact);
		const content = session.board?.content ?? info?.content ?? null;
		return {
			info,
			error: this.#error,
			closed: info?.closed ?? false,
			canWrite,
			canReact,
			canPoll: canWrite && (content?.polls?.create ?? false),
			canVote: canReact && (content?.polls?.vote ?? false),
			content,
			canPin: canWrite && may('writers', info?.canPin),
			pins: info ? this.#pins(info).map(this.#veil) : none,
			restriction,
		};
	}
}

/** @internal The state for somebody of whom nothing is known, as a server draws it. */
export function stateOf(info: RoomInfo): RoomSnapshot {
	const may = (policy: Policy): boolean => !info.closed && policy === 'anyone';
	return {
		info,
		error: null,
		closed: info.closed,
		canWrite: may(info.write),
		canReact: may(info.react),
		canPin: false,
		canPoll: may(info.write) && (info.content.polls?.create ?? false),
		canVote: may(info.react) && (info.content.polls?.vote ?? false),
		content: info.content,
		pins: info.pins,
		restriction: null,
	};
}
