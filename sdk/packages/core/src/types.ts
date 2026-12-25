/** Any JSON value. */
export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/** Who may write to a room, or react in it. */
export type Policy = 'anyone' | 'users' | 'writers';

/** Someone who writes. */
export interface Participant {
	/** `p_` and 26 characters. The same person has the same id wherever the board's anonymity says so. */
	readonly id: string;
	/**
	 * `user` when the site vouched for them, `anon` when they came with a seed.
	 * `staff` is the sender of a redaction by staff, and never a session's own.
	 */
	readonly kind: 'anon' | 'user' | 'staff';
	/** Display name; empty when they have none. */
	readonly name: string;
	/** `writer`, `moderator`. Only filled for the session's own participant. */
	readonly roles?: readonly string[];
}

/** What the server says about the board when a session opens. */
export interface Board {
	readonly id: string;
	readonly preset: 'comments' | 'chat';
	readonly write: Policy;
	readonly react: Policy;
	readonly features: { readonly typing?: boolean; readonly presence?: boolean };
}

/** One entry of a room's log, as the protocol's section 4 describes it. */
export interface FluxEvent {
	/** The id its sender chose. A UUID. */
	readonly id: string;
	/** Its position in the room. */
	readonly seq: number;
	/** `m.message`, `m.reaction`, `m.edit`, `m.redaction`, or a type of the site's own. */
	readonly type: string;
	/** When the server stored it, RFC 3339. */
	readonly ts: string;
	readonly sender: Participant | null;
	readonly body: string;
	readonly content: Json;
	/** The event it is about, for a reaction, an edit and a redaction. */
	readonly target: string | null;
	/** The root message of the thread it is in. */
	readonly thread: string | null;
	readonly replyTo: string | null;
	/** What a reaction says, usually an emoji. */
	readonly key: string | null;
	/** On the redaction of a reaction: the event the reaction was on; `key` is the reaction's then. */
	readonly relatesTo: string | null;
	/** The seq of the latest edit, or null. */
	readonly editedSeq: number | null;
	readonly redacted: boolean;
	/** How many of each reaction it has, as the server counted when it was read. */
	readonly reactions: Readonly<Record<string, number>>;
	/** How many messages name it as their thread. */
	readonly replyCount: number;
	readonly score: number;
}

/** A message as it should be shown: edits, redactions and reactions already applied. */
export interface Message {
	readonly id: string;
	/** Null until the server took it. */
	readonly seq: number | null;
	readonly ts: string;
	/** Null while a message is being sent before the session opened. */
	readonly sender: Participant | null;
	/**
	 * Whether this visitor wrote it. On a board that makes a new participant for
	 * every session that includes what they wrote as an earlier one, which the
	 * server will no longer let them edit or redact.
	 */
	readonly mine: boolean;
	/** The text to show. Empty when redacted. */
	readonly body: string;
	readonly content: Json;
	readonly thread: string | null;
	readonly replyTo: string | null;
	readonly edited: boolean;
	readonly redacted: boolean;
	/** How many of each reaction it has. */
	readonly reactions: Readonly<Record<string, number>>;
	/**
	 * The reactions this session's participant has on it. A page read without a
	 * session (`publicRead`) does not know of those made before it loaded.
	 */
	readonly myReactions: readonly string[];
	readonly replyCount: number;
	readonly score: number;
	/** `pending` while it is being sent, `failed` when the SDK gave up on it. */
	readonly status: 'sent' | 'pending' | 'failed';
	/** Why it failed. */
	readonly error: import('./errors.ts').FluxError | null;
}

/** What `room.info()` answers. */
export interface RoomInfo {
	/** The seq of the newest event, 0 when nobody wrote yet. */
	readonly headSeq: number;
	/** The oldest seq still kept. */
	readonly floorSeq: number;
	readonly write: Policy;
	readonly react: Policy;
	/** Staff closed the room: it takes nothing but redactions. */
	readonly closed: boolean;
	/**
	 * Whether this participant may write, with its roles, bans and mutes counted.
	 * False when it was read without a session; `room.state` allows for that.
	 */
	readonly canWrite: boolean;
	readonly canReact: boolean;
	/** How far this participant has read; 0 when unknown. */
	readonly readSeq: number;
}

