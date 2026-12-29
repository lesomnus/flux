import type { WireChallenge } from './proof.ts';
import { memberOf } from './people.ts';

/** Any JSON value. */
export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/** Who may write to a room, or react in it. */
export type Policy = 'anyone' | 'users' | 'writers';

/** Which messages of a room wait for staff before anybody else sees them, beside those with certain words. */
export type Moderation = 'none' | 'hold_anonymous' | 'hold_all' | 'hold_links';

/** Someone who writes. */
export interface Participant {
	/** `p_` and 26 characters. The same person has the same id wherever the board's anonymity says so. */
	readonly id: string;
	/**
	 * `user` when the site vouched for them, `anon` when they came with a seed.
	 * `staff` is the sender of what staff do, and `system` the site itself or a bot of it: neither
	 * is ever a session's own. The name of a `system` one may be anybody's, so mark it as such.
	 */
	readonly kind: 'anon' | 'user' | 'staff' | 'system';
	/** Display name; empty when they have none. For somebody whose data was erased see {@link isErased}. */
	readonly name: string;
	/**
	 * The site's own id of a `user`, the `sub` of their token, on boards with `user_ids`: it is how a page finds
	 * its own profile of them. Absent on other boards and of everybody else.
	 */
	readonly user?: string;
	/** The picture of a `system` one, an `https:` URL. */
	readonly avatar?: string;
	/** `writer`, `moderator`. Only filled for the session's own participant. */
	readonly roles?: readonly string[];
}

/** A file that a message carries. */
export interface FileInfo {
	readonly id: string;
	readonly name: string;
	/** In bytes. */
	readonly size: number;
	/** A media type, as its sender said. */
	readonly type: string;
	/** In pixels, to reserve the space of a picture; null when nobody knew. */
	readonly width: number | null;
	readonly height: number | null;
	/**
	 * For a `src` or an `href` as it is. On a board without public reads it expires
	 * within the hour: ask `room.fileUrl(id)` for another when it does not load. Do not
	 * keep it, nor compare two. Null when the server has it no more.
	 */
	readonly url: string | null;
	/** On a message that this client is sending: how far the file is. */
	readonly upload?: import('./files.ts').Upload;
}

/** What a visitor may attach to messages of a board. */
export interface FileLimits {
	/** Of one file. */
	readonly maxBytes: number;
	/** Of one message. */
	readonly maxCount: number;
	// Media types, or patterns like `image/*` and `*/*`. Joined with commas they are an `accept`.
	readonly types: readonly string[];
}

/** What the server says about the board when a session opens. */
export interface Board {
	readonly id: string;
	readonly preset: 'comments' | 'chat';
	readonly write: Policy;
	readonly react: Policy;
	/** Who may pin, of those who may write. A server that does not say has `writers`, moderators included. */
	readonly pin?: 'writers' | 'moderators';
	/**
	 * Whether rooms tell who is in them: not at all, `optional` where a participant may stay out of it, and
	 * `required` where nobody can. Tell your visitors that they are seen.
	 */
	readonly presence: { readonly list: 'off' | 'optional' | 'required' };
	readonly features: {
		readonly typing: boolean;
		/** Whether rooms tell how many are in them. */
		readonly presence: boolean;
		/** Whether whoever reads the board may list all of its rooms. */
		readonly roomList: boolean;
		/** Whether messages may carry files. */
		readonly files: boolean;
		/** Whether whoever reads the board may search it. */
		readonly search: boolean;
		/** Whether participants can be told of what they miss. */
		readonly notifications: boolean;
	};
	/** What this visitor may attach; null when that is nothing. */
	readonly files: FileLimits | null;
	readonly render: BoardRender;
	/** Who sees the rooms that do not say it themselves. */
	readonly access: RoomAccess;
	/** Whether this visitor may make rooms for members, and how many of them they own at most; null when not. */
	readonly memberRooms: { readonly max: number } | null;
	/** What conversations this visitor may begin; null when none. */
	readonly direct: DirectRules | null;
}

/** Who sees a room: whoever reads the board, or only its members. */
export type RoomAccess = 'open' | 'members';

