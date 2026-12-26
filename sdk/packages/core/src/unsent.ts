import { FluxError, type FluxErrorCode } from './errors.ts';
import type { FileInfo, MessageDraft } from './types.ts';

/** Where messages that were not sent yet are kept. `localStorage` fits, and so does React Native's AsyncStorage. */
export interface OutboxStorage {
	getItem(key: string): string | null | Promise<string | null>;
	setItem(key: string, value: string): unknown;
	/** Without it an empty list is written in place of the last message. */
	removeItem?(key: string): unknown;
}

/** @internal A message as it is kept: what `send` was given, and what became of it. */
export interface Unsent {
	/** The id of the event, which is the key that keeps the server from storing it twice. */
	id: string;
	room: string;
	/** The participant who wrote it. Nobody else may send it. */
	by: string;
	/** When it was written, RFC 3339. */
	at: string;
	draft: Omit<MessageDraft, 'files'> & { files?: Kept[] };
	/** Why it failed, when it did; without it the message is still to be sent. */
	error?: { code: FluxErrorCode; message: string; status?: number; reason?: string; until?: string };
}

/** @internal A file that the server has. */
export type Kept = Pick<FileInfo, 'id'> & Partial<Omit<FileInfo, 'upload' | 'url'>>;

const MAX_ROOM = 50;
const MAX_BOARD = 200;
const MAX_LENGTH = 32_768;
const MAX_AGE_MS = 7 * 86_400_000;

const whole = (x: Unsent | null) =>
	typeof x?.id === 'string' && typeof x.room === 'string' && typeof x.by === 'string' && typeof x.draft === 'object' && x.draft !== null &&
	// One from the future is of a clock that was set back.
	Math.abs(Date.now() - Date.parse(x.at)) < MAX_AGE_MS;

function parse(raw: string | null): { all: Unsent[]; dropped: boolean } {
	try {
		const was = JSON.parse(raw || '[]') as Unsent[];
		const all = was.filter(whole);
		return { all, dropped: all.length < was.length };
	} catch {
		return { all: [], dropped: true }; // unreadable is the same as absent
	}
}

/**
 * The messages of this board that were written here and are not sent yet. They are kept so that a
 * reload does not lose them, whoever wrote them, for 7 days.
 */
export class Outbox {
	readonly #key: string;
	readonly #storage: () => OutboxStorage | null;
	/** What is under way in a storage that answers later; undefined with one that answers at once. */
	#tail: Promise<void> | undefined;

	/** @internal */
	constructor(board: string, storage: () => OutboxStorage | null) {
		this.#key = `flux.outbox.${board}`;
		this.#storage = storage;
	}

	/**
	 * Forgets all of them, of everybody who wrote on this board in this browser: for when
	 * somebody signs out on a machine that others use. What is on its way is still sent. It
	 * rejects when the storage does.
	 */
	async clear(): Promise<void> {
		await this.#tail;
		const s = this.#storage();
		if (s) await this.#write(s, []);
	}

	/** @internal Whether messages are kept at all. */
	get on(): boolean {
		return this.#storage() !== null;
	}

	/** @internal Gives the messages of a room, at once when the storage answers at once. */
	load(room: string, then: (kept: Unsent[]) => void): void {
		let found: Unsent[] = [];
		this.#change((all) => void (found = all.filter((x) => x.room === room)));
		if (this.#tail) void this.#tail.then(() => then(found));
		else then(found);
	}

	/** @internal Keeps a message, or keeps it anew. */
	keep(x: Unsent): void {
		if (JSON.stringify(x).length > MAX_LENGTH) return;
		this.#change((all) => {
			if (all.some((y) => y.id === x.id)) return all.map((y) => (y.id === x.id ? x : y));
			// The oldest make room.
			let over = all.filter((y) => y.room === x.room).length + 1 - MAX_ROOM;
			return [...all.filter((y) => y.room !== x.room || over-- <= 0), x].slice(-MAX_BOARD);
		});
	}

	/** @internal Notes why a message failed, unless it was forgotten meanwhile, here or in another tab. */
	failed(id: string, { code, message, status, reason, until }: FluxError): void {
		this.#change((all) => {
			if (!all.some((x) => x.id === id)) return undefined;
			return all.map((x) => (x.id === id ? { ...x, error: { code, message, status, reason, until } } : x));
		});
	}

	/** @internal */
	forget(id: string): void {
		this.#change((all) => (all.some((x) => x.id === id) ? all.filter((x) => x.id !== id) : undefined));
	}

	/** Reads what is kept and writes what `work` makes of it. A storage that fails is one that keeps nothing. */
	#change(work: (all: Unsent[]) => Unsent[] | undefined | void): void {
		const s = this.#storage();
		if (!s) return;
		const apply = (raw: string | null): unknown => {
			const { all, dropped } = parse(raw);
			const now = work(all) ?? (dropped ? all : undefined);
			return now && this.#write(s, now);
		};
		const step = () => {
			const raw = s.getItem(this.#key);
			return isPromise(raw) ? raw.then(apply) : apply(raw);
		};
		if (this.#tail) return void (this.#tail = this.#tail.then(step).then(nothing, nothing));
		try {
			const later = step();
			if (isPromise(later)) this.#tail = later.then(nothing, nothing);
		} catch {
			// It is full, or blocked: the message lasts as long as the page.
		}
	}

	#write(s: OutboxStorage, all: Unsent[]): unknown {
		return all.length > 0 || !s.removeItem ? s.setItem(this.#key, JSON.stringify(all)) : s.removeItem(this.#key);
	}
}

const nothing = () => {};
const isPromise = <T>(x: T | Promise<T>): x is Promise<T> => typeof (x as Promise<T> | null | undefined)?.then === 'function';

/** @internal */
export function errorOf({ code, message, ...details }: NonNullable<Unsent['error']>): FluxError {
	return new FluxError(code, message, details);
}
