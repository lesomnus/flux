import type { FluxError } from './errors.ts';
import type { EventDraft, FluxEvent, Message, Participant } from './types.ts';

/** @internal A message on its way out. */
export interface Outgoing {
	id: string;
	draft: EventDraft;
	ts: string;
	status: 'pending' | 'failed' | 'sent';
	/** Set once it is `sent`. */
	event: FluxEvent | null;
	error: FluxError | null;
	/** Kept so the message object is the same until something changes. */
	view: Message | null;
}

/** @internal */
export function outgoingView(o: Outgoing, me: Participant | null): Message {
	return (o.view ??= {
		id: o.id,
		seq: o.event?.seq ?? null,
		ts: o.event?.ts ?? o.ts,
		sender: o.event?.sender ?? me,
		mine: true,
		body: o.draft.body ?? '',
		content: o.draft.content ?? null,
		thread: o.draft.thread ?? null,
		replyTo: o.draft.replyTo ?? null,
		edited: false,
		redacted: false,
		reactions: {},
		myReactions: [],
		replyCount: 0,
		score: 0,
		status: o.status,
		error: o.error,
	});
}
