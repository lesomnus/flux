/** Any JSON value. */
export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/** Who may write to a room, or react in it. */
export type Policy = 'anyone' | 'users' | 'writers';

/** What a credential may do. Not to be confused with {@link ParticipantRole}. */
export type StaffRole = 'moderator' | 'admin';

/** What staff can make of a participant on a board or in a room. */
export type ParticipantRole = 'writer' | 'moderator';

/** Whose credential it is. */
export interface Me {
	readonly id: string;
	/** The operator sees every tenant. */
	readonly operator: boolean;
	/** Null for the operator. */
	readonly tenant: string | null;
	readonly role: StaffRole;
	/**
	 * The boards it is for, as they were set: ids, or how they begin and a `*`. Then
	 * `admin.tenant()` is `forbidden` and another board `not_found`. Null when it is for the whole tenant.
	 */
	readonly boards: readonly string[] | null;
}

/** Which messages of a room wait for staff, beside those with words that a filter holds. */
export type Moderation = 'none' | 'hold_anonymous' | 'hold_all' | 'hold_links';

/** A room as staff see it. */
export interface AdminRoom {
	readonly board: string;
	readonly room: string;
	readonly headSeq: number;
	readonly floorSeq: number;
	/** Of every type, reactions and redactions included. */
	readonly events: number;
	/** Kept and not redacted, replies included. */
	readonly messages: number;
	readonly bytes: number;
	/** What is set for this room; null when it follows its board. */
	readonly write: Policy | null;
	readonly react: Policy | null;
	readonly closed: boolean;
	readonly moderation: Moderation | null;
	/** Seconds between two messages of one participant; 0 has none here, null follows the board. */
	readonly slowMode: number | null;
	/** What comes of the room's policy and the board's. */
	readonly effective: { readonly write: Policy; readonly react: Policy; readonly moderation: Moderation; readonly slowMode: number; readonly access: RoomAccess };
	/** Who gets to know anything of the room; null when it follows its board. */
	readonly access: RoomAccess | null;
	/** `since_join` when members read from where they joined. */
	readonly history: History;
	/** A name to show, `''` when it has none. */
	readonly title: string;
	/** For how many people a conversation was opened; null for a room that is none. */
	readonly direct: number | null;
	readonly createdAt: string;
	/** Null when nothing was ever written. */
	readonly lastActivity: string | null;
}

/** `open` for whoever reads the board, `members` for the members of the room and staff. */
export type RoomAccess = 'open' | 'members';

export type History = 'all' | 'since_join';

/** Somebody in a room for members. */
export interface RoomMember {
	readonly id: string;
	/** Null, as `name` is, for who was never here. */
	readonly kind: 'user' | 'anon' | null;
	readonly name: string | null;
	/** The site's own id of a user, on boards with `user_ids`. */
	readonly user?: string;
	readonly role: MemberRole;
	readonly joinedAt: string;
}

/** Somebody who has a room open. */
export interface PresentParticipant {
	readonly id: string;
	readonly kind: 'user' | 'anon' | 'staff';
	readonly name: string;
	/** The site's own id of a user, on boards with `user_ids`. */
	readonly user?: string;
	/** Whether nobody else sees them there, since they asked for it. */
	readonly hidden: boolean;
	/** Whether nobody else does since they are shadow banned. */
	readonly shadowed: boolean;
}

/** Who is in a room now. */
export interface RoomPresence {
	/** How many connections it has. */
	readonly count: number;
	/** Users first, then anonymous ones; 200 of each server at most. */
	readonly participants: readonly PresentParticipant[];
	/** Whether there are more. */
	readonly truncated: boolean;
}

export type MemberRole = 'member' | 'owner';

/** Whom to add and to take out, 1000 at most together: participants by id, or users by the site's own. */
export interface MemberChange {
	add?: readonly (string | { readonly user: string })[];
	remove?: readonly (string | { readonly user: string })[];
	/** Of all in `add`. Without it those new are members, and the others keep theirs. */
	role?: MemberRole;
}