export interface DirectRules {
	/** With whom: any user of the site, or those with whom one shares a room for members. */
	readonly from: 'users' | 'shared';
	/** How many are in one, the visitor included. */
	readonly maxPeople: number;
	/** What moderators read: what was `reported` and what is around it, or `all`. Tell the people who write. */
	readonly staff: 'reported' | 'all';
}

/** What a room says about who is in it. */
export interface RoomFacts {
	readonly access: RoomAccess;
	/** With `since_join` members read from where they joined. */
	readonly history: 'all' | 'since_join';
	/** A name to show; empty when it has none. */
	readonly title: string;
	/** What the visitor is in a room for members; null in an open one. */
	readonly role: import('./people.ts').MemberRole | null;
	/** Set when it is a conversation: who is in it, the visitor included. */
	readonly direct: { readonly people: readonly import('./people.ts').Member[] } | null;
}

/** How messages of a board are drawn and what they may have in them. Not the `content` of a message. */
export interface BoardRender {
	/** What bodies are written in: `markdown` unless the board says `plain`. `toHTML` and `parse` of `@lesomnus/flux-content` read both. */
	readonly format: 'plain' | 'markdown';
	/** Whether markdown shows images by their URL. */
	readonly images: boolean;
	/** How many links of a message are looked at for `previews`. */
	readonly previews: number;
	/** Whether this visitor may make polls and vote, if they may write and react; null when the board has none. */
	readonly polls: { readonly create: boolean; readonly vote: boolean } | null;
	/** The only reactions the board takes, `:*:` for all of its own emoji; null for any. */
	readonly reactions: readonly string[] | null;
}

/** @deprecated It is {@link BoardRender}. To be removed in v0.2.0. */
export type BoardContent = BoardRender;

/** A poll. The question is the `body` of its message. */
export interface Poll {
	readonly options: readonly string[];
	/** Whether one may vote for several options. */
	readonly multiple: boolean;
	/** Whether everybody may see who voted for what: `room.votes()`. */
	readonly named: boolean;
	/** When the results show: `always`, to those who `voted`, or once it is `closed`. */
	readonly results: 'always' | 'voted' | 'closed';
	readonly closesAt: string | null;
	readonly closed: boolean;
	/** By option; null while this visitor may not see them. */
	readonly votes: readonly number[] | null;
	readonly voters: number;
}

/** What a new poll is made of. */
export interface PollDraft {
	/** 2 to 20 different ones, of a line and 200 bytes each. */
	options: readonly string[];
	multiple?: boolean;
	named?: boolean;
	/** `always` by default. */
	results?: Poll['results'];
	/** In seconds from when it is sent, 10 at least; without it the poll is open until it is closed. */
	closesIn?: number;
}

/** What this participant voted. */
export interface MyVote {
	readonly id: string;
	/** Numbers of options, the first is 0. */
	readonly options: readonly number[];
}

/** What is behind a link of a message. All of it is text by strangers. */
export interface Preview {
	/** The link as the body has it. */
	readonly url: string;
	readonly title: string;
	readonly description?: string;
	readonly site_name?: string;
	/** Show it with `referrerpolicy="no-referrer"`. The sizes are what the page says. */
	readonly image?: { readonly url: string; readonly width?: number; readonly height?: number };
}

