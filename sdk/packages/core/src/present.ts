import type { Blocks } from './people.ts';
import { type Store, Value } from './store.ts';
import type { Participant } from './types.ts';

/** Whether a client has its visitor among who is here, and is told who else is. Both are on without it. */
export interface PresenceOptions {
	/**
	 * False: the others are not told that the visitor is there. It holds on a board whose `presence.list` is
	 * `optional`; one with `required` lists everybody all the same. Staff see them, and they are counted.
	 */
	show?: boolean;
	/** False: the server sends this client no list of who is there, and `room.present` stays null. The count comes all the same. */
	receive?: boolean;
}

/**
 * What {@link PresenceOptions} say, to be changed at any time, as by a switch in the visitor's settings.
 * It is of this client alone and is kept nowhere: set it again on each page and device.
 */
export class PresenceSwitch {
	#show: boolean;
	#receive: boolean;
	readonly #changed: () => void;

	/** @internal */
	constructor({ show = true, receive = true }: PresenceOptions, changed: () => void) {
		this.#show = show;
		this.#receive = receive;
		this.#changed = changed;
	}

	/** Whether the visitor asks to be among who is here. */
	get show(): boolean {
		return this.#show;
	}
	set show(on: boolean) {
		if (on === this.#show) return;
		this.#show = on;
		this.#changed();
	}

	/** Whether this client is told who is here. */
	get receive(): boolean {
		return this.#receive;
	}
	set receive(on: boolean) {
		if (on === this.#receive) return;
		this.#receive = on;
		this.#changed();
	}
}

/** Who is in a room. */
export interface Present {
	/**
	 * The users that have the room open, each once, the visitor included, in no order that means anything. Without
	 * anonymous visitors, who are only counted, and whom the visitor blocks. Empty when `truncated`.
	 */
	readonly participants: readonly Participant[];
	/** About how many connections the room has: at least as many as are listed. */
	readonly count: number;
	/** Whether there are too many to list. */
	readonly truncated: boolean;
}

/** @internal What a `presence` frame says. */
export interface PresenceFrame {
	count: number;
	joined: readonly Participant[];
	left: readonly string[];
	/** All of them, in place of what there was. */
	present: readonly Participant[] | null;
	truncated: boolean;
}

/** @internal What `GET R/presence` answers. */
export interface WirePresence {
	count: number | null;
	participants: Participant[] | null;
	truncated: boolean;
}

/** How often the list is read anew while somebody listens, in ms: a frame that was lost is made up for then. docs/limits.md has it. */
const REREAD_MS = 2 * 60_000;

/** @internal The list of a room, as the frames have it. */
export class PresentList implements Store<Present | null> {
	readonly #state = new Value<Present | null>(null);
	readonly #read: () => Promise<WirePresence>;
	readonly #blocks: Blocks;
	/** By id; null while nobody says who is there. */
	#all: Map<string, Participant> | null = null;
	#truncated = false;
	#count = 0;
	#listeners = 0;
	/** When all of it was last said. */
	#knownAt = 0;
	/** Bumped when all of it is said, so that an answer which was asked for before is told apart. */
	#turn = 0;
	/** Who came and who went, with null, while it is being read. */
	#since: Map<string, Participant | null> | null = null;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(read: () => Promise<WirePresence>, blocks: Blocks) {
		this.#read = read;
		this.#blocks = blocks;
	}

	readonly getSnapshot = (): Present | null => this.#state.getSnapshot();

	readonly subscribe = (listener: () => void): (() => void) => {
		const stop = this.#state.subscribe(listener);
		this.#listeners++;
		this.#plan();
		let on = true;
		return () => {
			if (!on) return;
			on = false;
			stop();
			this.#listeners--;
			this.#plan();
		};
	};

	/** All of them, or null where there is no list. */
	whole(all: readonly Participant[] | null, truncated: boolean): void {
		this.#turn++;
		this.#since = null;
		this.#all = all && new Map(all.map((p) => [p.id, p]));
		this.#truncated = truncated;
		this.#knownAt = Date.now();
		this.#plan();
		this.redraw();
	}

	heard({ count, joined, left, present, truncated }: PresenceFrame, wanted: boolean): void {
		this.#count = count;
		if (wanted && (present || truncated)) return this.whole(present ?? [], truncated);
		if (this.#all && !this.#truncated) {
			for (const p of joined) {
				this.#all.set(p.id, p);
				this.#since?.set(p.id, p);
			}
			for (const id of left) {
				this.#all.delete(id);
				this.#since?.set(id, null);
			}
		}
		this.redraw();
	}

	/** Forgets it all, as when there is no socket. */
	clear(): void {
		this.#count = 0;
		this.whole(null, false);
	}

	/** Makes the snapshot anew, as when the visitor blocks somebody. */
	redraw(): void {
		if (!this.#all) return this.#state.set(null);
		const participants = [...this.#all.values()].filter((p) => !this.#blocks.has(p.id));
		const now: Present = { participants, count: Math.max(this.#count, this.#all.size), truncated: this.#truncated };
		const was = this.#state.getSnapshot();
		const same =
			was?.count === now.count &&
			was.truncated === now.truncated &&
			was.participants.length === participants.length &&
			was.participants.every((p, i) => p === participants[i]);
		if (!same) this.#state.set(now);
	}

	#plan(): void {
		clearTimeout(this.#timer);
		if (!this.#all || this.#listeners === 0) return;
		this.#timer = setTimeout(() => void this.#reread(), Math.max(0, this.#knownAt + REREAD_MS - Date.now()));
	}

	async #reread(): Promise<void> {
		const turn = this.#turn;
		const since = (this.#since = new Map<string, Participant | null>());
		const w = await this.#read().catch(() => null);
		if (turn !== this.#turn) return;
		this.#since = null;
		if (!w) {
			// What there is stays, and the next time will do.
			this.#knownAt = Date.now();
			return this.#plan();
		}
		// What was heard meanwhile may be newer than the answer, and is right if it is older.
		const all = w.participants && !w.truncated ? new Map(w.participants.map((p) => [p.id, p])) : null;
		if (all) for (const [id, p] of since) p ? all.set(id, p) : all.delete(id);
		this.whole(all ? [...all.values()] : w.participants && [], w.truncated);
	}
}