/** The ids of the participants for whom something changed. */
export interface MembersChanged {
	readonly added: readonly string[];
	readonly removed: readonly string[];
}

/** A conversation that was found or begun. */
export interface Conversation {
	readonly room: string;
	readonly created: boolean;
	readonly people: readonly RoomMember[];
}

/** What to change of a room. What is left out stays, and null goes back to the board's policy. */
export interface RoomPatch {
	write?: Policy | null;
	react?: Policy | null;
	/** Which messages wait for staff. */
	moderation?: Moderation | null;
	/** Seconds between two messages of one participant, up to 21600; 0 for none. Moderators may set it. */
	slowMode?: number | null;
	/** Not of a conversation, as `history`. */
	access?: RoomAccess | null;
	history?: History;
	title?: string;
	closed?: boolean;
}

/** A room and what is pinned in it. */
export interface AdminRoomDetails extends AdminRoom {
	/** The last pinned first. */
	readonly pins: readonly AdminEvent[];
}

/** A file of a message. */
export interface AdminFile {
	readonly id: string;
	readonly name: string;
	readonly size: number;
	readonly type: string;
	readonly width?: number;
	readonly height?: number;
	/** It expires within the hour on a board without public reads. */
	readonly url?: string;
}

/**
 * One line of an export. A later server may have more kinds. Bans and mutes have
 * the reasons that staff gave: read it before you hand it on.
 */
export type ExportLine =
	| { readonly kind: 'export'; readonly tenant: string; readonly participantId?: string; readonly at: string }
	| { readonly kind: 'participant'; readonly participant: AdminParticipant }
	| { readonly kind: 'ban'; readonly ban: Ban }
	| { readonly kind: 'grant'; readonly grant: Grant }
	| (Omit<AdminRoom, 'effective'> & { readonly kind: 'room' })
	| (PlacedEvent & {
			readonly kind: 'event';
			/** Of a message that was edited, what it said before. */
			readonly original?: { readonly body: string | null; readonly content: Json };
	  })
	| (PlacedEvent & { readonly kind: 'held'; readonly cause: HeldItem['cause'] })
	| { readonly kind: 'file'; readonly board: string; readonly room: string; readonly file: AdminFile; readonly at: string }
	| { readonly kind: 'read'; readonly board: string; readonly room: string; readonly readSeq: number; readonly at: string }
	| {
			readonly kind: 'mention';
			readonly board: string;
			readonly room: string;
			readonly eventId: string;
			readonly seq: number;
			readonly at: string;
	  }
	| {
			readonly kind: 'report';
			readonly board: string;
			readonly room: string;
			readonly eventId: string;
			readonly reason: string;
			readonly at: string;
			readonly resolvedAt: string | null;
	  }
	| { readonly kind: 'notifications'; readonly board: string; readonly level: 'off' | 'mentions' | 'all'; readonly at: string }
	| { readonly kind: 'follow'; readonly board: string; readonly room: string; readonly following: boolean; readonly at: string }
	/** A browser that push messages go to: only at whose service, since the address is a secret. */
	| { readonly kind: 'push'; readonly board: string; readonly service: string; readonly at: string }
	| {
			readonly kind: 'member';
			readonly board: string;
			readonly room: string;
			readonly participantId: string;
			readonly role: MemberRole;
			readonly joinedAt: string;
	  }
	/** Whom a participant blocks. */
	| { readonly kind: 'block'; readonly participantId: string; readonly blockedId: string; readonly at: string }
	| { readonly kind: 'end'; readonly lines: number };

/** What a purge removed. */
export interface Purged {
	readonly rooms: number;
	readonly events: number;
	/** How many files are yet to be removed from their store, which the servers do on their own. */
	readonly files: number;
}

