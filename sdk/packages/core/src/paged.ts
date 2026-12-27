import { asFluxError, type FluxError } from './errors.ts';
import type { Rememberable } from './remembered.ts';
import { type Activity, Derived, isActive, type Store } from './store.ts';
import type { MemberRole } from './people.ts';
import type { FluxEvent, RoomChange } from './types.ts';

/** What every list of the board's has in its snapshot. */
export interface PagedSnapshot {
	/**
	 * `loading` until the first page is there. After that the list is `ready`, also
	 * while it is read again; `error` when there is nothing to show.
	 */
	readonly status: 'idle' | 'loading' | 'ready' | 'error';
	/** Why the last read failed; what was there before stays. */
	readonly error: FluxError | null;
	/** Whether there is another page. */
	readonly hasMore: boolean;
	readonly loadingMore: boolean;
}

/** What every list of the board's takes. */
export interface PagedOptions {
	/** Items per page: 50 by default, 200 at most. */
	limit?: number;
	/**
	 * How often to read the list again while somebody listens and the page is
	 * visible, in ms; also when the visitor comes back to the page. 0 for never.
	 */
	poll?: number;
}

/** @internal Something this client heard of a room. */
export type Happening = { at: number; room: string } & (
	/** `by`: how many messages more there are for it. */
	| { event: FluxEvent; by: number }
	| { read: number }
	| { change: RoomChange }
	/** What the visitor is in it now. */
	| { role: MemberRole | null }
	/** This page changed who is in it. */
	| { members: true }
	/** The room is in another life. */
	| { replaced: true }
);

/** @internal */
export interface ItemPage<T> {
	items: T[];
	next: string | null;
	/** The participant it was read as. */
	as: string | null;
}

/** @internal */
export interface PagedHost<T> {
	read(o: { limit: number; cursor?: string }): Promise<ItemPage<T>>;
	/** The participant now. */
	me(): string | null;
	/** Says when nobody looks, where there is no `document` to ask. */
	activity?: Store<Activity> | undefined;
	/** What was heard from this time on. */
	since(at: number): Happening[];
	attach(list: Paged<T, any>): () => void;
	/** For a list that is remembered: since when all that is about it is heard without a gap; Infinity when it is not. */
	unbroken?(): number;
}

const MAX_PAGE = 200;
/** Something heard this long before a read began may have reached the server after it. */
const CROSSING_MS = 5_000;
/** What the list cannot work out itself makes it read again, after this and no more often than that. */
const SOON_MS = 200;
const SOON_GAP_MS = 3_000;
/** Coming back to the page reads again when the last time is this long ago. */
const FOCUS_GAP_MS = 5_000;

/** A list about the board that is read in pages, and kept up to date with what the client hears. */
export abstract class Paged<T, S extends PagedSnapshot> implements Store<S>, Rememberable {
	protected items: T[] = [];
	readonly #host: PagedHost<T>;
	readonly #limit: number;
	readonly #poll: number;
	readonly #store: Derived<S>;
	#next: string | null = null;
	#status: PagedSnapshot['status'] = 'idle';
	#error: FluxError | null = null;
	#as: string | null = null;
	#gen = 0;
	#first: Promise<void> | null = null;
	#more: Promise<void> | null = null;
	#readAt = 0;
	#listeners = 0;
	#stop: (() => void) | null = null;
	#soon: ReturnType<typeof setTimeout> | undefined;
	#detach: (() => void) | null = null;
	/** Whether it was ever remembered, and whether it is. */
	#known = false;
	#kept = false;
	/** Since when it hears of anything. */
	#from = Infinity;
	/** Nobody listened for a while, however short; to stop and begin in one go, as React does to try an effect, is none. */
	#away = false;
	/** It was shown before, and may have missed something since. */
	#behind = false;
	/** @internal */
	onShown: ((shown: boolean) => void) | null = null;

