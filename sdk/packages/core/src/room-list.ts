import { type Happening, Paged, type PagedHost, type PagedOptions, type PagedSnapshot } from './paged.ts';
import type { FluxEvent, RoomListing } from './types.ts';

/** What a list of rooms takes. */
export interface RoomListOptions extends PagedOptions {
	/** Only the rooms the visitor is in: those it wrote a message in or has a read position in. */
	mine?: boolean;
	/** `recent`, the default, has the last active first. */
	order?: 'recent' | 'name';
	/** Only conversations, or with false only what is none. With `mine`, or of the unread. */
	direct?: boolean;
}

/** What a {@link RoomList} holds. */
export interface RoomListSnapshot extends PagedSnapshot {
	readonly rooms: readonly RoomListing[];
}

/** About a room that is not on the list, the list is read again at most this often. */
const MISSING_GAP_MS = 10_000;

/**
 * A list of the board's rooms: read in pages, and brought up to date with what the
 * client hears of the rooms on it. That is everything of the rooms that are live,
 * and of the others the visitor's mentions, its read positions and its own writes;
 * the rest comes with the next read.
 */
export class RoomList extends Paged<RoomListing, RoomListSnapshot> {
	readonly #which: 'all' | 'mine' | 'unread';
	readonly #order: 'recent' | 'name';
	readonly #direct: boolean | undefined;
	readonly #isMe: (id: string | undefined) => boolean;
	readonly #asked = new Map<string, number>();

	/** @internal */
	constructor(
		host: PagedHost<RoomListing> & { isMe(id: string | undefined): boolean },
		which: 'all' | 'mine' | 'unread',
		options: RoomListOptions,
	) {
		super(host, options);
		this.#which = which;
		this.#order = options.order ?? 'recent';
		this.#direct = options.direct;
		this.#isMe = host.isMe;
	}

	/** @internal */
	protected compute(base: PagedSnapshot): RoomListSnapshot {
		// One that was read stays among the items, to come back with its next event.
		const rooms = this.#which === 'unread' ? this.items.filter((r) => r.unread) : this.items;
		return { ...base, rooms };
	}

	/** @internal */
	protected key(r: RoomListing): string {
		return r.room;
	}

	/** @internal */
	protected apply(h: Happening, live: boolean): void {
		const was = this.items.find((r) => r.room === h.room);
		if (!was) {
			if (live) this.#missing(h);
			return;
		}
		if ('members' in h) return;
		if ('role' in h) {
			// What was heard before a read says nothing about what it found.
			if (!live) return;
			// One that everybody sees stays where all are.
			if (h.role === null && !(this.#which === 'all' && was.access === 'open')) this.items = this.items.filter((r) => r !== was);
			this.soon();
		} else if ('read' in h) {
			this.#swap(was, readTo(was, h.read));
		} else if ('event' in h) {
			const { event: e } = h;
			if (e.seq <= was.headSeq) return;
			this.#swap(was, this.#grown(was, e, h.by), this.#order === 'recent');
			// Something came before it that this client did not hear of.
			if (live && e.seq > was.headSeq + 1) this.soon();
		} else if ('change' in h && !h.change.deleted) {
			const { write, react, closed } = h.change;
			this.#swap(was, { ...was, write, react, closed });
			if (live) this.soon(); // for what the visitor may do now
		} else {
			// What was heard before a read says nothing about what it found.
			if (!live) return;
			this.items = this.items.filter((r) => r !== was);
			this.soon();
		}
	}

	#grown(r: RoomListing, e: FluxEvent, by: number): RoomListing {
		const joins = r.readSeq === null && e.type === 'm.message' && this.#isMe(e.sender?.id);
		return {
			...r,
			headSeq: e.seq,
			messages: Math.max(0, r.messages + by),
			lastActivity: e.ts,
			readSeq: joins ? e.seq : r.readSeq,
			unread: joins ? 0 : r.unread === null ? null : r.unread + e.seq - r.headSeq,
		};
	}

	/** Something came of a room that is not here, and may belong here. */
	#missing(h: Happening): void {
		if ('members' in h || (this.#direct && !h.room.startsWith('~'))) return;
		if ('role' in h) {
			if (h.role !== null) this.soon();
			return;
		}
		const now = Date.now();
		const joined = 'read' in h ? this.#which === 'mine' : 'event' in h && this.#isMe(h.event.sender?.id);
		if (!joined && !('event' in h)) return;
		if (this.#order === 'name' && this.getSnapshot().hasMore) return; // on a later page, it may be
		if (!joined && now - (this.#asked.get(h.room) ?? 0) < MISSING_GAP_MS) return;
		this.#asked.set(h.room, now);
		this.soon();
	}

	#swap(was: RoomListing, now: RoomListing, first = false): void {
		this.items = first
			? [now, ...this.items.filter((r) => r !== was)]
			: this.items.map((r) => (r === was ? now : r));
	}
}

function readTo(r: RoomListing, seq: number): RoomListing {
	if (seq <= (r.readSeq ?? -1)) return r;
	// Seqs below the floor do not count, so there may be fewer than the difference.
	const left = Math.max(0, r.headSeq - seq);
	return { ...r, readSeq: seq, unread: Math.min(left, r.unread ?? left) };
}
