import { asFluxError, FluxError } from './errors.ts';
import { type Outgoing, outgoingView, weave } from './outbox.ts';
import { Derived, type Store } from './store.ts';
import { type Known, TimelineState } from './timeline-state.ts';
import type { FluxEvent, Message, Participant } from './types.ts';
import { backoff, sleep } from './util.ts';

/** What `room.timeline` holds. */
export interface TimelineSnapshot {
	/**
	 * Messages in seq order, replies inside threads included, then the ones this
	 * client is still sending. A message that did not change is the same object
	 * as in the snapshot before, so a memoised row need not render.
	 */
	readonly messages: readonly Message[];
	/**
	 * `idle` before anybody subscribed. `live` when it follows the room.
	 * `reconnecting` when it stopped for a while and will catch up. `error` when
	 * it will not go on by itself.
	 */
	readonly status: 'idle' | 'loading' | 'live' | 'reconnecting' | 'error';
	readonly error: FluxError | null;
	/** Whether there is older history to page in. */
	readonly hasMore: boolean;
	readonly loadingMore: boolean;
	/** The newest seq the timeline has applied; what to pass to `markRead`. */
	readonly headSeq: number;
}

/** How a timeline is kept. */
export interface TimelineOptions {
	/** Events per page, both for the first one and for older ones. 50 by default, 200 at most. */
	pageSize?: number;
	/**
	 * When more events than this were missed, the timeline does not fetch them all:
	 * it starts over from the newest page. 2000 by default.
	 */
	maxCatchUp?: number;
	/** When it holds more events than this it forgets the oldest tenth; they can be paged in again. 10000 by default. */
	maxEvents?: number;
	/**
	 * How long a live event that is missing may be late before it is asked for over HTTP, in ms;
	 * up to half as much again is added by chance. 150 by default. What the server says was
	 * missed, as after a reconnect, is read at once.
	 */
	gapDelay?: number;
}

/** @internal A page of the log, ascending. */
export interface LogPage {
	events: FluxEvent[];
	/** Where the room's head was when the page was read. */
	head: number | null;
	/** Which life of the room it is of. */
	generation?: string | null | undefined;
}

/** @internal What a timeline needs of its room. */
export interface TimelineHost extends Known {
	read(q: { after?: number; before?: number; limit: number }): Promise<LogPage>;
	closing: AbortSignal;
	me(): Participant | null;
	isMe(id: string | undefined): boolean;
	outbox: Map<string, Outgoing>;
	/** An event was applied; they come in seq order and once. */
	applied(e: FluxEvent): void;
	/** The newest page was read, on opening or after too much was missed: all there is after the seq `from`. */
	loaded(events: readonly FluxEvent[], from: number): void;
	/** A message is shown again, and its text has to be read. */
	reveal(id: string, seq: number): void;
	/** The room was deleted and began again: what was known of it is void. */
	restarted(): void;
	/** A message as the visitor sees it, who may block its sender. */
	veil(m: Message): Message;
}

const FILL_PAGE = 200;
/** A busy room renders once per frame, not once per event. */
const FRAME_MS = 16;
/** How often to ask again when the answer lacks events the socket spoke of. */
const STALE_TRIES = 4;
/** Over how long the readers of a deleted room spread their looks at it, in ms. */
const LOOK_SPREAD_MS = 500;

/** A room's messages, kept up to date while the room is subscribed. */
export class Timeline implements Store<TimelineSnapshot> {
	readonly #host: TimelineHost;
	readonly #opts: Required<TimelineOptions>;
	readonly #store: Derived<TimelineSnapshot>;

