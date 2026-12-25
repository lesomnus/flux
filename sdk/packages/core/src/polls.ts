import { type FluxEvent, type MyVote, type Participant, pollOf, type Poll, type WirePoll } from './types.ts';
import { Due } from './util.ts';

/** @internal A poll as it should be shown. */
export interface PollView {
	readonly poll: Poll;
	readonly myVote: MyVote | null;
}

/** @internal */
export interface PollHost {
	read(id: string): Promise<{ poll: WirePoll; my_vote: MyVote | null }>;
	me(): Participant | null;
	isMe(id: string | undefined): boolean;
	serverNow(): number;
	/** The view of a poll is another one. */
	changed(id: string): void;
}

interface Counted {
	seq: number;
	by: 1 | -1;
	options: readonly number[];
}

interface Entry {
	/** As it was read, with all votes until `asOf`; null when only votes were heard of. */
	poll: Poll | null;
	asOf: number;
	/** Undefined when nobody said. */
	mine: MyVote | null | undefined;
	/** What came after `asOf`, by the id of the event. */
	heard: Map<string, Counted>;
	/** A vote or its redaction that was seen, which the server tells of twice at times. */
	closed: boolean;
	view: PollView | null;
	/** When it is read again. */
	timer: ReturnType<typeof setTimeout> | undefined;
	at: number;
	reading: boolean;
	/** Something was heard while it was read, which the answer may lack. */
	again: boolean;
	/** How often a poll that is over was read without its results. */
	missed: number;
}

/** Everybody hears of a vote whose options are not told at once, and asks once for several, in ms. */
const ASK_MS = 2_000;
const ASK_SPREAD_MS = 2_000;
/** The clock here may be ahead of the server's, or the answer lost: the results of a poll that is over are asked for so often. */
const ASK_TIMES = 5;

/**
 * @internal The polls of a room, for its timeline and its lists alike: how each was when it was
 * read, and what was voted since. Where the options of a vote are told it counts along, and
 * otherwise it asks.
 */
export class Polls {
	readonly #host: PollHost;
	readonly #entries = new Map<string, Entry>();
	readonly #closing: Due;
	#disposed = false;

