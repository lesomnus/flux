import type { PageQuery } from './board.ts';
import { type Happening, Paged, type PagedHost, type PagedOptions, type PagedSnapshot } from './paged.ts';
import type { FluxEvent, Participant } from './types.ts';

/** What a room's `relations()` takes. */
export interface RelationsQuery extends PageQuery {
	/** Only events of this type: `m.reaction`, `m.edit` or one of the site's own. */
	type?: string;
	/** Only reactions with this key. */
	key?: string;
}

/** One page of the events that relate to another. */
export interface RelationPage {
	/** The newest first. */
	readonly events: readonly FluxEvent[];
	/** Pass it as `cursor` to read on; null on the last page. */
	readonly next: string | null;
}

/** A reaction, and whose it is. */
export interface Reactor {
	/** That of the reaction. */
	readonly id: string;
	readonly key: string;
	readonly participant: Participant;
	readonly at: string;
}

/** One page of who reacted. */
export interface ReactorPage {
	/** The newest first. */
	readonly reactors: readonly Reactor[];
	/** Pass it as `cursor` to read on; null on the last page. */
	readonly next: string | null;
}

/** What a list of who reacted takes. */
export interface ReactorListOptions extends PagedOptions {
	/** Only those with this reaction. */
	key?: string | undefined;
	/**
	 * Whoever asks for the same list gets the same one, also for some minutes after nobody listened to it any
	 * more. With false it is a list of its own that nobody else gets.
	 */
	remember?: boolean;
}

/** What a {@link ReactorList} holds. */
export interface ReactorListSnapshot extends PagedSnapshot {
	/** The newest first. */
	readonly reactors: readonly Reactor[];
}

/** @internal Null of an event that is no reaction, or one that was taken back. */
export function reactorOf(e: FluxEvent): Reactor | null {
	if (e.type !== 'm.reaction' || e.redacted || e.key === null || !e.sender) return null;
	return { id: e.id, key: e.key, participant: e.sender, at: e.ts };
}

/** @internal What a list is of. */
export interface ReactorsOf {
	room: string;
	target: string;
	key: string | undefined;
	/** Whom the visitor blocks. */
	hides: (id: string) => boolean;
}

/** Who reacted to a message. It changes with what this page hears: while the room is live, and by what is done here. */
export class ReactorList extends Paged<Reactor, ReactorListSnapshot> {
	readonly #of: ReactorsOf;

	/** @internal */
	constructor(host: PagedHost<Reactor>, of: ReactorsOf, options: PagedOptions) {
		super(host, options);
		this.#of = of;
	}

	/** @internal */
	protected compute(base: PagedSnapshot): ReactorListSnapshot {
		return { ...base, reactors: this.items.filter((r) => !this.#of.hides(r.participant.id)) };
	}

	/** @internal */
	protected key(r: Reactor): string {
		return r.id;
	}

	/** @internal */
	protected apply(h: Happening): void {
		const { room, target, key } = this.#of;
		if (h.room !== room) return;
		if ('event' in h) {
			const e = h.event;
			if (e.type === 'm.redaction') this.items = e.target === target ? [] : this.items.filter((r) => r.id !== e.target);
			const r = e.target === target ? reactorOf(e) : null;
			if (r && (key ?? r.key) === r.key && !this.items.some((x) => x.id === r.id)) this.items = [r, ...this.items];
		} else if ('replaced' in h || ('change' in h && h.change.deleted) || ('role' in h && h.role === null)) {
			this.items = [];
		}
	}
}
