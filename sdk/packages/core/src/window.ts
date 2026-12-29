import { about, type Heard, type Reaction, RoomMessages } from './changes.ts';
import { asFluxError, type FluxError } from './errors.ts';
import { Derived, type Store } from './store.ts';
import type { LogPage } from './timeline.ts';
import type { FluxEvent, Message, Participant } from './types.ts';

/** The message to look around: a `Message`, or the `event` of a search result. */
export interface WindowTarget {
	readonly id: string;
	/** Where in the room it is. The server finds none by its id alone. */
	readonly seq: number | null;
}

/** What a room's `around()` takes. */
export interface WindowOptions {
	/**
	 * How much of the log is read at once, on each side: 50 by default, 100 at most. These are events, and
	 * reactions and edits among them show nothing by themselves.
	 */
	limit?: number;
}

/** What a {@link MessageWindow} holds. */
export interface WindowSnapshot {
	/** In seq order, replies inside threads included, 300 at most. */
	readonly messages: readonly Message[];
	/**
	 * `idle` until `load()`. `gone` when the message is not there any more, for the visitor at least: it was deleted, hidden
	 * or removed by retention, or the room began again. There are no messages then. `error` when it could not be read.
	 */
	readonly status: 'idle' | 'loading' | 'ready' | 'gone' | 'error';
	/** Why the last read failed; what was there before stays when that was one of older or newer messages. */
	readonly error: FluxError | null;
	/** Whether there is nothing older than these. */
	readonly atStart: boolean;
	/** Whether there was nothing newer when that was read, nor was heard of since. */
	readonly atEnd: boolean;
	readonly loadingOlder: boolean;
	readonly loadingNewer: boolean;
}

/** @internal What a window needs of its room. */
export interface WindowHost {
	/** Reads a page of the log, ascending. */
	read(q: { after?: number; before?: number; limit: number }): Promise<LogPage>;
	message(e: FluxEvent): Message;
	me(): Participant | null;
	isMe(id: string | undefined): boolean;
	reactionOf(id: string): Reaction | undefined;
	reveal(id: string, seq: number): void;
	veil(m: Message): Message;
	attach(window: MessageWindow): () => void;
}

interface Held {
	m: Message;
	/** It sums up the events about it until this seq, and those with the seqs in `counted`. */
	asOf: number;
	counted: Set<number>;
}

/** The most messages that are held. */
const MOST = 300;
const MAX_PAGE = 100;
/** How many pages without a message are read for one call. */
const EMPTY_PAGES = 5;

type Way = 'older' | 'newer';

/**
 * The messages around one of them, however far back it is: two reads, and one or some more for each `loadOlder()` and
 * `loadNewer()`. It is apart from the timeline and moves no read position. While it is listened to and the room is
 * live, what is about its messages changes them in place; new messages are not put in, but `atEnd` turns false.
 */
export class MessageWindow extends RoomMessages implements Store<WindowSnapshot> {
	/** The id of the message it is around. */
	readonly target: string;
	readonly #seq: number | null;
	readonly #host: WindowHost;
	readonly #limit: number;
	readonly #store: Derived<WindowSnapshot>;

	#held: Held[] = [];
	/** The seqs of the first and the last event that were read, or of the first and last message that is still held. */
	#lo = 0;
	#hi = 0;
	#atStart = false;
	#atEnd = false;
	/** Which life of the room it is of. */
	#generation: string | null | undefined;
	#status: WindowSnapshot['status'] = 'idle';
	#error: FluxError | null = null;
	#gen = 0;
	#first: Promise<void> | null = null;
	readonly #more: Record<Way, Promise<void> | null> = { older: null, newer: null };
	/** What was heard while something is being read, which may have been read before it. */
	#crossing: Heard[] = [];
	/** Whom it was read for. */
	#by: string | undefined;
	#listeners = 0;
	#detach: (() => void) | null = null;