	#state: TimelineState;
	#status: TimelineSnapshot['status'] = 'idle';
	#error: FluxError | null = null;
	/** Events in (lo, hi] are held. hi is null until the first page is in. */
	#lo = 0;
	#hi: number | null = null;
	#floor = 0;
	/** The newest seq heard of. */
	#target = 0;
	/** What is to be read up to without waiting for it to come by itself. */
	#due = 0;
	/** hi when the subscription was asked for. */
	#asked = 0;
	/** What the server said unasked before it answered the subscription. */
	#early: { head: number; floor: number } | null = null;
	/** Events past a gap. */
	#ahead = new Map<number, FluxEvent>();
	#live = false;
	/** Bumped when what is being fetched is no longer wanted. */
	#gen = 0;
	#filling = false;
	#gapTimer: ReturnType<typeof setTimeout> | undefined;
	#more: Promise<void> | null = null;

	/** @internal */
	constructor(host: TimelineHost, opts: TimelineOptions) {
		this.#host = host;
		this.#state = new TimelineState(host);
		this.#opts = { pageSize: 50, maxCatchUp: 2_000, maxEvents: 10_000, gapDelay: 150, ...opts };
		this.#store = new Derived(() => this.#compute(), FRAME_MS);
		this.getSnapshot = this.#store.getSnapshot;
		this.subscribe = this.#store.subscribe;
	}

	/** The timeline now. The same object until something changes. */
	readonly getSnapshot: () => TimelineSnapshot;

	/**
	 * Calls `listener` when the snapshot changed. This only listens; it is
	 * `room.subscribe()` that makes the timeline follow the room.
	 */
	readonly subscribe: (listener: () => void) => () => void;

