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
}

/** A room as staff see it. */
export interface AdminRoom {
	readonly board: string;
	readonly room: string;
	readonly headSeq: number;
	readonly floorSeq: number;
	/** Of every type, reactions and redactions included. */
	readonly events: number;
	readonly bytes: number;
	/** What is set for this room; null when it follows its board. */
	readonly write: Policy | null;
	readonly react: Policy | null;
	readonly closed: boolean;
	/** What comes of the room's policy and the board's. */
	readonly effective: { readonly write: Policy; readonly react: Policy };
	readonly createdAt: string;
	/** Null when nothing was ever written. */
	readonly lastActivity: string | null;
}

/** What to change of a room. What is left out stays, and null goes back to the board's policy. */
export interface RoomPatch {
	write?: Policy | null;
	react?: Policy | null;
	closed?: boolean;
}

/** One entry of a room's log: the same as `FluxEvent` of `@lesomnus/flux`. */
export interface AdminEvent {
	readonly id: string;
	readonly seq: number;
	readonly type: string;
	readonly ts: string;
	/** `staff` is the sender of what staff redact. */
	readonly sender: { readonly id: string; readonly kind: 'anon' | 'user' | 'staff'; readonly name: string };
	/** Empty when redacted. */
	readonly body: string;
	readonly content: Json;
	readonly target: string | null;
	readonly thread: string | null;
	readonly replyTo: string | null;
	readonly key: string | null;
	readonly relatesTo: string | null;
	readonly editedSeq: number | null;
	readonly redacted: boolean;
	readonly reactions: Readonly<Record<string, number>>;
	readonly replyCount: number;
	readonly score: number;
}

/** An event and where it is. */
export interface PlacedEvent {
	readonly board: string;
	readonly room: string;
	readonly event: AdminEvent;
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

/** What is known of a participant. */
export interface ParticipantDetails {
	/** Null for somebody who was banned or granted a role and never wrote. */
	readonly participant: AdminParticipant | null;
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
	readonly kind: 'ban' | 'mute';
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

/** What is stored. */
export interface Totals {
	readonly rooms: number;
	readonly events: number;
	readonly bytes: number;
	readonly lastActivity: string | null;
}

/** What was written on a UTC day, some seconds behind. A day without events is left out of a list. */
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

/** A tenant that has rooms. */
export interface TenantTotals extends Totals {
	readonly tenant: string;
}

interface Logged<Action extends string, Detail> {
	readonly id: number;
	readonly at: string;
	/** `staff/<id>` or `operator/<id>` */
	readonly by: string;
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
	| Logged<'delete_room', { readonly headSeq: number }>
	| Logged<'redact', { readonly reason: string }>
	| Logged<'grant' | 'revoke', { readonly role: ParticipantRole }>
	| Logged<'ban' | 'mute', { readonly reason: string; readonly expiresAt: string | null }>
	| Logged<'unban' | 'unmute', null>;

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

export interface GrantsQuery extends SubjectQuery {
	role?: ParticipantRole;
}

export interface BansQuery extends SubjectQuery {
	kind?: 'ban' | 'mute';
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
