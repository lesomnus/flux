import { asFluxError, type FluxError } from './errors.ts';
import type { InitialRoom } from './initial.ts';
import { type Outgoing, outgoingView, weave } from './outbox.ts';
import { Derived, type Store } from './store.ts';
import type { PollView } from './polls.ts';
import { erased, type FluxEvent, type Message, type Order, type Participant, previewsIn } from './types.ts';

/** Which messages a list holds. */
export interface ListOptions {
	/** `new` by default. */
	order?: Order;
	/** The root whose replies to list; without it the list is of top-level messages. */
	thread?: string | null;
	/** Messages per page. 50 by default, 200 at most. */
	limit?: number;
	/**
	 * Keeps new messages of others out of `messages`, so that nothing moves under who is
	 * reading; `waiting` counts them and `showNew()` puts them in. It matters only while the
	 * room is live. What is about a message that is shown changes in place all the same.
	 */
	hold?: boolean;
	/**
	 * What a server read already. It shows at once, and `load()` reads again only when it
	 * is old, or when the visitor may have something of their own in it. It is ignored when it
	 * is of another room or order, or has nothing of `thread`.
	 */
	initial?: InitialRoom | undefined;
}

/** What a {@link MessageList} holds. */
export interface ListSnapshot {
	readonly messages: readonly Message[];
	/** `idle` until `load()`; `error` when the last read failed. */
	readonly status: 'idle' | 'loading' | 'ready' | 'error';
	readonly error: FluxError | null;
	readonly hasMore: boolean;
	readonly loadingMore: boolean;
	/** With `hold`: how many new messages of others `showNew()` would put in. */
	readonly waiting: number;
}

/** @internal */
export interface Page {
	messages: Message[];
	/** The messages sum up every event until this seq, and none after it. */
	headSeq: number;
	next: string | null;
	/** Which life of the room it is of. */
	generation: string | null | undefined;
}

interface Reaction {
	target: string;
	key: string;
	sender: string | undefined;
}

interface Heard {
	event: FluxEvent;
	message: () => Message;
	/** On the redaction of a reaction: which one, when it is known. */
	reaction: Reaction | undefined;
}

/** How much of what was heard is kept, for pages that are behind it. */
const RECENT = 500;

/** @internal What a list needs of its room. */
export interface ListHost {
	read(o: { order: Order; thread?: string; cursor?: string; limit: number }): Promise<Page>;
	me(): Participant | null;
	isMe(id: string | undefined): boolean;
	outbox: Map<string, Outgoing>;
	reactionOf(id: string): Reaction | undefined;
	/** A message is shown again, and its text has to be read. */
	reveal(id: string, seq: number): void;
	/** A message as the visitor sees it, who may block its sender. */
	veil(m: Message): Message;
	attach(list: MessageList): () => void;
}

/**
 * A page-by-page list of messages, read over HTTP: the comments path.
 *
 * It does not follow the room. What this client writes is put in as it is
 * acknowledged, and while the room is subscribed for another reason what others
 * write is put in too; anything else is seen on `refresh()`.
 */
export class MessageList implements Store<ListSnapshot> {
	readonly #host: ListHost;
	readonly #order: Order;
	readonly #thread: string | null;
	readonly #limit: number;
	readonly #hold: boolean;
	readonly #store: Derived<ListSnapshot>;

	#pages: Message[] = [];
	/** Messages that arrived and whose place is on a page not read yet. */
	#tail: Message[] = [];
	/** New messages of others that are not shown yet, in seq order. */
	#waiting: Message[] = [];
	/** The head when the first page was read, and when the last one was. */
	#firstHead = 0;
	#lastHead = 0;
	/** By message: the seq until which it sums up the events about it. */
	#asOf = new Map<string, number>();
	/** What was heard lately. A page may have been read, or cached, before some of it. */
	#recent: Heard[] = [];
	#next: string | null = null;
	#generation: string | null | undefined;
	#status: ListSnapshot['status'] = 'idle';
	#error: FluxError | null = null;
	#gen = 0;
	#first: Promise<void> | null = null;
	#more: Promise<void> | null = null;
	#seen = new Set<string>();
	#listeners = 0;
	#detach: (() => void) | null = null;
	/** What is shown was read by somebody else, and is to be read again. */
	#stale = false;