/** One entry of a room's log: the same as `FluxEvent` of `@lesomnus/flux`. */
export interface AdminEvent {
	readonly id: string;
	readonly seq: number;
	readonly type: string;
	readonly ts: string;
	/** `staff` is the sender of what staff redact. */
	readonly sender: {
		/** `voter` is anybody who votes in a poll that is not named. */
		readonly id: string;
		/** `system` is the site itself, under a name that it chose. */
		readonly kind: 'anon' | 'user' | 'staff' | 'system';
		readonly name: string;
		/** The site's own id of a user, on boards with `user_ids`. */
		readonly user?: string;
		/** Of the site's own alone. */
		readonly avatar?: string;
	};
	/** Null when redacted. */
	readonly body: string | null;
	readonly content: Json;
	readonly target: string | null;
	readonly thread: string | null;
	readonly replyTo: string | null;
	readonly key: string | null;
	readonly relatesTo: string | null;
	/** It waits for staff, or reports hid it. Staff get the text all the same. */
	readonly held: boolean;
	/** What a message carries. */
	readonly files: readonly AdminFile[];
	/** The participants that a message mentions. */
	readonly mentions: readonly string[];
	readonly editedSeq: number | null;
	readonly redacted: boolean;
	readonly reactions: Readonly<Record<string, number>>;
	readonly replyCount: number;
	readonly score: number;
	/** The poll that a message is the question of. */
	readonly poll?: AdminPoll;
	/** What a vote is for, from 0. Absent where not everybody may see the results yet. */
	readonly options?: readonly number[];
	/** What is behind the links of a message. All of it is text by strangers. */
	readonly previews?: readonly LinkPreview[];
	/** The mentioned were not told. */
	readonly silent?: boolean;
	/** When the server redacts it. */
	readonly expiresAt?: string;
}

/** A poll; staff see its votes whoever else may. */
export interface AdminPoll {
	readonly options: readonly string[];
	readonly multiple: boolean;
	readonly named: boolean;
	readonly results: 'always' | 'voted' | 'closed';
	readonly closesAt: string | null;
	readonly closed: boolean;
	/** By option. */
	readonly votes: readonly number[] | null;
	readonly voters: number;
}

export interface LinkPreview {
	readonly url: string;
	readonly title: string;
	readonly description?: string;
	readonly siteName?: string;
	readonly image?: { readonly url: string; readonly width?: number; readonly height?: number };
}

/** An image with a name, for reactions and texts: `:name:`. */
export interface Emoji {
	readonly name: string;
	/** Absent from the list of a tenant. */
	readonly url?: string;
	readonly type: string;
	readonly size: number;
	readonly width: number;
	readonly height: number;
	/** Whether all boards of the tenant have it. */
	readonly shared: boolean;
	readonly createdBy?: string;
	readonly createdAt: string;
}

/** A message in the name of the site. */
export interface PostInput {
	/** A UUID. The same is written once. */
	id?: string;
	body?: string;
	content?: Json;
	thread?: string;
	replyTo?: string;
	/** Tells nobody who is mentioned. */
	silent?: boolean;
	/** Seconds until the server redacts it, 10 to 366 days' worth. */
	expiresIn?: number;
	/** `false` keeps its links from being looked at. */
	previews?: false;
	poll?: { options: readonly string[]; multiple?: boolean; named?: boolean; results?: 'always' | 'voted' | 'closed'; closesIn?: number };
	/** Who it is from: `system` when left out. `id` is 1 to 32 of `a-z`, `0-9`, `_` and `-`. */
	as?: { id?: string; name?: string; avatar?: string };
}

/** An event and where it is. */
export interface PlacedEvent {
	readonly board: string;
	readonly room: string;
	readonly event: AdminEvent;
}

/** A message that a search found. */
export interface FoundEvent extends PlacedEvent {
	/** Where in the body the words are, for `body.slice(from, to)`; none when only the name of a file has them. */
	readonly matches: readonly (readonly [from: number, to: number])[];
}

/** Somebody who wrote. */
export interface AdminParticipant {
	readonly id: string;
	readonly kind: 'anon' | 'user';
	readonly name: string;
	/** The site's own id of a user it vouched for. */
	readonly user: string | null;
	readonly firstSeen: string;
	readonly lastSeen: string;
}