/** One entry of a room's log, as the protocol's section 4 describes it. */
export interface FluxEvent {
	/** The id its sender chose. A UUID. */
	readonly id: string;
	/** Its position in the room. 0 is none: it waits for staff, or took back something that did. */
	readonly seq: number;
	/** `m.message`, `m.reaction`, `m.edit`, `m.redaction`, `m.pin`, `m.unpin`, `m.vote`, `m.poll_close`, `m.preview`, or a type of the site's own. */
	readonly type: string;
	/** When the server stored it, RFC 3339. */
	readonly ts: string;
	readonly sender: Participant | null;
	/** Null when it was redacted, or is hidden from this visitor. */
	readonly body: string | null;
	readonly content: Json;
	/** The event it is about, for a reaction, an edit, a redaction, a pin and an unpin. */
	readonly target: string | null;
	/** The root message of the thread it is in. */
	readonly thread: string | null;
	readonly replyTo: string | null;
	/** What a reaction says, usually an emoji. */
	readonly key: string | null;
	/** On the redaction of a reaction: the event the reaction was on; `key` is the reaction's then. */
	readonly relatesTo: string | null;
	/** It waits for staff, or was hidden by reports; then `body` and `content` are null for all but its sender. */
	readonly held: boolean;
	/** The participants that a message mentions, without its sender. */
	readonly mentions: readonly string[];
	/** What a message carries. */
	readonly files: readonly FileInfo[];
	/** The seq of the latest edit, or null. */
	readonly editedSeq: number | null;
	readonly redacted: boolean;
	/** How many of each reaction it has, as the server counted when it was read. */
	readonly reactions: Readonly<Record<string, number>>;
	/** How many messages name it as their thread. */
	readonly replyCount: number;
	readonly score: number;
	readonly poll: Poll | null;
	/** What the reader voted, on a poll in a page of messages. */
	readonly myVote: MyVote | null;
	/** What an `m.vote` is for, and the redaction of one; null when the poll does not tell. */
	readonly options: readonly number[] | null;
	readonly previews: readonly Preview[];
	/** Nobody was told of it, though it may mention somebody. */
	readonly silent: boolean;
	/** When it is redacted. */
	readonly expiresAt: string | null;
}

/** A message as it should be shown: edits, redactions and reactions already applied. */
export interface Message {
	readonly id: string;
	/** Null until it is in the room's log. */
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
	/** The text to show. Empty when redacted, and when `hidden` unless it is the visitor's own. */
	readonly body: string;
	readonly content: Json;
	readonly thread: string | null;
	readonly replyTo: string | null;
	/** The participants it mentions, by id. While it is being sent, those given as `mentionUsers` are missing. */
	readonly mentions: readonly string[];
	/** What it carries, in the order to show. None once it is redacted, nor while others may not see it. */
	readonly files: readonly FileInfo[];
	readonly edited: boolean;
	readonly redacted: boolean;
	/** Reports had it hidden until staff look at it. */
	readonly hidden: boolean;
	/**
	 * The visitor blocks its sender. The message has nothing to show then, as if it were hidden. It is so in
	 * every room but a conversation of two, once `flux.blocks` were read.
	 */
	readonly blocked: boolean;
	/** How many of each reaction it has. */
	readonly reactions: Readonly<Record<string, number>>;
	/**
	 * The reactions this session's participant has on it. A page read without a
	 * session (`publicRead`) does not know of those made before it loaded.
	 */
	readonly myReactions: readonly string[];
	readonly replyCount: number;
	readonly score: number;
	/** With all the votes that were heard of. */
	readonly poll: Poll | null;
	/** What this session's participant voted. */
	readonly myVote: MyVote | null;
	/** What is behind its links, a moment after it was sent. */
	readonly previews: readonly Preview[];
	readonly silent: boolean;
	/** When it ends. It is `redacted` here from then on, though the server may take a while. */
	readonly expiresAt: string | null;
	/**
	 * `pending` while it is being sent, `failed` when the SDK gave up on it. `held`
	 * while it waits for staff and only the visitor sees it, and `rejected` when they
	 * did not let it through; it has no text then. Everybody else's is `sent`.
	 */
	readonly status: 'sent' | 'pending' | 'failed' | 'held' | 'rejected';
	/** Why it failed. */
	readonly error: import('./errors.ts').FluxError | null;
}