	constructor(host: PollHost) {
		this.#host = host;
		this.#closing = new Due(host.serverNow, (id) => {
			this.#touch(id);
			this.#askHidden(id, false);
		});
	}

	view(id: string): PollView | null {
		const e = this.#entries.get(id);
		return e?.poll ? (e.view ??= this.#compute(e, e.poll)) : null;
	}

	/** A message was read whose summary has all until `asOf`; with `whole` what is not said of the reader's vote is that there is none. */
	saw(m: FluxEvent, asOf: number, whole: boolean): void {
		if (!m.poll) return;
		const e = this.#entry(m.id);
		if (whole || m.myVote) e.mine = m.myVote;
		else if (m.poll.voters === 0 || !this.#host.me()) e.mine ??= null;
		if (!e.poll || asOf >= e.asOf) this.#take(e, m.poll, asOf);
		if (m.poll.closesAt && !m.poll.closed) this.#closing.add(m.id, Date.parse(m.poll.closesAt));
		this.#touch(m.id);
		if (e.mine === undefined) this.#ask(m.id, 0);
	}

	/** An event of the room, possibly more than once. */
	heard(event: FluxEvent): void {
		const { type, target } = event;
		if (type === 'm.vote' && target) {
			const e = this.#entry(target);
			const mine = this.#host.isMe(event.sender?.id);
			if (mine) e.mine = { id: event.id, options: event.options ?? [] };
			this.#count(target, e, event, 1, mine);
		} else if (type === 'm.redaction' && target && event.relatesTo && event.key === null) {
			const e = this.#entry(event.relatesTo);
			const mine = e.mine?.id === target;
			if (mine) e.mine = null;
			this.#count(event.relatesTo, e, event, -1, mine);
		} else if (type === 'm.redaction' && target) {
			this.#drop(target);
		} else if (type === 'm.poll_close' && target) {
			this.#entry(target).closed = true;
			this.#touch(target);
			this.#askHidden(target, true);
		}
	}

	#count(id: string, e: Entry, event: FluxEvent, by: 1 | -1, mine: boolean): void {
		if (event.seq > e.asOf && !e.heard.has(event.id)) e.heard.set(event.id, { seq: event.seq, by, options: event.options ?? [] });
		this.#touch(id);
		if (e.poll && e.poll.results !== 'always') this.#ask(id, mine ? 0 : ASK_MS + Math.random() * ASK_SPREAD_MS);
	}

	/** The visitor is somebody else, who voted for something else. */
	viewerChanged(): void {
		for (const [id, e] of this.#entries) {
			e.mine = this.#host.me() && this.view(id)?.poll.voters ? undefined : null;
			if (e.poll) this.#touch(id);
			if (e.mine === undefined && e.poll) this.#ask(id, 0);
		}
	}

	/** Reads a poll again, such as after a refusal. */
	refresh(id: string): void {
		if (this.#entries.has(id)) this.#ask(id, 0);
	}

	/** The room is gone, and all in it. */
	clear(): void {
		for (const id of [...this.#entries.keys()]) this.#drop(id);
	}

	dispose(): void {
		this.#disposed = true;
		this.clear();
	}

	#drop(id: string): void {
		clearTimeout(this.#entries.get(id)?.timer);
		this.#entries.delete(id);
		this.#closing.delete(id);
	}

	#entry(id: string): Entry {
		let e = this.#entries.get(id);
		if (!e) {
			e = { poll: null, asOf: 0, mine: undefined, heard: new Map(), closed: false, view: null, timer: undefined, at: 0, reading: false, again: false, missed: 0 };
			this.#entries.set(id, e);
		}
		return e;
	}

	#touch(id: string): void {
		const e = this.#entries.get(id);
		if (!e?.poll) return;
		e.view = null;
		this.#host.changed(id);
	}

	#take(e: Entry, poll: Poll, asOf: number): void {
		// The log does not tell who voted what they may see of it: until that is read, what was seen stays.
		e.poll = poll.votes === null && e.mine && e.poll?.votes ? { ...poll, votes: e.poll.votes } : poll;
		e.asOf = asOf;
		for (const [id, c] of e.heard) if (c.seq <= asOf) e.heard.delete(id);
	}

	#isClosed(e: Entry, poll: Poll): boolean {
		return poll.closed || e.closed || (poll.closesAt !== null && Date.parse(poll.closesAt) <= this.#host.serverNow());
	}

	#compute(e: Entry, poll: Poll): PollView {
		const closed = this.#isClosed(e, poll);
		let { voters } = poll;
		// Who took a vote back may not see the results any more.
		const shown = poll.results === 'always' || closed || (poll.results === 'voted' && e.mine !== null && e.mine !== undefined);
		const votes = shown && poll.votes ? [...poll.votes] : null;
		for (const c of e.heard.values()) {
			voters += c.by;
			if (votes) for (const o of c.options) if (o in votes) votes[o] = Math.max(0, votes[o]! + c.by);
		}
		return { poll: { ...poll, closed, votes, voters: Math.max(0, voters) }, myVote: e.mine ?? null };
	}

	/** A poll was closed: what nobody could see may be seen now. */
	#askHidden(id: string, spread: boolean): void {
		const v = this.view(id);
		if (v && !v.poll.votes) this.#ask(id, (spread ? 0 : 500) + Math.random() * ASK_SPREAD_MS);
	}

	#ask(id: string, after: number): void {
		const e = this.#entries.get(id);
		if (!e || this.#disposed) return;
		if (e.reading) {
			e.again = true;
			return;
		}
		const at = Date.now() + after;
		if (e.timer !== undefined && e.at <= at) return;
		clearTimeout(e.timer);
		e.at = at;
		e.timer = setTimeout(() => void this.#read(id, e), after);
	}

	async #read(id: string, e: Entry): Promise<void> {
		e.timer = undefined;
		e.reading = true;
		const me = this.#host.me()?.id;
		const until = Math.max(e.asOf, ...[...e.heard.values()].map((c) => c.seq));
		const was = e.mine;
		const got = await this.#host.read(id).catch(() => null); // what is known stays
		e.reading = false;
		if (this.#entries.get(id) !== e) return;
		if (got) {
			if (me === this.#host.me()?.id && e.mine === was) e.mine = got.my_vote ?? null;
			const poll = pollOf(got.poll)!;
			// The answer does not say until when it counts, which only matters where one counts along.
			if (e.poll?.results !== 'always') this.#take(e, poll, until);
			else if (poll.closed) e.closed = true;
			this.#touch(id);
		}
		const v = this.view(id);
		if (v?.poll.closed && !v.poll.votes && ++e.missed < ASK_TIMES) e.again = true;
		if (e.again) {
			e.again = false;
			this.#ask(id, ASK_MS + Math.random() * ASK_SPREAD_MS);
		}
	}
}