/** Somebody as one board has them. */
export interface BoardParticipant extends Omit<AdminParticipant, 'firstSeen' | 'lastSeen'> {
	/** Null, as it is kept for the tenant as a whole. So is `lastSeen`. */
	readonly firstSeen: string | null;
	readonly lastSeen: string | null;
}

/** What is known of a participant: of a tenant, or with a {@link BoardParticipant} on one board. */
export interface ParticipantDetails<P extends BoardParticipant = AdminParticipant> {
	/** Null for somebody who was banned or granted a role and never wrote; of a board, for who did nothing there. */
	readonly participant: P | null;
	readonly bans: readonly Ban[];
	readonly grants: readonly Grant[];
	/** The latest 20. */
	readonly events: readonly PlacedEvent[];
}

/** A role that staff gave to a participant. */
export interface Grant {
	readonly id: number;
	readonly participant: string;
	/** Null for somebody who never wrote. */
	readonly name: string | null;
	readonly role: ParticipantRole;
	readonly board: string;
	/** Null for the whole board. */
	readonly room: string | null;
	readonly createdBy: string;
	readonly createdAt: string;
}

/** A ban or a mute. */
export interface Ban {
	readonly id: number;
	readonly participant: string;
	/** Null for somebody who never wrote. */
	readonly name: string | null;
	readonly kind: 'ban' | 'mute' | 'shadow';
	/** Null for every board of the tenant. */
	readonly board: string | null;
	/** Null for the whole board. */
	readonly room: string | null;
	readonly reason: string;
	readonly createdBy: string;
	readonly createdAt: string;
	/** Null when it lasts until it is lifted. */
	readonly expiresAt: string | null;
}

/** Names somebody: by participant id, or by the `sub` that the site signs into their user tokens. */
export type Subject = { participant: string; user?: undefined } | { user: string; participant?: undefined };

/** What a call about one board takes: the same without the `board`, which it has already. */
export type OfBoard<T> = T extends unknown ? Omit<T, 'board'> : never;

export type GrantInput = Subject & {
	role: ParticipantRole;
	board: string;
	/** Without it, the whole board. */
	room?: string;
};

export type BanInput = Subject & {
	/** Without it, every board of the tenant. */
	board?: string;
	/** Without it, the whole board. */
	room?: string;
	/** For staff: the participant is not told. 1000 bytes at most. */
	reason?: string;
	/** Without it, until it is lifted. */
	expiresAt?: Date | string;
};

/** What a purge does at once with whom it is about. */
export interface PurgeOptions extends ProgressOptions<{ events: number }> {
	/** Without it, every board of the tenant. */
	board?: string;
	/** Without it, all that they ever sent. */
	since?: Date | string;
	/** For the staff log. */
	reason?: string;
	/** Bans them first, so that no more comes meanwhile. */
	ban?: { kind?: Ban['kind']; board?: string; room?: string; reason?: string; expiresAt?: Date | string };
}

/** Who is new to a board, and what becomes of what they write. */
export interface Newcomers {
	/** Who wrote for the first time less than so long ago is new; 0 has nobody be. */
	readonly minutes: number;
	/** Everybody who did not sign in is, too. */
	readonly anonymous: boolean;
	/** A text with a link. */
	readonly links: 'reject' | 'hold' | 'allow';
	/** The rest. */
	readonly messages: 'hold' | 'allow';
}

