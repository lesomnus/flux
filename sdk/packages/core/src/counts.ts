import type { Api } from './api.ts';
import { asFluxError, FluxError } from './errors.ts';
import { Derived, type Store } from './store.ts';
import type { FluxEvent, RoomCount } from './types.ts';
import { checkRoom } from './util.ts';

/** What a {@link CountList} holds. */
export interface CountListSnapshot {
	/** In the order of the names; null for one that is not known yet. */
	readonly counts: readonly (RoomCount | null)[];
	/** `ready` once every count is there. */
	readonly status: 'idle' | 'loading' | 'ready' | 'error';
	/** Why the last read failed. The counts stay what they were. */
	readonly error: FluxError | null;
}

/** How many names one call takes. */
const MAX_NAMES = 100;
/** Many proxies refuse a URL of 8 KB. */
const MAX_QUERY = 6_000;
/** An answer may come from a cache, and lack what was heard this long ago; in ms. */
const LATE_MS = 10_000;

interface Entry {
	count: RoomCount | null;
	/** The head as of the last answer. */
	base: number;
	/** What was written until here is not all heard, so an answer from before it will not do. */
	due: number;
	/** Events heard since, or shortly before, for an answer that was read before them. */
	heard: { id: string; seq: number; by: number; at: number; ts: string }[];
	lists: Set<CountList>;
}

interface Asked {
	promise: Promise<RoomCount>;
	resolve(c: RoomCount): void;
	reject(e: unknown): void;
}

/** @internal Counts rooms, those asked for in one go with one call. */
export class Counter {
	readonly #api: Pick<Api, 'get'>;
	readonly #path: string;
	readonly #entries = new Map<string, Entry>();
	#batch: Map<string, Asked> | null = null;

	constructor(api: Pick<Api, 'get'>, path: string) {
		this.#api = api;
		this.#path = path;
	}

	count(name: string): Promise<RoomCount> {
		// One name that the server refuses would take the others with it.
		const wrong = checkRoom(name);
		if (wrong) return Promise.reject(wrong);
		if (!this.#batch) {
			this.#batch = new Map();
			setTimeout(() => this.#send(), 0);
		}
		let asked = this.#batch.get(name);
		if (!asked) {
			const { promise, resolve, reject } = deferred<RoomCount>();
			this.#batch.set(name, (asked = { promise, resolve, reject }));
		}
		return asked.promise;
	}

	entry(name: string): Entry {
		let e = this.#entries.get(name);
		if (!e) this.#entries.set(name, (e = { count: null, base: 0, due: 0, heard: [], lists: new Set() }));
		return e;
	}

	/** What a server counted already, for rooms that nobody asked about here. */
	prime(count: RoomCount): void {
		const entry = this.entry(count.room);
		if (entry.count) return;
		entry.base = count.headSeq;
		this.#set(entry, add(count, entry.heard.filter((x) => x.seq > count.headSeq)));
	}

	/** An event changed the number of messages by `by`. */
	heard(room: string, e: FluxEvent, by: number): void {
		const entry = this.#entries.get(room);
		if (!entry || entry.heard.some((x) => x.id === e.id)) return;
		const h = { id: e.id, seq: e.seq, by, at: Date.now(), ts: e.ts };
		// The answer counts it already. Those after it may come in any order.
		if (entry.count && e.seq <= entry.base) return;
		entry.heard.push(h);
		if (entry.count) this.#set(entry, add(entry.count, [h]));
	}

	/**
	 * The room is followed from `seq` on. What was written since it was counted is not
	 * told one by one, so it is counted again.
	 */
	joined(room: string, seq: number): void {
		const entry = this.#entries.get(room);
		if (!entry) return;
		entry.due = seq;
		// Without a count there is one on its way, or nobody asked.
		if (entry.count && entry.base < seq) this.#again(room);
	}

	/** Past any cache. When it fails the count stays what it was. */
	#again(room: string): void {
		void this.#ask([room], new Map(), true);
	}

	/** The room was deleted, or is in another life. */
	gone(room: string): void {
		const entry = this.#entries.get(room);
		if (!entry) return;
		entry.heard = [];
		entry.base = entry.due = 0;
		if (entry.count) this.#set(entry, { room, messages: 0, headSeq: 0, lastActivity: null });
		for (const list of entry.lists) void list.refresh();
	}