	/**
	 * Reads older history in. Resolves when it is there; does nothing at the start
	 * of the log. Never rejects: see `error` in the snapshot.
	 */
	loadMore(): Promise<void> {
		if (this.#more) return this.#more;
		if (this.#hi === null || !this.#hasMore()) return Promise.resolve();
		const gen = this.#gen;
		const run = async () => {
			// A page may hold nothing but reactions: go on until there is something
			// to show, within reason.
			for (let i = 0; i < 5 && this.#hasMore(); i++) {
				const lo = this.#lo;
				const { events: page } = await this.#host.read({ before: lo + 1, limit: this.#opts.pageSize });
				if (gen !== this.#gen || lo !== this.#lo) return;
				const older = page.filter((e) => e.seq <= lo);
				if (older.length === 0) {
					this.#floor = lo + 1;
					break;
				}
				this.#state.add(older, 'start');
				this.#reveal(older);
				this.#lo = older[0]!.seq - 1;
				if (older.some((e) => e.type === 'm.message')) break;
			}
			if (this.#status !== 'error') this.#error = null;
		};
		this.#more = run()
			.catch((e: unknown) => {
				if (gen === this.#gen) this.#error = asFluxError(e);
			})
			.finally(() => {
				this.#more = null;
				this.#store.invalidate();
			});
		this.#store.invalidate();
		return this.#more;
	}

	/** @internal Whether it follows the room right now. */
	get live(): boolean {
		return this.#status === 'live';
	}

	/** @internal The seq after which it tells of everything, now or once it is live again; Infinity when it holds nothing. */
	get from(): number {
		return this.#hi ?? Infinity;
	}

	/** @internal */
	invalidate(): void {
		this.#store.invalidate();
	}

	#reveal(events: FluxEvent[]): void {
		for (const e of this.#state.blanks(events)) this.#host.reveal(e.id, e.seq);
	}

	/** @internal Something is known of a message that is not in the log. */
	touch(id: string): void {
		this.#state.touch(id);
		this.#store.invalidate();
	}

	/** @internal A message as it was read again. */
	replace(e: FluxEvent): void {
		this.#state.replace(e);
		this.#store.invalidate();
	}

	/** @internal */
	find(id: string): Message | undefined {
		return this.#state.message(id, this.#host.me(), this.#host.isMe);
	}

	/** @internal The viewer is somebody else now. */
	viewerChanged(): void {
		this.#state.touchAll();
		for (const o of this.#host.outbox.values()) o.view = null;
		this.#store.invalidate();
	}

	/** @internal Whether an event that was just written will be applied, but was not yet. */
	awaits(seq: number): boolean {
		return this.#status !== 'idle' && (this.#hi === null || seq > this.#hi);
	}

	/** @internal */
	starting(): void {
		if (this.#status === 'live') return;
		this.#set(this.#hi === null ? 'loading' : 'reconnecting', null);
	}

	/** @internal */
	asking(): void {
		this.#asked = this.#hi ?? 0;
		this.#early = null;
	}

	/** @internal The subscription is on and the room's head was at `head`. */
	subscribed(head: number, floor: number): void {
		this.#live = true;
		// The answer may have been read before what came ahead of it.
		if (this.#early && this.#early.head > head) ({ head, floor } = this.#early);
		this.#early = null;
		this.#floor = floor;
		if (this.#hi === null) {
			void this.#load(head);
		} else if (head < this.#asked) {
			this.#restart(head);
		} else if (head - this.#hi > this.#opts.maxCatchUp) {
			this.#skipTo(head);
		} else {
			this.#catchUp(head);
		}
	}

	/**
	 * @internal The server said unasked that the room's head is at `head`, since
	 * events may have been lost on their way to it.
	 */
	told(head: number, floor: number): void {
		if (!this.#live) {
			if (!this.#early || head > this.#early.head) this.#early = { head, floor };
			return;
		}
		// The frame may be older than what is known here, so nothing goes back.
		if (floor > this.#floor) {
			this.#floor = floor;
			this.#store.invalidate();
		}
		if (this.#hi !== null && head - this.#hi > this.#opts.maxCatchUp) {
			this.#skipTo(head);
			return;
		}
		if (this.#hi === null) this.#due = Math.max(this.#due, head);
		else if (head > this.#hi) this.#catchUp(head);
	}

	/** @internal Staff deleted the room: it is empty, and its next event has seq 1. */
	deleted(): void {
		this.#reset();
		this.#early = null;
		if (!this.#live) return; // the subscription will say where the head is
		this.#hi = 0;
		this.#floor = 1;
		this.#set('live', null);
		// What was written to the new room before this was heard went with the rest.
		const gen = this.#gen;
		this.#gapTimer = setTimeout(
			async () => {
				this.#gapTimer = undefined;
				const page = await this.#host.read({ after: 0, limit: 1 }).catch(() => null);
				if (gen !== this.#gen) return;
				this.#catchUp(Math.max(this.#target, page?.head ?? 0));
			},
			this.#opts.gapDelay + Math.random() * LOOK_SPREAD_MS,
		);
	}

	/** @internal The room is in another life than what is held is of; its head is at `head`. */
	replaced(head: number): void {
		if (head === 0) return this.deleted();
		this.#reset();
		this.#early = null;
		if (this.#live) void this.#load(head);
	}

	/** @internal The room is not for the visitor any more: nothing of it is kept. */
	shut(error: FluxError): void {
		this.#reset();
		this.#early = null;
		this.down('error', error);
	}

	/** @internal The socket is gone, or nobody is subscribed any more. */
	down(status: 'reconnecting' | 'idle' | 'error', error: FluxError | null = null): void {
		this.#live = false;
		this.#gen++;
		this.#filling = false;
		clearTimeout(this.#gapTimer);
		this.#gapTimer = undefined;
		if (status === 'idle') {
			for (const [id, o] of this.#host.outbox) if (o.status === 'sent') this.#host.outbox.delete(id);
		}
		this.#set(status, error);
	}

	/** @internal An event came: over the socket, or as the answer to a send. */
	receive(e: FluxEvent): void {
		if (this.#hi === null) {
			if (this.#live) this.#ahead.set(e.seq, e);
			return;
		}
		if (e.seq <= this.#hi) {
			const known = this.#state.idAt(e.seq);
			if (known !== undefined && known !== e.id) this.#restart(e.seq);
			return;
		}
		this.#ahead.set(e.seq, e);
		this.#target = Math.max(this.#target, e.seq);
		this.#drain();
		this.#fillSoon();
	}

	/** Fills a gap, if there is one after giving late events some time. */
	#fillSoon(): void {
		if (this.#hi === null || this.#hi >= this.#target) return;
		if (!this.#live || this.#filling || this.#gapTimer !== undefined) return;
		const from = this.#hi;
		this.#gapTimer = setTimeout(
			() => {
				this.#gapTimer = undefined;
				// What was missing has come since, and what is missing now has its own time.
				if (this.#hi !== from) this.#fillSoon();
				else this.#catchUp(this.#target);
			},
			this.#opts.gapDelay * (1 + Math.random() / 2),
		);
	}

	/** The log is known to reach `head`: reads up to there at once, if it is not all here. */
	#catchUp(head: number): void {
		if (this.#hi === null) return;
		this.#target = Math.max(this.#target, head);
		this.#due = Math.max(this.#due, head);
		if (this.#hi < this.#due) return void this.#fill();
		this.#set('live', null);
		this.#fillSoon();
	}

	#compute(): TimelineSnapshot {
		const me = this.#host.me();
		const messages = this.#state.messages(me, this.#host.isMe);
		const rejected: Message[] = [];
		for (const o of this.#host.outbox.values()) {
			if (this.#state.has(o.id)) continue;
			(o.status === 'rejected' ? rejected : messages).push(outgoingView(o, me));
		}
		if (rejected.length > 0) weave(messages, rejected, 'old', this.#hi === null || this.#hasMore());
		return {
			messages: messages.map(this.#host.veil),
			status: this.#status,
			error: this.#error,
			hasMore: this.#hasMore(),
			loadingMore: this.#more !== null,
			headSeq: this.#hi ?? 0,
		};
	}

	#hasMore(): boolean {
		return this.#hi !== null && this.#lo > 0 && this.#lo >= this.#floor;
	}

	#set(status: TimelineSnapshot['status'], error: FluxError | null): void {
		if (this.#status === status && this.#error === error) return;
		this.#status = status;
		this.#error = error;
		this.#store.invalidate();
	}

	#reset(): void {
		this.#gen++;
		this.#filling = false;
		clearTimeout(this.#gapTimer);
		this.#gapTimer = undefined;
		this.#state = new TimelineState(this.#host);
		this.#lo = 0;
		this.#hi = null;
		this.#target = this.#due = 0;
		this.#ahead.clear();
		this.#store.invalidate();
	}

	/** Too much is missing: forgets what is held and starts from the newest page. */
	#skipTo(head: number): void {
		// Events past `head` may have come already, and go with the reset.
		const to = Math.max(head, this.#target);
		this.#reset();
		void this.#load(to);
	}

	#restart(head: number): void {
		this.#reset();
		this.#host.restarted();
		if (this.#live) void this.#load(head);
	}

	/** Reads the newest page. */
	async #load(head: number): Promise<void> {
		this.#set('loading', null);
		// Subscribing twice in a row answers twice; the later load is the one.
		const gen = ++this.#gen;
		for (let attempt = 0; ; attempt++) {
			try {
				const { events: page, head: at } =
					head > 0
						? await this.#host.read({ before: head + 1, limit: this.#opts.pageSize })
						: { events: [], head: 0 };
				if (gen !== this.#gen) return;
				this.#lo = page.length > 0 ? page[0]!.seq - 1 : head;
				// What the page lacks below the head is gone, if the page is not an old one.
				const whole = page.length === 0 || (at !== null && at >= head);
				this.#hi = whole ? head : page[page.length - 1]!.seq;
				if (page.length === 0) this.#floor = head + 1;
				this.#state.add(page, 'end');
				this.#reveal(page);
				this.#host.loaded(page, this.#lo);
				this.#target = Math.max(head, this.#hi, this.#target, ...this.#ahead.keys());
				this.#drain();
				this.#store.invalidate();
				this.#catchUp(head);
				return;
			} catch (e) {
				if (gen !== this.#gen) return;
				if (!(await this.#wait(e, attempt, gen))) return;
			}
		}
	}

	/** Reads what is missing of what is due. What is heard of meanwhile may still come by itself. */
	async #fill(): Promise<void> {
		if (this.#filling || !this.#live || this.#hi === null) return;
		clearTimeout(this.#gapTimer);
		this.#gapTimer = undefined;
		this.#filling = true;
		const gen = this.#gen;
		let stale = 0;
		let attempt = 0;
		while (this.#hi < this.#due) {
			const from: number = this.#hi;
			let page: FluxEvent[];
			let at: number | null;
			try {
				({ events: page, head: at } = await this.#host.read({ after: from, limit: FILL_PAGE }));
				attempt = 0;
			} catch (e) {
				if (gen !== this.#gen || !(await this.#wait(e, attempt++, gen))) return;
				continue;
			}
			if (gen !== this.#gen) return;
			for (const e of page) if (e.seq > this.#hi) this.#ahead.set(e.seq, e);
			// The page has everything up to its last event, and a short one up to the head.
			const last = Math.max(page.at(-1)?.seq ?? 0, (page.length < FILL_PAGE && at) || 0);
			if (last > from) {
				stale = 0;
				// A seq the page skips was written once, so it has been removed.
				this.#drain(last);
				continue;
			}
			// The socket may have brought what was missing in the meantime.
			if (this.#hi === from) {
				// Nothing after `from`, yet an event past it was announced: either a
				// cache answered with an old page, or all of it has been removed.
				if (stale++ < STALE_TRIES) {
					await this.#sleep(100 * 2 ** stale);
					if (gen !== this.#gen) return;
				} else if (at !== null) {
					// The server keeps saying that the head is behind what was heard of:
					// that was of a room which has been deleted since.
					this.#restart(at);
					return;
				} else {
					this.#hi = Math.min(this.#target, ...[...this.#ahead.keys()].map((s) => s - 1));
				}
			}
			this.#drain();
		}
		this.#filling = false;
		this.#set('live', null);
		this.#fillSoon();
	}

	/** Shorter when the client is closed, which ends what waited. */
	#sleep(ms: number): Promise<void> {
		return sleep(ms, undefined, this.#host.closing).catch(() => {});
	}

	/** After a failed read: waits to try again, or gives up and says false. */
	async #wait(e: unknown, attempt: number, gen: number): Promise<boolean> {
		const error = asFluxError(e);
		if (!error.retryable) {
			this.#filling = false;
			this.#set('error', error);
			return false;
		}
		await this.#sleep(backoff(attempt, 1_000, 30_000));
		return gen === this.#gen;
	}

	/** Applies what follows directly on what is held; up to `through` there may be holes. */
	#drain(through = 0): void {
		if (this.#hi === null) return;
		const run: FluxEvent[] = [];
		for (;;) {
			const e = this.#ahead.get(this.#hi + 1);
			if (e) run.push(e);
			else if (!(this.#hi < through)) break;
			this.#hi++;
		}
		for (const seq of this.#ahead.keys()) if (seq <= this.#hi) this.#ahead.delete(seq);
		if (run.length > 0) {
			this.#state.add(run, 'end');
			this.#reveal(run);
			if (this.#state.events.length > this.#opts.maxEvents && !this.#more) this.#trim();
			for (const e of run) this.#host.applied(e);
		}
		for (const [id, o] of this.#host.outbox) {
			if (o.status === 'sent' && o.event && o.event.seq <= this.#hi) this.#host.outbox.delete(id);
		}
		this.#store.invalidate();
	}

	#trim(): void {
		const keep = this.#state.events.slice(-Math.ceil(this.#opts.maxEvents * 0.9));
		this.#state = new TimelineState(this.#host);
		this.#state.add(keep, 'end');
		this.#lo = keep[0]!.seq - 1;
	}
}