/** What a board does against abuse. `docs/moderation.md` of flux says what comes of each. */
export interface Guard {
	/** Seconds between two messages of a participant in a room; 0 for none. */
	readonly slowMode: number;
	/** Messages of a participant in a UTC day; 0 is any number. */
	readonly dailyMessages: number;
	readonly newcomers: Newcomers;
	/** A text is held once so many `writers` sent it to a room within `seconds`; 0 writers look at nothing. */
	readonly flood: { readonly writers: number; readonly seconds: number };
	/** What anonymous participants prove once a session before they write. */
	readonly challenge: {
		readonly kind: 'none' | 'pow' | 'captcha';
		readonly difficulty: number;
		/** `turnstile`, `hcaptcha`, or any other with a `verifyUrl`. */
		readonly provider: string;
		readonly verifyUrl: string;
		readonly siteKey: string;
		readonly hasSecret: boolean;
	};
	/** The site's own check of each message; an empty `url` is none. */
	readonly hook: {
		readonly url: string;
		readonly timeoutMs: number;
		readonly onFailure: 'allow' | 'hold';
		readonly hasSecret: boolean;
		/** Of the server that answers: it does not ask the hook for now, since it failed. */
		readonly down: boolean;
		/** Only in the answer to the change that made it: it is never told again. */
		readonly secret?: string;
	};
}

export interface BoardGuard {
	/** What is from here rather than from the directory. */
	readonly set: readonly (keyof Guard)[];
	/** What is in effect. */
	readonly guard: Guard;
}

/** What to change. Each is replaced as a whole, with the default for what is left out, and null goes back to the directory's. */
export interface GuardPatch {
	slowMode?: number | null;
	dailyMessages?: number | null;
	newcomers?: Partial<Newcomers> | null;
	flood?: { writers?: number; seconds?: number } | null;
	/** Without a `secret` the one there is stays, as long as `verifyUrl` does. */
	challenge?: { kind?: Guard['challenge']['kind']; difficulty?: number; provider?: string; verifyUrl?: string; siteKey?: string; secret?: string } | null;
	/** Without a `secret` the one there is stays, or one is made. */
	hook?: { url?: string; timeoutMs?: number; onFailure?: 'allow' | 'hold'; secret?: string } | null;
}

/** What is stored. */
export interface Totals {
	readonly rooms: number;
	readonly events: number;
	readonly bytes: number;
	/** Those that messages carry. */
	readonly files: number;
	readonly fileBytes: number;
	readonly lastActivity: string | null;
}

/** What was written on a UTC day, up to 10 seconds behind. A day without events is left out of a list. */
export interface UsageDay {
	/** `YYYY-MM-DD` */
	readonly day: string;
	readonly events: number;
	readonly bytes: number;
	/** How many different participants wrote. */
	readonly active: number;
}

export interface Usage {
	readonly from: string;
	readonly to: string;
	readonly days: readonly UsageDay[];
}

export interface BoardUsage extends Usage {
	readonly tenant: string;
	readonly board: string;
	/** What is stored now. */
	readonly totals: Totals;
}

export interface TenantUsage extends Usage {
	readonly tenant: string;
	/** What is stored now. */
	readonly totals: Totals;
	/** The boards that have rooms. */
	readonly boards: readonly (Totals & { readonly board: string })[];
}

/** What is counted for the analytics, of a UTC day or summed over some. */
export interface Counts {
	/** Replies among them, and those removed since. */
	readonly messages: number;
	readonly anonymousMessages: number;
	readonly replies: number;
	readonly reactions: number;
	/** Among the messages. */
	readonly polls: number;
	/** As cast: one that is changed is two. */
	readonly votes: number;
	readonly files: number;
	readonly fileBytes: number;
	/** How many different users of the site wrote a message. */
	readonly users: number;
	/** How many different anonymous participants did. */
	readonly anonymous: number;
	/** Of `users`, those never seen before. */
	readonly newUsers: number;
	readonly newAnonymous: number;
	/** Messages that began to wait for staff. */
	readonly held: number;
	readonly approved: number;
	readonly rejected: number;
	/** Reports that were made. */
	readonly reported: number;
	/** Messages whose reports staff set aside. */
	readonly dismissed: number;
	/** Messages removed by somebody else than who wrote them. */
	readonly removed: number;
	/** Messages removed by who wrote them, or at their request. */
	readonly withdrawn: number;
	/** The most sockets there were at the beginning of a minute. */
	readonly peakSockets: number;
}

export interface AnalyticsDay extends Counts {
	/** `YYYY-MM-DD` */
	readonly day: string;
}