	/** @internal */
	constructor(host: ListHost, opts: ListOptions, first?: { page: Page; fresh: boolean }) {
		this.#host = host;
		this.#order = opts.order ?? 'new';
		this.#thread = opts.thread ?? null;
		this.#limit = opts.limit ?? 50;
		this.#hold = opts.hold ?? false;
		this.#store = new Derived(() => this.#compute());
		if (!first) return;
		this.#firstHead = first.page.headSeq;
		this.#generation = first.page.generation;
		this.#status = 'ready';
		this.#stale = !first.fresh;
		this.#take(first.page);
	}

	/** The list now. The same object until something changes. */
	readonly getSnapshot = (): ListSnapshot => this.#store.getSnapshot();

	/** Calls `listener` when the snapshot changed. The list hears of writes only while somebody listens. */
	readonly subscribe = (listener: () => void): (() => void) => {
		if (this.#listeners++ === 0) {
			this.#detach = this.#host.attach(this);
			this.#store.invalidate();
		}
		const stop = this.#store.subscribe(listener);
		let stopped = false;
		return () => {
			if (stopped) return;
			stopped = true;
			stop();
			if (--this.#listeners === 0) this.#detach?.();
		};
	};

	/** Reads the first page unless it was read already. Never rejects: see `error` in the snapshot. */
	load(): Promise<void> {
		if (this.#first) return this.#first;
		return this.#status === 'ready' && !this.#stale ? Promise.resolve() : this.refresh();
	}

	/** Reads the first page again and forgets the others. Never rejects. */
	refresh(): Promise<void> {
		const gen = ++this.#gen;
		this.#stale = false;
		this.#status = 'loading';
		this.#store.invalidate();
		const p = this.#read(undefined)
			.then(
				(page) => {
					if (gen !== this.#gen) return;
					this.#pages = this.#tail = this.#waiting = [];
					this.#asOf.clear();
					this.#firstHead = page.headSeq;
					this.#generation = page.generation;
					this.#status = 'ready';
					this.#error = null;
					this.#take(page);
				},
				(e: unknown) => {
					if (gen !== this.#gen) return;
					this.#status = 'error';
					this.#error = asFluxError(e);
				},
			)
			.finally(() => {
				if (gen !== this.#gen) return;
				this.#first = null;
				this.#store.invalidate();
			});
		this.#first = p;
		return p;
	}

	/** Reads the next page in. Never rejects. */
	loadMore(): Promise<void> {
		if (this.#more) return this.#more;
		if (this.#first || this.#next === null) return Promise.resolve();
		const gen = this.#gen;
		this.#more = this.#read(this.#next)
			.then(
				(page) => {
					if (gen !== this.#gen) return;
					this.#error = null;
					// The room was deleted and began again between the two.
					if (page.generation !== this.#generation) return void this.restarted();
					this.#take(page);
				},
				(e: unknown) => {
					if (gen === this.#gen) this.#error = asFluxError(e);
				},
			)
			.finally(() => {
				this.#more = null;
				this.#store.invalidate();
			});
		this.#store.invalidate();
		return this.#more;
	}

	/** Puts the messages in that `waiting` counts, and gives them. */
	showNew(): readonly Message[] {
		const fresh = this.#waiting.map(this.#host.veil);
		if (fresh.length === 0) return fresh;
		this.#pages = [...this.#pages, ...this.#waiting];
		this.#waiting = [];
		// The visitor's own were not held, and may be among them.
		const down = this.#order === 'new' ? -1 : 1;
		if (this.#order !== 'top') this.#pages.sort((a, b) => down * ((a.seq ?? 0) - (b.seq ?? 0)));
		this.#store.invalidate();
		return fresh;
	}

	/** @internal */
	invalidate(): void {
		this.#store.invalidate();
	}

	/** @internal A message as it was read again. Its summary here may be newer. */
	replace(now: Message): void {
		this.#update(now.id, (m) =>
			m.redacted
				? m
				: { ...now, reactions: m.reactions, myReactions: m.myReactions, replyCount: m.replyCount, score: m.score },
		);
	}

	/** @internal Votes were cast, or it is known what the visitor voted. */
	polled(id: string, { poll, myVote }: PollView): void {
		this.#update(id, (m) => (m.poll ? { ...m, poll, myVote } : m));
	}

	/** @internal Its time is over. */
	expired(id: string): void {
		this.#update(id, (m) => (m.redacted ? m : gone(m)));
	}

	/** @internal */
	find(id: string): Message | undefined {
		return this.#find(id);
	}

	/** @internal The viewer is somebody else now. */
	viewerChanged(): void {
		const look = (m: Message): Message => {
			const mine = this.#host.isMe(m.sender?.id);
			return m.mine === mine ? m : { ...m, mine };
		};
		this.#pages = this.#pages.map(look);
		this.#tail = this.#tail.map(look);
		this.#waiting = this.#waiting.map(look);
		this.#store.invalidate();
	}

	/** @internal The room was deleted and is empty. */
	emptied(): void {
		if (this.#status === 'idle') return;
		this.#forget();
		if (this.#first) return void this.refresh();
		this.#gen++;
		this.#pages = this.#tail = this.#waiting = [];
		this.#next = null;
		this.#store.invalidate();
	}

	/** @internal The room is not for the visitor any more: nothing of it is kept. */
	shut(error: FluxError): void {
		if (this.#status === 'idle') return;
		this.#forget();
		this.#gen++;
		this.#first = null;
		this.#pages = this.#tail = this.#waiting = [];
		this.#next = null;
		this.#status = 'error';
		this.#error = error;
		this.#store.invalidate();
	}

	/** @internal The room was deleted and has been written again. */
	restarted(): void {
		this.#forget();
		if (this.#status !== 'idle') void this.refresh();
	}

	/** @internal The participant is known to have made this reaction. */
	markMine(target: string, key: string): void {
		this.#update(target, (m) =>
			m.myReactions.includes(key) ? m : { ...m, myReactions: [...m.myReactions, key] },
		);
	}

	/** @internal An event of the room, from anywhere, possibly more than once. */
	receive(event: FluxEvent, message: () => Message): void {
		if (this.#seen.has(event.id)) return;
		this.#seen.add(event.id);
		// Asked for now, since the room forgets a reaction once it is taken back.
		const reaction = event.type === 'm.redaction' && event.target ? this.#host.reactionOf(event.target) : undefined;
		const heard: Heard = { event, message, reaction };
		this.#recent.push(heard);
		if (this.#recent.length > RECENT) this.#recent.shift();
		this.#apply(heard);
	}

	/** Puts a page after what is held, and on it what was heard and it does not know. */
	#take(page: Page): void {
		const got = new Set(page.messages.map((m) => m.id));
		const held = new Set(this.#pages.map((m) => m.id));
		const fresh = page.messages.filter((m) => !held.has(m.id));
		this.#tail = this.#tail.filter((m) => !got.has(m.id));
		this.#pages = [...this.#pages, ...fresh];
		this.#next = page.next;
		this.#lastHead = page.headSeq;
		const on = new Set(fresh.map((m) => m.id));
		for (const id of on) this.#asOf.set(id, page.headSeq);
		for (const h of [...this.#recent].sort((a, b) => a.event.seq - b.event.seq)) this.#apply(h, on);
	}

	/** Applies an event to the messages that do not count it yet; with `on`, to those alone. */
	#apply({ event: e, message, reaction }: Heard, on?: Set<string>): void {
		const change = (id: string, fn: (m: Message) => Message): void => {
			if (on && !on.has(id)) return;
			if (e.seq > (this.#asOf.get(id) ?? 0)) this.#update(id, fn);
		};
		switch (e.type) {
			case 'm.message':
				if (e.thread) change(e.thread, (m) => ({ ...m, replyCount: m.replyCount + 1 }));
				if (e.thread !== this.#thread || this.#status === 'idle' || this.#find(e.id)) return;
				if (!this.#place(message(), e.seq)) return;
				this.#asOf.set(e.id, e.seq);
				on?.add(e.id);
				this.#store.invalidate();
				return;
			case 'm.reaction':
				if (e.target && e.key !== null) change(e.target, this.#reacted(e.key, 1, e.sender?.id));
				return;
			case 'm.edit':
				if (e.target) {
					change(e.target, (m) => (m.redacted ? m : { ...m, body: e.body ?? '', content: e.content, edited: true }));
				}
				return;
			case 'm.preview': {
				const previews = previewsIn(e);
				if (e.target && previews) change(e.target, (m) => (m.redacted ? m : { ...m, previews }));
				return;
			}
			case 'm.hold':
				if (!e.target) return;
				change(e.target, (m) =>
					m.redacted ? m : { ...m, hidden: true, ...(m.mine ? {} : { body: '', content: null, files: [], poll: null, myVote: null, previews: [] }) },
				);
				return;
			case 'm.release':
				if (!e.target) return;
				change(e.target, (m) => {
					if (!m.hidden) return m;
					if (m.mine) return { ...m, hidden: false };
					if (m.seq !== null) this.#host.reveal(m.id, m.seq);
					return m;
				});
				return;
			case 'm.redaction':
				if (!e.target) return;
				if (reaction) change(reaction.target, this.#reacted(reaction.key, -1, reaction.sender));
				// A reaction this page never saw: the server says what it was on.
				else if (e.relatesTo && e.key !== null) change(e.relatesTo, this.#reacted(e.key, -1, undefined));
				else {
					change(e.target, (m) => ({ ...gone(m), ...(erased(e, null) ? { sender: erased(e, m.sender), mine: false } : {}) }));
				}
		}
	}

	/** Puts a message where it belongs, unless that is on a page read already or not read yet. */
	#place(m: Message, seq: number): boolean {
		const waits = this.#hold && !m.mine;
		if (waits && m.redacted) return false;
		if (this.#order === 'new') {
			if (seq <= this.#firstHead) return false;
			if (waits) this.#waiting = [...this.#waiting, m];
			else this.#pages = [m, ...this.#pages];
		} else if (this.#next === null) {
			if (seq <= this.#lastHead) return false;
			if (waits) this.#waiting = [...this.#waiting, m];
			else this.#pages = [...this.#pages, m];
		} else if (m.mine) {
			// The writer wants to see it anyway; somebody else's will come with its page.
			this.#tail = [...this.#tail, m];
		} else return false;
		return true;
	}

	#reacted(key: string, by: 1 | -1, sender: string | undefined): (m: Message) => Message {
		const mine = sender !== undefined && sender === this.#host.me()?.id;
		return (m) => {
			if (m.redacted) return m;
			const { [key]: was = 0, ...rest } = m.reactions;
			const now = Math.max(0, was + by);
			const others = m.myReactions.filter((k) => k !== key);
			return {
				...m,
				reactions: now > 0 ? { ...m.reactions, [key]: now } : rest,
				score: Math.max(0, m.score + by),
				myReactions: mine ? (by > 0 ? [...others, key] : others) : m.myReactions,
			};
		};
	}

	/** What was heard is of a room that is gone. */
	#forget(): void {
		this.#seen.clear();
		this.#recent = [];
		this.#asOf.clear();
		this.#firstHead = this.#lastHead = 0;
	}

	#read(cursor: string | undefined): Promise<Page> {
		return this.#host.read({
			order: this.#order,
			limit: this.#limit,
			...(this.#thread === null ? {} : { thread: this.#thread }),
			...(cursor === undefined ? {} : { cursor }),
		});
	}

	#find(id: string): Message | undefined {
		const its = (m: Message) => m.id === id;
		return this.#pages.find(its) ?? this.#tail.find(its) ?? this.#waiting.find(its);
	}

	#update(id: string, fn: (m: Message) => Message): void {
		const was = this.#find(id);
		if (!was) return;
		const now = fn(was);
		if (now === was) return;
		const swap = (ms: Message[]) => ms.map((m) => (m.id === id ? now : m));
		this.#pages = swap(this.#pages);
		this.#tail = swap(this.#tail);
		// Nobody has seen one that is taken away before it is shown.
		this.#waiting = swap(this.#waiting).filter((m) => !m.redacted);
		this.#store.invalidate();
	}

	#compute(): ListSnapshot {
		const me = this.#host.me();
		const going: Message[] = [];
		const rejected: Message[] = [];
		for (const o of this.#host.outbox.values()) {
			if ((o.draft.thread ?? null) !== this.#thread || this.#find(o.id)) continue;
			(o.status === 'rejected' ? rejected : going).push(outgoingView(o, me));
		}
		const messages =
			this.#order === 'new'
				? [...going.reverse(), ...this.#pages]
				: [...this.#pages, ...this.#tail, ...going, ...(this.#order === 'top' ? rejected : [])];
		if (this.#order !== 'top') weave(messages, rejected, this.#order, this.#status !== 'ready' || this.#next !== null);
		return {
			messages: messages.map(this.#host.veil),
			status: this.#status,
			error: this.#error,
			hasMore: this.#next !== null,
			loadingMore: this.#more !== null,
			waiting: this.#waiting.length,
		};
	}
}

/** @internal What is left of a message that was redacted. */
export function gone(m: Message): Message {
	return {
		...m, body: '', content: null, mentions: [], files: [], redacted: true, hidden: false, reactions: {}, myReactions: [], score: 0,
		poll: null, myVote: null, previews: [],
	};
}
