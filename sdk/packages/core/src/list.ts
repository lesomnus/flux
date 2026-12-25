import { asFluxError, type FluxError } from './errors.ts';
import { type Outgoing, outgoingView } from './outbox.ts';
import { Derived, type Store } from './store.ts';
import type { FluxEvent, Message, Order, Participant } from './types.ts';

/** Which messages a list holds. */
export interface ListOptions {
	/** `new` by default. */
	order?: Order;
	/** The root whose replies to list; without it the list is of top-level messages. */
	thread?: string | null;
	/** Messages per page. 50 by default, 200 at most. */
	limit?: number;
}

/** What a {@link MessageList} holds. */
export interface ListSnapshot {
	readonly messages: readonly Message[];
	/** `idle` until `load()`; `error` when the last read failed. */
	readonly status: 'idle' | 'loading' | 'ready' | 'error';
	readonly error: FluxError | null;
	readonly hasMore: boolean;
	readonly loadingMore: boolean;
}

/** @internal */
export interface Page {
	messages: Message[];
	next: string | null;
}

/** @internal What a list needs of its room. */
export interface ListHost {
	read(o: { order: Order; thread?: string; cursor?: string; limit: number }): Promise<Page>;
	me(): Participant | null;
	isMe(id: string | undefined): boolean;
	outbox: Map<string, Outgoing>;
	reactionOf(id: string): { target: string; key: string; sender: string | undefined } | undefined;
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
	readonly #store: Derived<ListSnapshot>;

	#pages: Message[] = [];
	/** Messages that arrived and whose place is on a page not read yet. */
	#tail: Message[] = [];
	/** Messages that arrived while the first page was being read. */
	#during: Message[] = [];
	#next: string | null = null;
	#status: ListSnapshot['status'] = 'idle';
	#error: FluxError | null = null;
	#gen = 0;
	#first: Promise<void> | null = null;
	#more: Promise<void> | null = null;
	#seen = new Set<string>();
	#listeners = 0;
	#detach: (() => void) | null = null;

	/** @internal */
	constructor(host: ListHost, opts: ListOptions) {
		this.#host = host;
		this.#order = opts.order ?? 'new';
		this.#thread = opts.thread ?? null;
		this.#limit = opts.limit ?? 50;
		this.#store = new Derived(() => this.#compute());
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
		return this.#status === 'ready' ? Promise.resolve() : this.refresh();
	}

	/** Reads the first page again and forgets the others. Never rejects. */
	refresh(): Promise<void> {
		const gen = ++this.#gen;
		this.#during = [];
		this.#status = 'loading';
		this.#store.invalidate();
		const p = this.#read(undefined)
			.then(
				(page) => {
					if (gen !== this.#gen) return;
					this.#pages = page.messages;
					this.#tail = [];
					this.#next = page.next;
					this.#status = 'ready';
					this.#error = null;
					// The page may be older than what came while it was on its way.
					for (const m of this.#during) if (!this.#find(m.id)) this.#place(m);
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
					const got = new Set(page.messages.map((m) => m.id));
					const held = new Set(this.#pages.map((m) => m.id));
					this.#tail = this.#tail.filter((m) => !got.has(m.id));
					this.#pages = [...this.#pages, ...page.messages.filter((m) => !held.has(m.id))];
					this.#next = page.next;
					this.#error = null;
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

	/** @internal */
	invalidate(): void {
		this.#store.invalidate();
	}

	/** @internal The viewer is somebody else now. */
	viewerChanged(): void {
		const look = (m: Message): Message => {
			const mine = this.#host.isMe(m.sender?.id);
			return m.mine === mine ? m : { ...m, mine };
		};
		this.#pages = this.#pages.map(look);
		this.#tail = this.#tail.map(look);
		this.#store.invalidate();
	}

	/** @internal The room was deleted and is empty. */
	emptied(): void {
		if (this.#status === 'idle') return;
		this.#seen.clear();
		if (this.#first) return void this.refresh();
		this.#gen++;
		this.#pages = this.#tail = [];
		this.#next = null;
		this.#store.invalidate();
	}

	/** @internal The room was deleted and has been written again. */
	restarted(): void {
		if (this.#status !== 'idle') void this.refresh();
	}

	/** @internal The participant is known to have made this reaction. */
	markMine(target: string, key: string): void {
		this.#update(target, (m) =>
			m.myReactions.includes(key) ? m : { ...m, myReactions: [...m.myReactions, key] },
		);
	}

	/** @internal An event of the room, from anywhere, possibly more than once. */
	receive(e: FluxEvent, message: () => Message): void {
		if (this.#seen.has(e.id)) return;
		this.#seen.add(e.id);
		switch (e.type) {
			case 'm.message': {
				if (e.thread) this.#update(e.thread, (m) => ({ ...m, replyCount: m.replyCount + 1 }));
				if (e.thread !== this.#thread || this.#status === 'idle') return;
				if (this.#find(e.id)) return;
				const m = message();
				if (this.#first) this.#during.push(m);
				this.#place(m);
				this.#store.invalidate();
				return;
			}
			case 'm.reaction':
				if (e.target && e.key !== null) this.#react(e.target, e.key, 1, e.sender?.id);
				return;
			case 'm.edit':
				if (e.target) {
					this.#update(e.target, (m) =>
						m.redacted ? m : { ...m, body: e.body, content: e.content, edited: true },
					);
				}
				return;
			case 'm.redaction': {
				if (!e.target) return;
				const r = this.#host.reactionOf(e.target);
				if (r) this.#react(r.target, r.key, -1, r.sender);
				// A reaction this page never saw: the server says what it was on.
				else if (e.relatesTo && e.key !== null) this.#react(e.relatesTo, e.key, -1, undefined);
				else {
					this.#update(e.target, (m) => ({
						...m,
						body: '',
						content: null,
						redacted: true,
						reactions: {},
						myReactions: [],
						score: 0,
					}));
				}
			}
		}
	}

	#place(m: Message): void {
		if (this.#order === 'new') this.#pages = [m, ...this.#pages];
		else if (this.#next === null) this.#pages = [...this.#pages, m];
		// Its page was not read yet. The writer wants to see it anyway; somebody
		// else's will come with its page.
		else if (m.mine) this.#tail = [...this.#tail, m];
	}

	#react(target: string, key: string, by: 1 | -1, sender: string | undefined): void {
		const mine = sender !== undefined && sender === this.#host.me()?.id;
		this.#update(target, (m) => {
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
		});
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
		return this.#pages.find((m) => m.id === id) ?? this.#tail.find((m) => m.id === id);
	}

	#update(id: string, fn: (m: Message) => Message): void {
		const was = this.#find(id);
		if (!was) return;
		const now = fn(was);
		if (now === was) return;
		const swap = (ms: Message[]) => ms.map((m) => (m.id === id ? now : m));
		this.#pages = swap(this.#pages);
		this.#tail = swap(this.#tail);
		this.#store.invalidate();
	}

	#compute(): ListSnapshot {
		const me = this.#host.me();
		const going: Message[] = [];
		for (const o of this.#host.outbox.values()) {
			if ((o.draft.thread ?? null) === this.#thread && !this.#find(o.id)) going.push(outgoingView(o, me));
		}
		return {
			messages:
				this.#order === 'new'
					? [...going.reverse(), ...this.#pages]
					: [...this.#pages, ...this.#tail, ...going],
			status: this.#status,
			error: this.#error,
			hasMore: this.#next !== null,
			loadingMore: this.#more !== null,
		};
	}
}