interface Counted {
	readonly tenant?: string;
	readonly board?: string;
	readonly from: string;
	readonly to: string;
	/** Everything written before then is counted; null when nothing ever was. */
	readonly asOf: string | null;
}

export interface Analytics extends Counted {
	/** Days on which nothing was counted are left out. */
	readonly days: readonly AnalyticsDay[];
	/** The messages of all days: 7 days, Monday first, of 24 hours of UTC. */
	readonly hours: readonly (readonly number[])[];
}

export interface BusyRoom {
	readonly board: string;
	readonly room: string;
	readonly messages: number;
	readonly reactions: number;
}

/** The rooms with the most messages, the first 50 of each day and board taken together. */
export interface BusyRooms extends Counted {
	readonly rooms: readonly BusyRoom[];
}

/** A user of the site. Anonymous participants are never listed. */
export interface BusyWriter {
	readonly participant: string;
	/** The site's own id. */
	readonly user: string;
	readonly name: string;
	readonly messages: number;
}

export interface BusyWriters extends Counted {
	readonly writers: readonly BusyWriter[];
}

/** Tenants by how many messages they had. People are summed over the days. */
export interface BusyTenants extends Counted {
	readonly tenants: readonly (Counts & { readonly tenant: string })[];
}

/** A tenant that has rooms. */
export interface TenantTotals extends Totals {
	readonly tenant: string;
}

interface Logged<Action extends string, Detail> {
	readonly id: number;
	readonly at: string;
	/** `staff/<id>` or `operator/<id>` */
	readonly by: string;
	/** What they were called then; null when nobody said. */
	readonly byName: string | null;
	readonly action: Action;
	readonly board: string | null;
	readonly room: string | null;
	readonly participant: string | null;
	/** The id of an event. */
	readonly event: string | null;
	readonly detail: Detail;
}

/** A change that staff made. */
export type LogEntry =
	| Logged<'set_room', RoomPatch>
	| Logged<'import', { readonly events: number }>
	| Logged<'delete_room', { readonly headSeq: number }>
	| Logged<'redact' | 'reject' | 'dismiss', { readonly reason: string }>
	| Logged<'set_members', { readonly add?: readonly string[]; readonly remove?: readonly string[]; readonly role?: MemberRole }>
	| Logged<'open_direct', { readonly people: readonly string[] }>
	| Logged<'read_direct' | 'pin' | 'unpin' | 'approve' | 'export' | 'erase' | 'post' | 'remove_previews' | 'close_poll', null>
	| Logged<'set_emoji' | 'delete_emoji', { readonly name: string }>
	| Logged<'add_filter', { readonly patterns: readonly string[]; readonly action: FilterAction }>
	| Logged<'delete_filter', { readonly pattern: string }>
	| Logged<'add_webhook', { readonly id: number; readonly url: string; readonly kinds: readonly WebhookKind[] }>
	| Logged<'set_webhook', { readonly id: number; readonly secret?: 'changed' } & Omit<WebhookPatch, 'secret'>>
	| Logged<'delete_webhook', { readonly id: number; readonly url: string }>
	| Logged<'grant' | 'revoke', { readonly role: ParticipantRole }>
	| Logged<'set_guard', GuardPatch>
	/** One for each call; `since` is there when it was given. */
	| Logged<'purge', { readonly reason: string; readonly since?: string }>
	/** By `flux` itself: a server stopped asking the hook of a board, or asks it again. */
	| Logged<'hook_down', { readonly node: string; readonly error: string; readonly onFailure: 'allow' | 'hold' }>
	| Logged<'hook_up', { readonly node: string }>
	| Logged<'ban' | 'mute' | 'shadow', { readonly reason: string; readonly expiresAt: string | null }>
	| Logged<'unban' | 'unmute' | 'unshadow', null>;

