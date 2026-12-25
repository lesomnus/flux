import { type Happening, Paged, type PagedHost, type PagedOptions, type PagedSnapshot } from './paged.ts';
import type { Mention } from './types.ts';

/** What a list of mentions takes. */
export type MentionListOptions = PagedOptions;

/** What a {@link MentionList} holds. */
export interface MentionListSnapshot extends PagedSnapshot {
	/** The newest first. */
	readonly mentions: readonly Mention[];
}

/** The messages of the board that mention the visitor. New ones come in while the socket is open. */
export class MentionList extends Paged<Mention, MentionListSnapshot> {
	readonly #host: PagedHost<Mention>;

	/** @internal */
	constructor(host: PagedHost<Mention>, options: MentionListOptions) {
		super(host, options);
		this.#host = host;
	}

	/** @internal */
	protected compute(base: PagedSnapshot): MentionListSnapshot {
		return { ...base, mentions: this.items };
	}

	/** @internal */
	protected key(m: Mention): string {
		return m.event.id;
	}

	/** @internal */
	protected apply(h: Happening, live: boolean): void {
		if ('read' in h) {
			this.items = this.items.map((m) =>
				m.room === h.room && !m.read && m.event.seq <= h.read ? { ...m, read: true } : m,
			);
		} else if ('event' in h) {
			const { event: e, room } = h;
			const me = this.#host.me();
			if (e.type === 'm.redaction') {
				this.items = this.items.filter((m) => m.event.id !== e.target);
			} else if (e.type === 'm.hold') {
				this.items = this.items.map((m) =>
					m.event.id === e.target ? { ...m, event: { ...m.event, held: true, body: null, content: null, files: [] } } : m,
				);
			} else if (e.type === 'm.release') {
				if (live && this.items.some((m) => m.event.id === e.target)) this.soon(); // for its text
			} else if (e.type === 'm.edit') {
				this.items = this.items.map((m) =>
					m.event.id === e.target && e.seq > (m.event.editedSeq ?? 0)
						? { ...m, event: { ...m.event, body: e.body, content: e.content, editedSeq: e.seq } }
						: m,
				);
			} else if (me !== null && e.mentions.includes(me) && !this.items.some((m) => m.event.id === e.id)) {
				this.items = [{ room, read: false, event: e }, ...this.items];
			}
		} else if ('members' in h) {
			// Nothing here is about it.
		} else if (live && 'role' in h && h.role !== null) {
			this.soon(); // for what was there before
		} else if (live && (!('change' in h) || h.change.deleted)) {
			this.items = this.items.filter((m) => m.room !== h.room);
			this.soon();
		}
	}
}