	/** @internal */
	constructor(host: WindowHost, target: WindowTarget, options: WindowOptions) {
		super();
		this.#host = host;
		this.target = target.id;
		this.#seq = target.seq;
		this.#limit = Math.min(MAX_PAGE, options.limit ?? 50);
		this.#store = new Derived(() => ({
			messages: this.#held.map(({ m }) => host.veil(m)),
			status: this.#status,
			error: this.#error,
			atStart: this.#atStart,
			atEnd: this.#atEnd,
			loadingOlder: this.#more.older !== null,
			loadingNewer: this.#more.newer !== null,
		}));
	}

	/** The window now. The same object until something changes. */
	readonly getSnapshot = (): WindowSnapshot => this.#store.getSnapshot();

	/** Calls `listener` when the snapshot changed. The window hears of the room while somebody listens. */
	readonly subscribe = (listener: () => void): (() => void) => {
		if (this.#listeners++ === 0) this.#detach = this.#host.attach(this);
		const stop = this.#store.subscribe(listener);
		let stopped = false;
		return () => {
			if (stopped) return;
			stopped = true;
			stop();
			if (--this.#listeners > 0) return;
			this.#detach?.();
			this.#detach = null;
		};
	};

	/** Reads the message and what is around it, unless that was done. Never rejects: see `status` and `error` in the snapshot. */
	load(): Promise<void> {
		if (this.#first) return this.#first;
		return this.#status === 'ready' || this.#status === 'gone' ? Promise.resolve() : this.refresh();
	}

	/** Begins again around the message. Never rejects. */
	refresh(): Promise<void> {
		this.#reset('loading');
		const seq = this.#seq;
		if (seq === null) {
			this.#reset('gone');
			return Promise.resolve();
		}
		const gen = this.#gen;
		const limit = this.#limit;
		this.#by = this.#host.me()?.id;
		// The message itself is the first of the second page, or it is not there.
		const p: Promise<void> = Promise.all([this.#host.read({ before: seq, limit }), this.#host.read({ after: seq - 1, limit })])
			.then(
				([older, newer]) => {
					if (gen !== this.#gen) return;
					const e = newer.events[0];
					const m = e?.id === this.target && e.type === 'm.message' ? this.#host.message(e) : null;
					if (!m || m.redacted || (m.hidden && !m.mine) || older.generation !== newer.generation) return this.#reset('gone');
					this.#status = 'ready';
					this.#generation = newer.generation;
					this.#by ??= this.#host.me()?.id;
					this.#lo = this.#hi = seq;
					this.#take(newer, 'newer');
					this.#take(older, 'older');
				},
				(e: unknown) => {
					if (gen === this.#gen) this.#reset('error', asFluxError(e));
				},
			)
			.then((): Promise<void> | void => {
				// It began again meanwhile, and whoever waits wants to know how that went.
				if (this.#first !== p) return this.#first ?? undefined;
				this.#first = null;
				this.#settled();
			});
		this.#first = p;
		return p;
	}

	/** Reads older messages in. Past 300 the newest go, and can be read again. Never rejects. */
	loadOlder(): Promise<void> {
		return this.#atStart ? Promise.resolve() : this.#read('older');
	}

	/** Reads newer messages in, also those that came since `atEnd`. Past 300 the oldest go, and can be read again. Never rejects. */
	loadNewer(): Promise<void> {
		return this.#read('newer');
	}

	#read(way: Way): Promise<void> {
		const going = this.#more[way];
		if (going) return going;
		if (this.#status !== 'ready') return Promise.resolve();
		const gen = this.#gen;
		const edge = () => (way === 'older' ? this.#lo : this.#hi);
		const run = async () => {
			for (let i = 0; i < EMPTY_PAGES; i++) {
				const from = edge();
				const page = await this.#host.read({ [way === 'older' ? 'before' : 'after']: from, limit: this.#limit });
				// Also when what this would follow on was let go of.
				if (gen !== this.#gen || from !== edge()) return;
				if (page.generation !== this.#generation) return this.#reset('gone');
				this.#error = null;
				this.#take(page, way);
				if ((way === 'older' ? this.#atStart : this.#atEnd) || page.events.some((e) => e.type === 'm.message')) return;
			}
		};
		const p: Promise<void> = run()
			.catch((e: unknown) => {
				if (gen === this.#gen) this.#error = asFluxError(e);
			})
			.then((): Promise<void> | void => {
				// It began again meanwhile.
				if (this.#more[way] !== p) return this.#first ?? undefined;
				this.#more[way] = null;
				this.#settled();
			});
		this.#more[way] = p;
		this.#store.invalidate();
		return p;
	}

	#take({ events, head }: LogPage, way: Way): void {
		// A page that is not full is the last one.
		const last = events.length < this.#limit;
		const fresh: Held[] = [];
		for (const e of events) if (e.type === 'm.message') fresh.push({ m: this.#host.message(e), asOf: head ?? e.seq, counted: new Set() });
		if (way === 'older') {
			this.#lo = events[0]?.seq ?? this.#lo;
			this.#atStart = last;
			this.#held = [...fresh, ...this.#held];
			if (this.#held.length > MOST) {
				this.#held = this.#held.slice(0, MOST);
				this.#hi = this.#held.at(-1)!.m.seq!;
				this.#atEnd = false;
			}
		} else {
			this.#hi = events.at(-1)?.seq ?? this.#hi;
			this.#atEnd = last || this.#hi >= (head ?? Infinity);
			this.#held = [...this.#held, ...fresh];
			if (this.#held.length > MOST) {
				this.#held = this.#held.slice(-MOST);
				this.#lo = this.#held[0]!.m.seq!;
				this.#atStart = false;
			}
		}
		// The log does not say which reactions are the visitor's, but has them.
		for (const e of events) if (e.type === 'm.reaction' && !e.redacted && e.target && e.key !== null && this.#host.isMe(e.sender?.id)) this.markMine(e.target, e.key);
		for (const h of this.#crossing) this.#apply(h);
	}

	/** @internal An event of the room, possibly more than once. */
	receive(event: FluxEvent, message: () => Message): void {
		// Asked for now, since the room forgets a reaction once it is taken back.
		const reaction = event.type === 'm.redaction' && event.target ? this.#host.reactionOf(event.target) : undefined;
		const heard = { event, message, reaction };
		if (this.#first || this.#more.older || this.#more.newer) this.#crossing.push(heard);
		this.#apply(heard);
	}

	#apply(h: Heard): void {
		const { seq } = h.event;
		if (h.event.type === 'm.message') this.hears(seq);
		for (const [id, change] of about(h, this.#host)) {
			const held = this.#held.find(({ m }) => m.id === id);
			if (!held || seq <= held.asOf || held.counted.has(seq)) continue;
			held.counted.add(seq);
			this.change(id, change);
		}
	}

	/** @internal There is something at this seq, or up to it. */
	hears(seq: number): void {
		if (!this.#atEnd || seq === Infinity || seq <= this.#hi) return;
		this.#atEnd = false;
		this.#store.invalidate();
	}

	/** @internal */
	find(id: string): Message | undefined {
		return this.#held.find(({ m }) => m.id === id)?.m;
	}

	/** @internal */
	protected change(id: string, fn: (m: Message) => Message): void {
		const held = this.#held.find(({ m }) => m.id === id);
		if (!held) return;
		const now = fn(held.m);
		if (now === held.m) return;
		held.m = now;
		this.#store.invalidate();
	}

	/** @internal */
	invalidate(): void {
		this.#store.invalidate();
	}

	/** @internal The viewer is somebody else now, who may see other things. */
	viewerChanged(): void {
		if (this.#status === 'idle') return;
		if (this.#by !== undefined && !this.#host.isMe(this.#by)) return void this.refresh();
		this.#by = this.#host.me()?.id;
		for (const { m } of this.#held) this.change(m.id, () => (m.mine === this.#host.isMe(m.sender?.id) ? m : { ...m, mine: !m.mine }));
	}

	/** @internal The room was deleted and is empty. */
	emptied(): void {
		if (this.#status !== 'idle') this.#reset('gone');
	}

	/** @internal The room is not for the visitor any more: nothing of it is kept. */
	shut(error: FluxError): void {
		if (this.#status !== 'idle') this.#reset('error', error);
	}

	/** @internal The room was deleted and has been written again, or the visitor was let in. */
	restarted(): void {
		if (this.#status !== 'idle') void this.refresh();
	}

	/** Lets go of all of it. What is being read is not taken any more. */
	#reset(status: WindowSnapshot['status'], error: FluxError | null = null): void {
		this.#gen++;
		this.#first = this.#more.older = this.#more.newer = null;
		this.#crossing = [];
		this.#held = [];
		this.#atStart = this.#atEnd = false;
		this.#status = status;
		this.#error = error;
		this.#store.invalidate();
	}

	#settled(): void {
		if (!this.#first && !this.#more.older && !this.#more.newer) this.#crossing = [];
		this.#store.invalidate();
	}
}