/** What `room.info()` answers. */
export interface RoomInfo extends RoomFacts {
	/** The seq of the newest event, 0 when nobody wrote yet. */
	readonly headSeq: number;
	/** The oldest seq still kept. */
	readonly floorSeq: number;
	readonly write: Policy;
	readonly react: Policy;
	readonly moderation: Moderation;
	/** Staff closed the room: it takes nothing but redactions. */
	readonly closed: boolean;
	/**
	 * Whether this participant may write, with its roles, bans and mutes counted.
	 * False when it was read without a session; `room.state` allows for that.
	 */
	readonly canWrite: boolean;
	readonly canReact: boolean;
	/** Whether it may pin: for writers and moderators who may write here, or moderators alone, as the board has it. */
	readonly canPin: boolean;
	/** How many messages it has, replies included and redacted ones not. */
	readonly messages: number;
	/** When anything was last written; null when nothing ever was. */
	readonly lastActivity: string | null;
	/** The pinned messages, the last pinned first. `room.state` keeps them up to date. */
	readonly pins: readonly Message[];
	/** How far this participant has read; 0 when unknown. */
	readonly readSeq: number;
	/** That it is muted or banned here, and until when. */
	readonly refused: Restriction | null;
	/** Seconds between two messages of one participant; 0 for none. */
	readonly slowMode: number;
	/** How many of them this participant still had to wait when it was read; 0 for who is exempt. */
	readonly slowWait: number;
	/** That of the board; for a reader its `polls` are what an anonymous visitor may do. */
	readonly render: BoardRender;
}

/** How much there is in a room. */
export interface RoomCount {
	readonly room: string;
	/** Messages kept and not redacted, replies included. */
	readonly messages: number;
	readonly headSeq: number;
	/** When anything was last written; null when nothing ever was. */
	readonly lastActivity: string | null;
}

/** A room as a list of rooms has it. */
export interface RoomListing extends RoomCount, RoomFacts {
	readonly write: Policy;
	readonly react: Policy;
	readonly closed: boolean;
	readonly canWrite: boolean;
	readonly canReact: boolean;
	/** How far this participant has read; null when it is not in the room. */
	readonly readSeq: number | null;
	/**
	 * How much came after `readSeq`; null when the participant is not in the room.
	 * It counts reactions, edits, redactions and one's own events too, so there may
	 * be fewer unread messages, and never more. Show a dot, or "9+".
	 */
	readonly unread: number | null;
}

/** A message that mentions this participant. */
export interface Mention {
	readonly room: string;
	/** Whether the participant has read past it. */
	readonly read: boolean;
	readonly event: FluxEvent;
}

/** Why somebody may write nothing though the policies let them. */
export interface Restriction {
	/**
	 * `muted` and `banned` are what staff did to this participant. `restricted` is of everybody:
	 * the site takes nothing for now, and nobody here did anything wrong. `blocked` is of a conversation
	 * of two, where one blocks the other: `flux.blocks` says whether it is the visitor who does.
	 */
	readonly code: 'muted' | 'banned' | 'restricted' | 'blocked';
	/** When it ends, RFC 3339; null when it does not end by itself, or nobody knows. */
	readonly until: string | null;
	/** With `restricted` why, once a write was refused for it; null before. */
	readonly reason?: import('./errors.ts').RestrictedReason | null;
}

/** What a message carries. At least one of `body`, `content` and `files` should be there. */
export interface MessageDraft {
	/** Plain text, up to 16 KiB. */
	body?: string;
	/** Any JSON, up to 64 KiB. flux stores it and does not look inside. */
	content?: Json;
	/** The root message of the thread to answer in. */
	thread?: string;
	/** The message this one answers. */
	replyTo?: string;
	/** The ids of participants to tell of it. With `mentionUsers` 20 at most. */
	mentions?: readonly string[];
	/** The same by the site's own ids of its users, the `sub` of their user tokens. */
	mentionUsers?: readonly string[];
	/**
	 * Files to go with it: what `room.upload()` gave, or a `File` or `Blob` to upload
	 * first. The message shows at once and goes out when all are there.
	 */
	files?: readonly (import('./files.ts').Upload | Blob | import('./files.ts').LocalFile | { readonly id: string })[];
	/** Asks something; `body` is the question. */
	poll?: PollDraft;
	/** Tells nobody of it: no notification, and no `onMention`. */
	silent?: boolean;
	/** Has it redacted after so many seconds, 10 at least. */
	expiresIn?: number;
	/** False keeps its links from being looked at. */
	previews?: boolean;
}