	/** @internal */
	constructor(host: PagedHost<T>, options: PagedOptions) {
		this.#host = host;
		this.#limit = Math.min(MAX_PAGE, options.limit ?? 50);
		this.#poll = options.poll ?? 0;
		this.#store = new Derived(() =>
			this.compute({
				status: this.#status,
				error: this.#error,
				hasMore: this.#next !== null,
				loadingMore: this.#more !== null,
			}),
		);
	}

	/** @internal */
	protected abstract compute(base: PagedSnapshot): S;
	/** @internal What tells one item from another. */
	protected abstract key(item: T): string;
	/** @internal Brings the items up to date. With `live` false it was heard before, and nothing is read for it. */
	protected abstract apply(h: Happening, live: boolean): void;

	/** The list now. The same object until something changes. */
	readonly getSnapshot = (): S => this.#store.getSnapshot();

	/** Calls `listener` when the snapshot changed. The list is kept up to date while somebody listens or it is remembered. */
	readonly subscribe = (listener: () => void): (() => void) => {
		if (this.#listeners === 0) this.look();
		if (this.#listeners++ === 0) {
			this.#away = false;
			this.#start();
			this.onShown?.(true);
		}
		const stop = this.#store.subscribe(listener);
		let stopped = false;
		return () => {
			if (stopped) return;
			stopped = true;
			stop();
			if (--this.#listeners > 0) return;
			queueMicrotask(() => (this.#away ||= this.#listeners === 0));
			this.#stop?.();
			this.onShown?.(false);
		};
	};

	/** Reads the first page unless it was read already. Never rejects: see `error` in the snapshot. */
	load(): Promise<void> {
		if (this.#first) return this.#first;
		return this.#status === 'ready' && !this.#behind ? Promise.resolve() : this.refresh();
	}

	/** Reads what is held again, up to 200 items. Never rejects. */
	refresh(): Promise<void> {
		const gen = ++this.#gen;
		const again = this.#behind;
		this.#behind = false;
		clearTimeout(this.#soon);
		this.#soon = undefined;
		if (this.#status !== 'ready') this.#status = 'loading';
		const began = Date.now();
		this.#readAt = began;
		const p = this.#host
			.read({ limit: Math.min(MAX_PAGE, Math.max(this.#limit, this.items.length)) })
			.then(
				(page) => {
					if (gen !== this.#gen) return;
					this.items = [];
					this.#status = 'ready';
					this.#take(page, began);
				},
				(e: unknown) => {
					if (gen !== this.#gen) return;
					this.#error = asFluxError(e);
					if (this.#status !== 'ready') this.#status = 'error';
					else if (again && this.#error.retryable) this.#behind = true;
					else if (again) {
						// The server does not give it to the visitor any more.
						this.items = [];
						this.#next = null;
						this.#status = 'error';
					}
				},
			)
			.finally(() => {
				if (gen !== this.#gen) return;
				this.#first = null;
				this.#away ||= this.#listeners === 0;
				this.#store.invalidate();
				// The visitor became somebody else while it was on its way.
				if (this.#status === 'ready' && !this.#error && this.#as !== this.#host.me()) this.viewerChanged();
			});
		this.#first = p;
		this.#store.invalidate();
		return p;
	}

	/** Reads the next page in. Never rejects. */
	loadMore(): Promise<void> {
		if (this.#more) return this.#more;
		if (this.#first) return this.#first.then(() => this.loadMore());
		if (this.#next === null) return Promise.resolve();
		const gen = this.#gen;
		const began = Date.now();
		const p = this.#host
			.read({ limit: this.#limit, cursor: this.#next })
			.then(
				(page) => {
					if (gen === this.#gen) this.#take(page, began);
				},
				(e: unknown) => {
					if (gen === this.#gen) this.#error = asFluxError(e);
				},
			)
			.finally(() => {
				if (this.#more === p) this.#more = null;
				this.#store.invalidate();
			});
		this.#more = p;
		this.#store.invalidate();
		return p;
	}

	/** @internal */
	keep(on: boolean): void {
		this.#kept = on;
		if (on) this.#known = true;
		this.#follow();
	}

	/** @internal */
	look(): void {
		if (!this.#known || this.#listeners > 0) return;
		this.#store.invalidate();
		if (this.#status === 'idle' || this.#first) return;
		const me = this.#host.me();
		if (this.#as !== null && this.#as !== me) return this.wipe();
		const since = Math.max(this.#from, this.#host.unbroken?.() ?? Infinity);
		if (this.#status === 'ready' && this.#away && (!this.#detach || this.#as !== me || this.#readAt < since)) this.#behind = true;
	}

	/** @internal */
	wipe(error: FluxError | null = null): void {
		if (!this.#first) this.#gen++;
		this.items = [];
		this.#next = null;
		this.#as = null;
		this.#status = this.#first ? 'loading' : error ? 'error' : 'idle';
		this.#error = error;
		this.#behind = false;
		this.#store.invalidate();
	}

	/** @internal */
	invalidate(): void {
		this.#store.invalidate();
	}

	/** Hears of the board while somebody listens or it is remembered. */
	#follow(): void {
		if (this.#listeners > 0 || this.#kept) {
			if (this.#detach) return;
			this.#from = Date.now();
			this.#detach = this.#host.attach(this);
		} else {
			this.#detach?.();
			this.#detach = null;
		}
	}

	/** @internal */
	heard(h: Happening): void {
		// What is being read may have the room that is gone.
		if (this.#first && ('replaced' in h || 'role' in h || ('change' in h && h.change.deleted))) this.soon();
		if (this.#status !== 'ready') return; // what is being read is brought up to date when it is there
		this.apply(h, true);
		this.#store.invalidate();
	}

	/** @internal Reads again before long, and not for each of many reasons that come at once. */
	soon(): void {
		if (this.#soon !== undefined || this.#listeners === 0 || this.#status === 'idle') return;
		const wait = Math.max(SOON_MS, this.#readAt + SOON_GAP_MS - Date.now());
		this.#soon = setTimeout(() => {
			this.#soon = undefined;
			// A read that is under way began before what this is about.
			void (this.#first ?? this.#more ?? Promise.resolve()).then(() => {
				if (this.#listeners > 0) return this.refresh();
			});
		}, wait);
	}

	/** @internal The visitor is somebody else, or somebody at last. */
	viewerChanged(): void {
		if (this.#status === 'idle' || this.#first || this.#as === this.#host.me()) return;
		// It is looked at when it is shown again.
		if (this.#known && this.#listeners === 0) return;
		if (this.#as !== null) {
			// What was read is about another one.
			this.items = [];
			this.#next = null;
			this.#status = 'loading';
		}
		void this.refresh();
	}

	/** @internal */
	dispose(): void {
		this.#gen++;
		this.#stop?.();
	}

	#take(page: ItemPage<T>, began: number): void {
		const held = new Set(this.items.map((x) => this.key(x)));
		this.items = [...this.items, ...page.items.filter((x) => !held.has(this.key(x)))];
		this.#next = page.next;
		this.#as = page.as;
		this.#error = null;
		for (const h of this.#host.since(began - CROSSING_MS)) this.apply(h, false);
	}

	#start(): void {
		this.#follow();
		// Nothing was heard while nobody listened.
		if (this.#status === 'ready' && (!this.#known || this.#behind) && Date.now() - this.#readAt > 1_000) this.soon();

		const idle = () =>
			this.#status === 'idle' ||
			this.#first !== null ||
			this.#more !== null ||
			(this.#error !== null && !this.#error.retryable) ||
			!isActive(this.#host.activity) ||
			globalThis.document?.visibilityState === 'hidden';
		let timer: ReturnType<typeof setTimeout> | undefined;
		const plan = () => {
			timer = setTimeout(
				() => {
					if (!idle()) void this.refresh();
					plan();
				},
				this.#poll * (0.9 + Math.random() * 0.2),
			);
		};
		const back = () => {
			if (!idle() && Date.now() - this.#readAt > FOCUS_GAP_MS) void this.refresh();
		};
		let deaf: (() => void) | undefined;
		if (this.#poll > 0) {
			plan();
			deaf = this.#host.activity?.subscribe(back);
			globalThis.addEventListener?.('focus', back);
			globalThis.document?.addEventListener('visibilitychange', back);
		}
		this.#stop = () => {
			this.#stop = null;
			this.#follow();
			clearTimeout(timer);
			deaf?.();
			clearTimeout(this.#soon);
			this.#soon = undefined;
			globalThis.removeEventListener?.('focus', back);
			globalThis.document?.removeEventListener('visibilitychange', back);
		};
	}
}
