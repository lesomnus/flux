import type { FluxError } from './errors.ts';
import { Upload } from './files.ts';
import type { EventDraft, FileInfo, FluxEvent, Message, Participant, Poll } from './types.ts';

/** @internal */
export type Attached = Upload | { readonly id: string };

/** @internal A message on its way out. */
export interface Outgoing {
	id: string;
	draft: Omit<EventDraft, 'files'> & { files?: Attached[] };
	/** Its files are not all there yet, so it did not go out. */
	uploading?: boolean;
	ts: string;
	status: 'pending' | 'failed' | 'sent' | 'held' | 'rejected';
	/** Since when it is held, by the clock here. */
	since?: number;
	/** What the server answered. */
	event: FluxEvent | null;
	error: FluxError | null;
	/** Kept so the message object is the same until something changes. */
	view: Message | null;
}

/** @internal */
export function outgoingView(o: Outgoing, me: Participant | null): Message {
	return (o.view ??= {
		id: o.id,
		seq: o.event?.seq || null,
		ts: o.event?.ts ?? o.ts,
		sender: o.event?.sender ?? me,
		mine: true,
		// Words may have been masked.
		body: o.event ? (o.event.body ?? '') : (o.draft.body ?? ''),
		content: o.event ? o.event.content : (o.draft.content ?? null),
		thread: o.draft.thread ?? null,
		replyTo: o.draft.replyTo ?? null,
		mentions: o.event?.mentions ?? o.draft.mentions ?? [],
		files: o.event ? o.event.files : (o.draft.files ?? []).map(fileOf),
		edited: false,
		redacted: o.status === 'rejected',
		hidden: false,
		blocked: false,
		reactions: {},
		myReactions: [],
		replyCount: 0,
		score: 0,
		poll: o.event ? o.event.poll : asked(o),
		myVote: null,
		previews: o.event?.previews ?? [],
		silent: o.event?.silent ?? o.draft.silent ?? false,
		expiresAt: o.event?.expiresAt ?? null,
		status: o.status,
		error: o.error,
	});
}

function asked({ draft: { poll } }: Outgoing): Poll | null {
	if (!poll) return null;
	const { options, multiple = false, named = false, results = 'always' } = poll;
	return { options, multiple, named, results, closesAt: null, closed: false, votes: null, voters: 0 };
}

function fileOf(f: Attached): FileInfo {
	if (f instanceof Upload) return { ...f.getSnapshot().file, upload: f };
	return { id: f.id, name: '', size: 0, type: '', width: null, height: null, url: null };
}

/** @internal A message that the server has and that waits for staff, or was rejected. */
export function heldBack(e: FluxEvent, since: number): Outgoing {
	const draft: Outgoing['draft'] = { type: e.type, body: e.body ?? '', content: e.content };
	if (e.thread) draft.thread = e.thread;
	if (e.replyTo) draft.replyTo = e.replyTo;
	return { id: e.id, draft, ts: e.ts, status: e.redacted ? 'rejected' : 'held', since, event: e, error: null, view: null };
}

/**
 * @internal Puts rejected messages, which may be weeks old, where they were
 * written. With `more` to page in, those older than all the messages are left out.
 */
export function weave(messages: Message[], rejected: Message[], order: 'old' | 'new', more: boolean): Message[] {
	const at = (m: Message) => Date.parse(m.ts);
	for (const r of rejected) {
		const i =
			order === 'old'
				? messages.findLastIndex((m) => at(m) <= at(r)) + 1
				: messages.findIndex((m) => at(m) < at(r));
		const oldest = order === 'old' ? i === 0 : i === -1;
		if (oldest && more) continue;
		messages.splice(i === -1 ? messages.length : i, 0, r);
	}
	return messages;
}