/** What staff did to this participant. */
export interface Restriction {
	readonly code: 'muted' | 'banned';
	/** When it ends, RFC 3339; null when it does not end by itself. */
	readonly until: string | null;
}

/** What a message carries. At least one of `body` and `content` should be there. */
export interface MessageDraft {
	/** Plain text, up to 16 KiB. */
	body?: string;
	/** Any JSON, up to 64 KiB. flux stores it and does not look inside. */
	content?: Json;
	/** The root message of the thread to answer in. */
	thread?: string;
	/** The message this one answers. */
	replyTo?: string;
}

/** What may be written with `room.sendEvent`. */
export interface EventDraft extends MessageDraft {
	/** A type of the site's own, with a dot in it. */
	type: string;
	target?: string;
	key?: string;
}

/**
 * The order of a message list. `top` is by score; a message whose score changes
 * while pages are being read may be missed or come twice, and a list drops the
 * second.
 */
export type Order = 'new' | 'old' | 'top';

/** Something that names a message: its id, or the message itself. */
export type Target = string | { readonly id: string; readonly seq?: number | null };

// The wire.

/** @internal What the server says when staff changed a room. */
export interface RoomChange {
	write: Policy;
	react: Policy;
	closed: boolean;
	deleted: boolean;
}

/** @internal */
export interface WireEvent {
	id: string;
	seq: number;
	type: string;
	ts: string;
	sender?: Participant | null;
	body?: string | null;
	content?: Json;
	target?: string | null;
	thread?: string | null;
	reply_to?: string | null;
	key?: string | null;
	relates_to?: string | null;
	edited_seq?: number | null;
	redacted?: boolean;
	reactions?: Record<string, number> | null;
	reply_count?: number;
	score?: number;
	/** key -> id of the caller's reaction */
	my_reactions?: Record<string, string> | null;
}

/** @internal */
export interface WireDraft {
	id: string;
	type: string;
	body?: string;
	content?: Json;
	target?: string;
	thread?: string;
	reply_to?: string;
	key?: string;
}

/** @internal */
export interface WireSession {
	token: string;
	expires_at: string;
	/** Seconds left. */
	expires_in: number;
	participant: Participant | null;
	can_write: boolean;
	board: Board;
}

/** @internal */
export function decodeEvent(w: WireEvent): FluxEvent {
	return {
		id: w.id,
		seq: w.seq,
		type: w.type,
		ts: w.ts,
		sender: w.sender ?? null,
		body: w.body ?? '',
		content: w.content ?? null,
		target: w.target ?? null,
		thread: w.thread ?? null,
		replyTo: w.reply_to ?? null,
		key: w.key ?? null,
		relatesTo: w.relates_to ?? null,
		editedSeq: w.edited_seq ?? null,
		redacted: w.redacted ?? false,
		reactions: w.reactions ?? {},
		replyCount: w.reply_count ?? 0,
		score: w.score ?? 0,
	};
}

/** @internal */
export function encodeDraft(id: string, d: EventDraft): WireDraft {
	const w: WireDraft = { id, type: d.type };
	if (d.body !== undefined) w.body = d.body;
	if (d.content !== undefined) w.content = d.content;
	if (d.target !== undefined) w.target = d.target;
	if (d.thread !== undefined) w.thread = d.thread;
	if (d.replyTo !== undefined) w.reply_to = d.replyTo;
	if (d.key !== undefined) w.key = d.key;
	return w;
}

/**
 * Whether `participant` may do what `policy` guards. It mirrors the server's
 * rule so a form can be hidden; the server decides.
 */
export function allows(policy: Policy, participant: Participant | null): boolean {
	if (!participant) return false;
	switch (policy) {
		case 'anyone':
			return true;
		case 'users':
			return participant.kind === 'user';
		case 'writers':
			return participant.roles?.some((r) => r === 'writer' || r === 'moderator') ?? false;
		default:
			return false;
	}
}