/** What may be written with `room.sendEvent`. */
export interface EventDraft extends MessageDraft {
	/** A type of the site's own, with a dot in it. */
	type: string;
	target?: string;
	key?: string;
	/** Of an `m.vote`. */
	options?: readonly number[];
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
	/** Seconds between two messages of one participant; 0 for none. */
	slowMode: number;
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
	held?: boolean;
	files?: (Omit<FileInfo, 'width' | 'height' | 'url' | 'upload'> & { width?: number; height?: number; url?: string })[] | null;
	mentions?: string[] | null;
	edited_seq?: number | null;
	redacted?: boolean;
	reactions?: Record<string, number> | null;
	reply_count?: number;
	score?: number;
	/** key -> id of the caller's reaction */
	my_reactions?: Record<string, string> | null;
	poll?: WirePoll | null;
	my_vote?: MyVote | null;
	options?: number[] | null;
	previews?: Preview[] | null;
	silent?: boolean;
	expires_at?: string | null;
}

/** @internal */
export type WirePoll = Omit<Poll, 'closesAt'> & { closes_at?: string | null };

/** @internal */
export interface WireRender {
	format?: string;
	images?: boolean;
	previews?: number;
	polls?: { create: boolean; vote: boolean } | null;
	reactions?: string[] | null;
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
	mentions?: readonly string[];
	mention_users?: readonly string[];
	files?: { id: string }[];
	options?: readonly number[];
	poll?: Omit<PollDraft, 'closesIn'> & { closes_in?: number };
	silent?: boolean;
	expires_in?: number;
	previews?: boolean;
}

/** @internal */
export interface WireSession {
	token: string;
	expires_at: string;
	/** Seconds left. */
	expires_in: number;
	participant: Participant | null;
	can_write: boolean;
	challenge?: WireChallenge | null;
	board: Omit<Board, 'presence' | 'features' | 'files' | 'render' | 'access' | 'memberRooms' | 'direct'> & {
		features?: { typing?: boolean; presence?: boolean; room_list?: boolean; files?: boolean; search?: boolean; notifications?: boolean };
		presence?: Board['presence'];
		files?: { max_bytes: number; max_count: number; types: string[] } | null;
		render?: WireRender | null;
		/** What a server from before v0.1.0 calls `render`. */
		content?: WireRender | null;
		access?: RoomAccess;
		member_rooms?: { max: number } | null;
		direct?: { from: 'users' | 'shared'; max_people: number; staff: 'reported' | 'all' } | null;
	};
}

/** @internal */
export interface WireFacts {
	access?: RoomAccess;
	history?: 'all' | 'since_join';
	title?: string;
	role?: import('./people.ts').MemberRole | null;
	direct?: { people: import('./people.ts').WireMember[] } | null;
}

/** @internal A server that does not know of it has open rooms only. */
export function factsOf(w: WireFacts): RoomFacts {
	return {
		access: w.access ?? 'open',
		history: w.history ?? 'all',
		title: w.title ?? '',
		role: w.role ?? null,
		direct: w.direct ? { people: w.direct.people.map(memberOf) } : null,
	};
}

/** @internal A message of somebody whom the visitor blocks. */
export function veiled(m: Message): Message {
	return { ...m, blocked: true, body: '', content: null, mentions: [], files: [], previews: [], poll: null, myVote: null };
}

/** @internal What is not said is markdown, and nothing else. A server from before v0.1.0 says `content` for `render`. */
export function renderOf(of: { render?: WireRender | null; content?: WireRender | null }): BoardRender {
	const w = of.render ?? of.content;
	return {
		format: !w?.format || w.format === 'markdown' ? 'markdown' : 'plain',
		images: w?.images ?? false,
		previews: w?.previews ?? 0,
		polls: w?.polls ?? null,
		reactions: w?.reactions?.length ? w.reactions : null,
	};
}

/** @internal */
export function pollOf(w: WirePoll | null | undefined): Poll | null {
	if (!w) return null;
	const { closes_at, ...poll } = w;
	return { ...poll, closesAt: closes_at ?? null, votes: w.votes ?? null };
}

/** @internal What an `m.preview` says; null for one that a later one replaced. */
export function previewsIn(e: FluxEvent): readonly Preview[] | null {
	const c = e.content as { previews?: unknown } | null;
	return Array.isArray(c?.previews) ? (c.previews as Preview[]) : null;
}

