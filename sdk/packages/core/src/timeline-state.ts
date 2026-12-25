import type { PollView } from './polls.ts';
import { erased, type FluxEvent, type Message, type Participant, type Preview, previewsIn } from './types.ts';

interface Node {
	event: FluxEvent;
	view: Message | null;
}

/** @internal What a state asks of its room about a message. */
export interface Known {
	poll(id: string): PollView | null;
	/** Whether its time is over. */
	over(e: FluxEvent): boolean;
}

interface Reaction {
	target: string;
	key: string;
	sender: string;
}

/**
 * @internal A contiguous stretch of a room's log and the messages it amounts
 * to. Everything that relates to a message has a larger seq than the message,
 * so a stretch that reaches the head holds all there is to know about each
 * message in it, and nothing here depends on the server's summaries. Relations
 * are kept as sets by event id, so the order they are added in does not matter:
 * pages of history go in at the front.
 */
export class TimelineState {
	events: FluxEvent[] = [];
	#nodes: Node[] = [];
	readonly #byId = new Map<string, Node>();
	readonly #idAt = new Map<number, string>();
	readonly #reactions = new Map<string, Reaction>();
	/** target -> ids of its reactions that stand */
	readonly #reactionsOf = new Map<string, Set<string>>();
	/** target -> its latest edit */
	readonly #edits = new Map<string, FluxEvent>();
	readonly #redacted = new Set<string>();
	/** target -> the redaction, when it erased its sender as well */
	readonly #erasures = new Map<string, FluxEvent>();
	readonly #replies = new Map<string, number>();
	/** target -> whether it was hidden or shown again last */
	readonly #holds = new Map<string, { seq: number; hides: boolean }>();

	/** target -> what was found behind its links last */
	readonly #previews = new Map<string, { seq: number; previews: readonly Preview[] }>();
	readonly #known: Known;

	constructor(known: Known = { poll: () => null, over: () => false }) {
		this.#known = known;
	}

	idAt(seq: number): string | undefined {
		return this.#idAt.get(seq);
	}

	has(id: string): boolean {
		return this.#byId.has(id);
	}