	#set(entry: Entry, count: RoomCount): void {
		entry.count = count;
		for (const list of entry.lists) list.invalidate();
	}

	#send(): void {
		const batch = this.#batch!;
		this.#batch = null;
		// Sorted, so that the same rooms make the same URL and a cache can answer.
		let names: string[] = [];
		let size = 0;
		const send = () => {
			if (names.length > 0) void this.#ask(names, batch);
			names = [];
			size = 0;
		};
		for (const name of [...batch.keys()].sort()) {
			const more = encodeURIComponent(name).length + '&room='.length;
			if (names.length === MAX_NAMES || size + more > MAX_QUERY) send();
			names.push(name);
			size += more;
		}
		send();
	}

	async #ask(names: string[], batch: Map<string, Asked>, fresh = false): Promise<void> {
		try {
			const { answer } = await this.#api.get<{
				rooms: { room: string; messages: number; head_seq: number; last_activity: string | null }[];
			}>(this.#path, { room: names }, undefined, { fresh });
			for (const w of answer.rooms) {
				const read = { room: w.room, messages: w.messages, headSeq: w.head_seq, lastActivity: w.last_activity };
				const entry = this.#entries.get(w.room);
				if (!entry) {
					batch.get(w.room)?.resolve(read);
					continue;
				}
				const now = Date.now();
				entry.heard = entry.heard.filter((x) => now - x.at < LATE_MS);
				entry.base = read.headSeq;
				const count = add(read, entry.heard.filter((x) => x.seq > read.headSeq));
				this.#set(entry, count);
				batch.get(w.room)?.resolve(count);
				if (!fresh && entry.base < entry.due) this.#again(w.room);
			}
			for (const n of names) batch.get(n)?.reject(new FluxError('unavailable', 'the answer lacks a room'));
		} catch (e) {
			for (const n of names) batch.get(n)?.reject(e);
		}
	}
}

function add(c: RoomCount, heard: { seq: number; by: number; ts: string }[]): RoomCount {
	let { messages, headSeq, lastActivity } = c;
	for (const h of heard) {
		messages += h.by;
		if (h.seq > headSeq) [headSeq, lastActivity] = [h.seq, h.ts];
	}
	return { room: c.room, messages: Math.max(0, messages), headSeq, lastActivity };
}

function deferred<T>() {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((a, b) => ([resolve, reject] = [a, b]));
	return { promise, resolve, reject };
}

/** The counts of some rooms, brought up to date with the writes this page hears of. */
export class CountList implements Store<CountListSnapshot> {
	readonly #counter: Counter;
	readonly #names: readonly string[];
	readonly #store = new Derived(() => this.#compute());
	#status: 'idle' | 'loading' | 'done' = 'idle';
	#error: FluxError | null = null;
	#gen = 0;
	#listeners = 0;

	/** @internal */
	constructor(counter: Counter, names: readonly string[]) {
		this.#counter = counter;
		this.#names = [...names];
	}

	/** The counts now. The same object until something changes. */
	readonly getSnapshot = (): CountListSnapshot => this.#store.getSnapshot();

	/** Calls `listener` when the snapshot changed. */
	readonly subscribe = (listener: () => void): (() => void) => {
		if (this.#listeners++ === 0) {
			for (const n of this.#names) this.#counter.entry(n).lists.add(this);
			this.#store.invalidate();
		}
		const stop = this.#store.subscribe(listener);
		let stopped = false;
		return () => {
			if (stopped) return;
			stopped = true;
			stop();
			if (--this.#listeners > 0) return;
			for (const n of this.#names) this.#counter.entry(n).lists.delete(this);
		};
	};

	/** Reads the counts, together with whatever else is asked for in the same go. Never rejects. */
	async refresh(): Promise<void> {
		const gen = ++this.#gen;
		this.#status = 'loading';
		this.#store.invalidate();
		const asked = this.#names.map((n) => {
			if (!checkRoom(n)) this.#counter.entry(n);
			return this.#counter.count(n);
		});
		const failed = (await Promise.allSettled(asked)).find((r) => r.status === 'rejected');
		if (gen !== this.#gen) return;
		this.#status = 'done';
		this.#error = failed ? asFluxError(failed.reason) : null;
		this.#store.invalidate();
	}

	/** @internal */
	invalidate(): void {
		this.#store.invalidate();
	}

	#compute(): CountListSnapshot {
		const counts = this.#names.map((n) => this.#counter.entry(n).count);
		const all = counts.every((c) => c !== null);
		return {
			counts,
			status: all ? 'ready' : this.#status === 'done' ? 'error' : this.#status,
			error: this.#error,
		};
	}
}
