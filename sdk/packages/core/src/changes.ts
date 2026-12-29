import type { PollView } from './polls.ts';
import { erased, type FluxEvent, type Message, type Participant, previewsIn } from './types.ts';

/** @internal */
export interface Reaction {
	target: string;
	key: string;
	sender: string | undefined;
}

/** @internal An event of the room, as those who show messages of it hear of it. */
export interface Heard {
	event: FluxEvent;
	message: () => Message;
	/** On the redaction of a reaction: which one, when it is known. */
	reaction: Reaction | undefined;
}

type Change = (m: Message) => Message;

/** Messages that were read with their summaries, and are kept up to date with what is heard. */
export abstract class RoomMessages {
	/** @internal Changes a message, if it is there. */
	protected abstract change(id: string, fn: Change): void;

	/** @internal A message as it was read again. Its summary here may be newer. */
	replace(now: Message): void {
		this.change(now.id, (m) =>
			m.redacted
				? m
				: { ...now, reactions: m.reactions, myReactions: m.myReactions, replyCount: m.replyCount, score: m.score },
		);
	}

	/** @internal Votes were cast, or it is known what the visitor voted. */
	polled(id: string, { poll, myVote }: PollView): void {
		this.change(id, (m) => (m.poll ? { ...m, poll, myVote } : m));
	}

	/** @internal Its time is over. */
	expired(id: string): void {
		this.change(id, (m) => (m.redacted ? m : gone(m)));
	}

	/** @internal The participant is known to have made this reaction. */
	markMine(target: string, key: string): void {
		this.change(target, (m) => (m.myReactions.includes(key) ? m : { ...m, myReactions: [...m.myReactions, key] }));
	}
}

/** @internal What an event changes of the messages that are there: of which, and how. */
export function about(
	{ event: e, reaction }: Heard,
	host: { me(): Participant | null; reveal(id: string, seq: number): void },
): [id: string, change: Change][] {
	const reacted = (key: string, by: 1 | -1, sender: string | undefined): Change => {
		const mine = sender !== undefined && sender === host.me()?.id;
		return (m) => {
			if (m.redacted) return m;
			const { [key]: was = 0, ...rest } = m.reactions;
			const now = Math.max(0, was + by);
			const others = m.myReactions.filter((k) => k !== key);
			return {
				...m,
				reactions: now > 0 ? { ...m.reactions, [key]: now } : rest,
				score: Math.max(0, m.score + by),
				myReactions: mine ? (by > 0 ? [...others, key] : others) : m.myReactions,
			};
		};
	};
	const { target } = e;
	if (e.type === 'm.message') return e.thread ? [[e.thread, (m) => ({ ...m, replyCount: m.replyCount + 1 })]] : [];
	if (!target) return [];
	switch (e.type) {
		case 'm.reaction':
			return e.key === null ? [] : [[target, reacted(e.key, 1, e.sender?.id)]];
		case 'm.edit':
			return [[target, (m) => (m.redacted ? m : { ...m, body: e.body ?? '', content: e.content, edited: true })]];
		case 'm.preview': {
			const previews = previewsIn(e);
			return previews ? [[target, (m) => (m.redacted ? m : { ...m, previews })]] : [];
		}
		case 'm.hold':
			return [
				[target, (m) => (m.redacted ? m : { ...m, hidden: true, ...(m.mine ? {} : { body: '', content: null, files: [], poll: null, myVote: null, previews: [] }) })],
			];
		case 'm.release':
			return [
				[
					target,
					(m) => {
						if (!m.hidden) return m;
						if (m.mine) return { ...m, hidden: false };
						if (m.seq !== null) host.reveal(m.id, m.seq);
						return m;
					},
				],
			];
		case 'm.redaction':
			if (reaction) return [[reaction.target, reacted(reaction.key, -1, reaction.sender)]];
			// A reaction this page never saw: the server says what it was on.
			if (e.relatesTo && e.key !== null) return [[e.relatesTo, reacted(e.key, -1, undefined)]];
			return [[target, (m) => ({ ...gone(m), ...(erased(e, null) ? { sender: erased(e, m.sender), mine: false } : {}) })]];
	}
	return [];
}

/** @internal What is left of a message that was redacted. */
export function gone(m: Message): Message {
	return {
		...m, body: '', content: null, mentions: [], files: [], redacted: true, hidden: false, reactions: {}, myReactions: [], score: 0,
		poll: null, myVote: null, previews: [],
	};
}