/** The one process that answered. */
export interface Stats {
	/** Tells processes apart. */
	readonly node: string;
	readonly version: string;
	readonly go: string;
	readonly bus: string;
	readonly startedAt: string;
	readonly uptimeSeconds: number;
	readonly goroutines: number;
	readonly connections: number;
	readonly subscriptions: number;
	/** Those it has sockets for. */
	readonly rooms: number;
	readonly database: {
		readonly max: number;
		readonly total: number;
		readonly inUse: number;
		readonly idle: number;
		readonly acquires: number;
		/** Acquires that found no idle connection. */
		readonly waited: number;
		readonly acquireMs: number;
	};
}

export interface CallOptions {
	signal?: AbortSignal;
}

/** A message, an edit or an event of the site's own that waits for staff. */
export type HeldCause = 'policy' | 'links' | 'filter' | 'newcomer' | 'flood' | 'hook' | 'shadow';

export interface HeldItem {
	/** What `approve` and `reject` take. */
	readonly id: number;
	readonly board: string;
	readonly room: string;
	/** The room's `moderation`, a word of a filter, or the board's `guard`. `shadow` does not wait: only its sender sees it. */
	readonly cause: HeldCause;
	/** Its `seq` is 0, and `ts` is when it was sent. */
	readonly event: AdminEvent;
}

/** What became of one item. */
export interface HeldResult {
	readonly id: number;
	/** What was written, on approval. */
	readonly event?: AdminEvent;
	/** `not_found` when it does not wait any more, `already` when a colleague was faster. */
	readonly error?: { readonly code: string; readonly message: string };
}

/** An event with open reports. */
export interface ReportedEvent {
	readonly board: string;
	readonly room: string;
	readonly count: number;
	readonly firstAt: string;
	readonly lastAt: string;
	/** The latest 20. */
	readonly reports: readonly {
		readonly participant: string;
		readonly name: string | null;
		readonly reason: string;
		readonly at: string;
	}[];
	/** As it is now; `held` when the reports hid it. */
	readonly event: AdminEvent;
}

/** One entry of a board's blocklist. */
export interface Filter {
	readonly id: number;
	/** Found anywhere in a text; `*` stands for anything on one line. */
	readonly pattern: string;
	readonly action: FilterAction;
	readonly createdBy: string;
	readonly createdAt: string;
}

export type FilterAction = 'reject' | 'hold' | 'mask';

export type WebhookKind =
	| 'message.created'
	| 'message.held'
	| 'report.opened'
	| 'mention.created'
	| 'ban.created'
	| 'room.closed'
	| 'room.deleted'
	| 'notify'
	| 'notify.digest';

export interface Webhook {
	readonly id: number;
	readonly url: string;
	/** Null for every board of the tenant. */
	readonly board: string | null;
	readonly kinds: readonly WebhookKind[];
	readonly createdBy: string;
	readonly createdAt: string;
	/** Since when every delivery failed; null when the last one did not. */
	readonly failingSince: string | null;
	readonly disabled: boolean;
	/** `failing` when flux turned it off after 6 hours of failures. */
	readonly disabledBy: string | null;
	/** Deliveries dropped since too many waited. */
	readonly dropped: number;
}

export interface WebhookInput {
	/** `https`. */
	url: string;
	/** Without it, every board of the tenant. */
	board?: string;
	kinds: readonly WebhookKind[];
	/** 16 to 200 bytes; without it one is made. */
	secret?: string;
}

/** What to change of a webhook. What is left out stays. */
export interface WebhookPatch {
	url?: string;
	kinds?: readonly WebhookKind[];
	secret?: string;
	disabled?: boolean;
}

/** One message to a webhook. */
export interface Delivery {
	readonly id: string;
	readonly kind: WebhookKind | 'webhook.test';
	readonly board: string | null;
	readonly room: string | null;
	readonly createdAt: string;
	readonly state: 'pending' | 'delivered' | 'failed' | 'dropped';
	readonly attempts: number;
	/** When it is tried next. */
	readonly nextAt: string | null;
	readonly finishedAt: string | null;
	/** The HTTP status of the last attempt; null when there was no answer. */
	readonly status: number | null;
	readonly error: string | null;
}

