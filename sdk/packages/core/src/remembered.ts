import type { FluxError } from './errors.ts';

/** How a client keeps the lists it makes. */
export interface ListsOptions {
	/**
	 * Whether lists of messages, of replies and of who reacted are remembered when nothing shows them any
	 * more, so that coming back to one shows it at once. On by default. With false every `room.list()` and
	 * `room.reactorList()` makes a list of its own, which reads anew.
	 */
	remember?: boolean;
}

/** @internal A list that can be remembered. */
export interface Rememberable {
	/** Has it follow its room also while nobody listens, or not any more. */
	keep(on: boolean): void;
	/** It is about to be shown again: what it may have missed is read by the next `load()`. */
	look(): void;
	/** Lets go of all that it holds, for `error` when there is one. What is being read still comes, unless it is for somebody else. */
	wipe(error?: FluxError): void;
	invalidate(): void;
	/** Told when somebody listens at last, and when nobody does any more. */
	onShown: ((shown: boolean) => void) | null;
}

interface Entry {
	key: string;
	room: string;
	list: Rememberable;
	/** Which `initial` it began with. */
	at: number | undefined;
	shown: boolean;
	timer: ReturnType<typeof setTimeout> | undefined;
}

const PER_ROOM = 20;
const PER_CLIENT = 100;
const KEEP_MS = 5 * 60_000;

/**
 * @internal The lists of a client, by all that makes a difference to what they hold. Whoever asks for the same
 * gets the same one. Whether it is still right is for the list to say; here is only how many there are and for how long.
 */
export class Remembered {
	/** The least recently used first. */
	readonly #entries = new Map<string, Entry>();
	#on: boolean;

	constructor({ remember = true }: ListsOptions = {}) {
		this.#on = remember;
	}

	/** The list of this key, or the one that `make` makes. One that began with another `initial` will not do. */
	get<L extends Rememberable>(room: string, of: readonly unknown[], make: () => L, at?: number): L {
		if (!this.#on) return make();
		const key = JSON.stringify([room, ...of]);
		const was = this.#entries.get(key);
		if (was && (at === undefined || was.at === at)) {
			this.#use(was);
			was.list.look();
			return was.list as L;
		}
		if (was) this.#evict(was);
		const list = make();
		const entry: Entry = { key, room, list, at, shown: false, timer: undefined };
		list.onShown = (shown) => this.#shown(entry, shown);
		this.#put(entry);
		return list;
	}

	/** Those of the room that nobody shows are gone at once, with all that is in them. */
	drop(room: string, error?: FluxError): void {
		for (const e of [...this.#entries.values()]) {
			if (e.room !== room || e.shown) continue;
			this.#evict(e);
			e.list.wipe(error);
		}
	}

	/** What is shown of the room is to be worked out again. */
	invalidate(room: string): void {
		for (const e of this.#entries.values()) if (e.room === room) e.list.invalidate();
	}

	/** The client is closed. */
	close(): void {
		this.#on = false;
		for (const e of [...this.#entries.values()]) {
			this.#evict(e);
			if (!e.shown) e.list.wipe();
		}
	}

	#put(e: Entry): void {
		this.#entries.set(e.key, e);
		e.list.keep(true);
		this.#use(e);
		this.#bound(e);
	}

	/** It is the most recently used one, and its time begins again. */
	#use(e: Entry): void {
		this.#entries.delete(e.key);
		this.#entries.set(e.key, e);
		clearTimeout(e.timer);
		e.timer = undefined;
		if (e.shown) return;
		e.timer = setTimeout(() => this.#evict(e), KEEP_MS);
		// A process is not to wait for it.
		(e.timer as { unref?: () => void }).unref?.();
	}

	#shown(e: Entry, shown: boolean): void {
		e.shown = shown;
		if (this.#entries.get(e.key) === e) {
			this.#use(e);
			if (!shown) this.#bound();
		} else if (shown && this.#on && !this.#entries.has(e.key)) {
			// Whoever had it held on to it for longer than it was remembered.
			this.#put(e);
		}
	}

	/** Those that are shown count, but stay, as does the one that was just asked for. */
	#bound(asked?: Entry): void {
		for (const e of [...this.#entries.values()]) {
			if (e.shown || e === asked) continue;
			const size = this.#entries.size;
			if (size > PER_CLIENT || this.#of(e.room) > PER_ROOM) this.#evict(e);
			else if (size <= PER_ROOM) return;
		}
	}

	#of(room: string): number {
		let n = 0;
		for (const e of this.#entries.values()) if (e.room === room) n++;
		return n;
	}

	#evict(e: Entry): void {
		clearTimeout(e.timer);
		e.timer = undefined;
		if (this.#entries.get(e.key) === e) this.#entries.delete(e.key);
		e.list.keep(false);
	}
}