	/** Adds events, ascending, that come right after the last one or right before the first. */
	add(events: readonly FluxEvent[], where: 'end' | 'start'): void {
		const nodes: Node[] = [];
		for (const e of events) {
			this.#idAt.set(e.seq, e.id);
			if (e.redacted) this.#redact(e.id);
			switch (e.type) {
				case 'm.message': {
					const node: Node = { event: e, view: null };
					nodes.push(node);
					this.#byId.set(e.id, node);
					if (e.thread) {
						this.#replies.set(e.thread, (this.#replies.get(e.thread) ?? 0) + 1);
						this.#touch(e.thread);
					}
					break;
				}
				case 'm.reaction':
					if (e.target && e.key !== null) {
						this.#reactions.set(e.id, { target: e.target, key: e.key, sender: e.sender?.id ?? '' });
						if (!this.#redacted.has(e.id)) {
							let set = this.#reactionsOf.get(e.target);
							if (!set) this.#reactionsOf.set(e.target, (set = new Set()));
							set.add(e.id);
							this.#touch(e.target);
						}
					}
					break;
				case 'm.edit':
					if (e.target && e.seq > (this.#edits.get(e.target)?.seq ?? 0)) {
						this.#edits.set(e.target, e);
						this.#touch(e.target);
					}
					break;
				case 'm.preview': {
					const previews = previewsIn(e);
					if (e.target && previews && e.seq > (this.#previews.get(e.target)?.seq ?? 0)) {
						this.#previews.set(e.target, { seq: e.seq, previews });
						this.#touch(e.target);
					}
					break;
				}
				case 'm.hold':
				case 'm.release':
					if (e.target && e.seq > (this.#holds.get(e.target)?.seq ?? 0)) {
						this.#holds.set(e.target, { seq: e.seq, hides: e.type === 'm.hold' });
						this.#touch(e.target);
					}
					break;
				case 'm.redaction':
					if (e.target && erased(e, null)) this.#erasures.set(e.target, e);
					if (e.target) this.#redact(e.target);
					break;
			}
		}
		if (where === 'end') {
			for (const e of events) this.events.push(e);
			for (const n of nodes) this.#nodes.push(n);
		} else {
			this.events = [...events, ...this.events];
			this.#nodes = [...nodes, ...this.#nodes];
		}
	}

	/** Messages that these events are or show again, and whose text is not here since they were read while hidden. */
	blanks(events: readonly FluxEvent[]): FluxEvent[] {
		const out = new Set<FluxEvent>();
		for (const e of events) {
			const id = e.type === 'm.release' ? e.target : e.type === 'm.message' ? e.id : null;
			if (id === null || this.#redacted.has(id) || this.#holds.get(id)?.hides !== false) continue;
			const node = this.#byId.get(id);
			if (node && lacksText(node.event)) out.add(node.event);
		}
		return [...out];
	}

	/** Takes a message as it was read again. */
	replace(e: FluxEvent): void {
		const node = this.#byId.get(e.id);
		if (!node) return;
		const i = this.events.indexOf(node.event);
		if (i >= 0) this.events[i] = e;
		node.event = e;
		node.view = null;
	}

	#redact(id: string): void {
		if (this.#redacted.has(id)) return;
		this.#redacted.add(id);
		this.#touch(id);
		const r = this.#reactions.get(id);
		if (r) {
			this.#reactionsOf.get(r.target)?.delete(id);
			this.#touch(r.target);
		}
	}

	/** What is known of the message is something else now. */
	touch(id: string): void {
		this.#touch(id);
	}

	#touch(id: string): void {
		const node = this.#byId.get(id);
		if (node) node.view = null;
	}

	/** Makes every message be computed again, for when the viewer changed. */
	touchAll(): void {
		for (const n of this.#nodes) n.view = null;
	}

	/** The messages in seq order. One that did not change is the same object as before. */
	messages(me: Participant | null, isMe: (id: string | undefined) => boolean = (id) => id === me?.id): Message[] {
		return this.#nodes.map((n) => (n.view ??= this.#view(n.event, me, isMe(n.event.sender?.id))));
	}

	message(id: string, me: Participant | null, isMe: (id: string | undefined) => boolean): Message | undefined {
		const n = this.#byId.get(id);
		return n && (n.view ??= this.#view(n.event, me, isMe(n.event.sender?.id)));
	}

	#view(e: FluxEvent, me: Participant | null, wrote: boolean): Message {
		const erasure = this.#erasures.get(e.id);
		const mine = wrote && !erasure;
		const redacted = this.#redacted.has(e.id) || this.#known.over(e);
		const reactions: Record<string, number> = {};
		const keys: string[] = [];
		let score = 0;
		if (!redacted) {
			for (const id of this.#reactionsOf.get(e.id) ?? []) {
				const r = this.#reactions.get(id)!;
				reactions[r.key] = (reactions[r.key] ?? 0) + 1;
				score++;
				if (me && r.sender === me.id && !keys.includes(r.key)) keys.push(r.key);
			}
		}
		// The server may have applied the edit to the target already, and may know
		// of a later one than has arrived here.
		let edit = this.#edits.get(e.id);
		if (edit && edit.seq <= (e.editedSeq ?? 0)) edit = undefined;
		const hold = this.#holds.get(e.id);
		const hidden = !redacted && (hold ? hold.hides || lacksText(e) : e.held);
		const blank = redacted || (hidden && !mine);
		const poll = blank ? null : this.#known.poll(e.id);
		return {
			id: e.id,
			seq: e.seq,
			ts: e.ts,
			sender: erasure ? erased(erasure, e.sender) : e.sender,
			mine: me !== null && mine,
			body: blank ? '' : ((edit ?? e).body ?? ''),
			content: blank ? null : (edit ?? e).content,
			thread: e.thread,
			replyTo: e.replyTo,
			mentions: redacted ? [] : e.mentions,
			files: blank ? [] : e.files,
			edited: edit !== undefined || e.editedSeq !== null,
			redacted,
			hidden,
			blocked: false,
			reactions,
			myReactions: keys,
			replyCount: this.#replies.get(e.id) ?? 0,
			score,
			poll: blank ? null : (poll?.poll ?? e.poll),
			myVote: poll?.myVote ?? null,
			previews: blank ? [] : (this.#previews.get(e.id)?.previews ?? e.previews),
			silent: e.silent,
			expiresAt: e.expiresAt,
			status: 'sent',
			error: null,
		};
	}
}

/** Whether an event was read while it was hidden, by somebody who does not get its text. */
function lacksText(e: FluxEvent): boolean {
	return e.held && !e.body && e.content === null && e.files.length === 0;
}