export interface ReportsQuery extends ListQuery {
	board?: string;
	room?: string;
}

/** What every list takes. */
export interface ListQuery extends CallOptions {
	/** Items per page, 50 by default and 200 at most. */
	limit?: number;
	/** `next` of the page before. */
	cursor?: string;
}

export interface RoomsQuery extends ListQuery {
	/** `name` by default; `recent` has the last active first. */
	order?: 'name' | 'recent';
	/** How the name begins, in its case. */
	prefix?: string;
}

export interface MessagesQuery extends ListQuery {
	/** `new` by default. */
	order?: 'new' | 'old' | 'top';
	/** The root whose replies to list; without it, top-level messages. */
	thread?: string;
}

/** From the oldest event up after `after`, or down before `before`; not both. */
export interface EventsQuery extends ListQuery {
	after?: number;
	before?: number;
}

/** What a call that goes on for long takes. */
export interface ProgressOptions<T> extends CallOptions {
	/** Hears what is done so far, each time the server answers. */
	onProgress?: (sofar: T) => void;
}

/** What to search the messages of a tenant for, on every board that has search, or on one. */
export interface SearchQuery extends SubjectQuery {
	/** Words or parts of them, all of which have to be there; those in double quotes follow each other. */
	q: string;
}

/** Whom a list is about, when it is about one. */
export interface SubjectQuery extends ListQuery {
	/** A participant id. */
	participant?: string;
	/** Or the site's own id of a user. */
	user?: string;
	/** Matches what names exactly this board; what is for the whole tenant is left out. */
	board?: string;
	room?: string;
}

export interface HeldQuery extends SubjectQuery {
	/** One cause alone. `shadow` lists what shadow banned participants sent, which is left out otherwise. */
	cause?: HeldCause;
}

export interface GrantsQuery extends SubjectQuery {
	role?: ParticipantRole;
}

export interface BansQuery extends SubjectQuery {
	kind?: 'ban' | 'mute' | 'shadow';
}

export interface ParticipantsQuery extends ListQuery {
	id?: string;
	user?: string;
	/** How the name begins, in any case. The list is in the order of names then; otherwise the last seen come first. */
	name?: string;
	kind?: 'anon' | 'user';
}

/** UTC days, `YYYY-MM-DD` or the day of a `Date`, both included. The last 30 days by default, 366 at most. */
export interface UsageQuery extends CallOptions {
	from?: string | Date;
	to?: string | Date;
}

/** Days as of usage. */
export interface TopQuery extends UsageQuery {
	/** How many: 50 by default, 200 at most. */
	limit?: number;
}

/** Who wrote something that is imported: a user by the site's own id, or somebody by any text that tells them apart. */
export type ImportSender =
	| { readonly kind: 'user'; readonly user: string; readonly name?: string }
	| { readonly kind: 'user' | 'anon'; readonly id: string; readonly name?: string }
	| { readonly kind: 'staff' };

/**
 * A line of an import, as the protocol names its fields. The lines of `flux export` are
 * some, and are best passed on as the text they are.
 */
export type ImportLine =
	| { readonly kind: 'participant'; readonly participant: { readonly id: string; readonly kind: 'user' | 'anon'; readonly user?: string } }
	| {
			readonly kind: 'event';
			readonly event: {
				/** A UUID. The same is written once. */
				readonly id: string;
				readonly type: string;
				/** Not before that of the line above. */
				readonly ts: string;
				readonly sender: ImportSender;
				readonly body?: string | null;
				readonly content?: unknown;
				readonly target?: string;
				readonly thread?: string;
				readonly reply_to?: string;
				readonly key?: string;
				readonly mentions?: readonly string[];
				readonly redacted?: boolean;
			};
	  };

export interface Imported {
	readonly imported: number;
	/** Those that were there already. */
	readonly duplicates: number;
	/** Those about something that is not in the room. */
	readonly dangling: number;
	/** Those that are older than the board keeps, which the next sweep removes. */
	readonly expiring: number;
	readonly headSeq: number;
}