/** @internal */
export function decodeEvent(w: WireEvent): FluxEvent {
	return {
		id: w.id,
		seq: w.seq,
		type: w.type,
		ts: w.ts,
		sender: w.sender ?? null,
		body: w.body ?? null,
		content: w.content ?? null,
		target: w.target ?? null,
		thread: w.thread ?? null,
		replyTo: w.reply_to ?? null,
		key: w.key ?? null,
		relatesTo: w.relates_to ?? null,
		held: w.held ?? false,
		mentions: w.mentions ?? [],
		files: (w.files ?? []).map((f) => ({
			...f,
			width: f.width || null,
			height: f.height || null,
			url: f.url ?? null,
		})),
		editedSeq: w.edited_seq ?? null,
		redacted: w.redacted ?? false,
		reactions: w.reactions ?? {},
		replyCount: w.reply_count ?? 0,
		score: w.score ?? 0,
		poll: pollOf(w.poll),
		myVote: w.my_vote ?? null,
		options: w.options ?? null,
		previews: w.previews ?? [],
		silent: w.silent ?? false,
		expiresAt: w.expires_at ?? null,
	};
}

/**
 * Whether what somebody wrote was erased with their data. Their `name` is `erased`
 * then, so an app has a word of its own to show.
 */
export function isErased(participant: Participant | null): boolean {
	return participant?.id === 'erased';
}

/** @internal What a redaction that erases somebody leaves of the sender. */
export function erased(by: FluxEvent, sender: Participant | null): Participant | null {
	const { content } = by;
	const erases = by.sender?.kind === 'staff' && typeof content === 'object' && content !== null && 'reason' in content;
	if (!erases || content['reason'] !== 'erased') return sender;
	return { id: 'erased', name: 'erased', kind: sender?.kind ?? 'anon' };
}

/**
 * @internal By how much an event changes the number of messages in its room. The
 * redaction of an event of a type of the site's own cannot be told from that of a
 * message, and counts as one until the count is read again.
 */
export function messagesBy(e: FluxEvent): number {
	if (e.type === 'm.message') return e.redacted ? 0 : 1;
	if (e.type === 'm.hold') return -1;
	if (e.type === 'm.release') return 1;
	return e.type === 'm.redaction' && e.relatesTo === null ? -1 : 0;
}

/** @internal */
export function encodeDraft(id: string, d: Omit<EventDraft, 'files'> & { files?: readonly { id: string }[] }): WireDraft {
	const w: WireDraft = { id, type: d.type };
	if (d.body !== undefined) w.body = d.body;
	if (d.content !== undefined) w.content = d.content;
	if (d.target !== undefined) w.target = d.target;
	if (d.thread !== undefined) w.thread = d.thread;
	if (d.replyTo !== undefined) w.reply_to = d.replyTo;
	if (d.key !== undefined) w.key = d.key;
	if (d.mentions?.length) w.mentions = d.mentions;
	if (d.mentionUsers?.length) w.mention_users = d.mentionUsers;
	if (d.files?.length) w.files = d.files.map(({ id }) => ({ id }));
	if (d.options !== undefined) w.options = d.options;
	if (d.poll) {
		const { closesIn, ...poll } = d.poll;
		w.poll = { ...poll, ...(closesIn ? { closes_in: closesIn } : {}) };
	}
	if (d.silent) w.silent = true;
	if (d.expiresIn) w.expires_in = d.expiresIn;
	if (d.previews === false) w.previews = false;
	return w;
}

/**
 * Whether `participant` may do what `policy` guards. It mirrors the server's
 * rule so a form can be hidden; the server decides.
 */
export function allows(policy: Policy | 'moderators', participant: Participant | null): boolean {
	if (!participant) return false;
	switch (policy) {
		case 'anyone':
			return true;
		case 'users':
			return participant.kind === 'user';
		case 'writers':
			return participant.roles?.some((r) => r === 'writer' || r === 'moderator') ?? false;
		case 'moderators':
			return participant.roles?.includes('moderator') ?? false;
		default:
			return false;
	}
}
