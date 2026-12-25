// What the fake message server keeps and answers: the wire of section 9 of
// docs/protocol.md, as far as these tests go. What the pages get is
// `@lesomnus/flux-admin`'s, which names the fields its own way.

type Who = 'anyone' | 'users' | 'writers';
type Mode = 'none' | 'hold_anonymous' | 'hold_all' | 'hold_links';
type Kind = 'anon' | 'user' | 'staff' | 'system';

interface Attachment {
	id: string;
	name: string;
	size: number;
	/** What the sender said. */
	type: string;
	width?: number;
	height?: number;
	/** Good for half an hour or more. Absent when the server has no place for files any more. */
	url?: string;
}

export interface Room {
	board: string;
	room: string;
	head_seq: number;
	floor_seq: number;
	events: number;
	messages: number;
	bytes: number;
	write: Who | null;
	react: Who | null;
	moderation: Mode | null;
	closed: boolean;
	slow_mode: number | null;
	effective: { write: Who; react: Who; moderation: Mode; slow_mode: number; access: 'open' | 'members' };
	access: 'open' | 'members' | null;
	history: 'all' | 'since_join';
	title: string;
	direct: number | null;
	created_at: string;
	last_activity: string | null;
	pins?: Event[];
}

export interface Event {
	id: string;
	seq: number;
	type: string;
	ts: string;
	sender: { id: string; kind: Kind; name: string };
	body?: string | null;
	content?: unknown;
	target?: string | null;
	thread?: string | null;
	reply_to?: string | null;
	key?: string | null;
	edited_seq?: number | null;
	redacted?: boolean;
	/** Waits for staff, or was hidden by reports. */
	held?: boolean;
	reactions?: Record<string, number> | null;
	reply_count?: number;
	files?: Attachment[];
	poll?: unknown;
	options?: number[];
	previews?: unknown[];
	silent?: boolean;
}

export interface Grant {
	id: number;
	participant: string;
	name: string | null;
	role: 'writer' | 'moderator';
	board: string;
	room: string | null;
	created_by: string;
	created_at: string;
}

export interface Ban {
	id: number;
	participant: string;
	name: string | null;
	kind: 'ban' | 'mute' | 'shadow';
	board: string | null;
	room: string | null;
	reason: string | null;
	created_by: string;
	created_at: string;
	expires_at: string | null;
}

export interface Found {
	board: string;
	room: string;
	event: Event;
	matches: [number, number][];
}

export interface LogEntry {
	id: number;
	at: string;
	by: string;
	/** What they were called when they did it, if anybody said. */
	by_name: string | null;
	action: string;
	board: string | null;
	room: string | null;
	participant: string | null;
	event: string | null;
	detail: Record<string, unknown> | null;
}

export const guard = {
	slow_mode: 0,
	daily_messages: 0,
	newcomers: { minutes: 0, anonymous: false, links: 'reject', messages: 'allow' },
	flood: { writers: 0, seconds: 60 },
	challenge: { kind: 'none', difficulty: 18, provider: '', verify_url: '', site_key: '', has_secret: false },
	hook: { url: '', timeout_ms: 800, on_failure: 'allow', has_secret: false, down: false } as Record<string, unknown>,
};

export interface Held {
	id: number;
	board: string;
	room: string;
	cause: 'policy' | 'links' | 'filter' | 'newcomer' | 'flood' | 'hook' | 'shadow';
	event: Event;
}

export interface Reported {
	board: string;
	room: string;
	count: number;
	first_at: string;
	last_at: string;
	/** The latest 20. */
	reports: { participant: string; name: string | null; reason: string; at: string }[];
	event: Event;
}

type FilterAction = 'reject' | 'hold' | 'mask';

export interface Filter {
	id: number;
	pattern: string;
	action: FilterAction;
	created_by: string;
	created_at: string;
}

export interface Webhook {
	id: number;
	board: string | null;
	url: string;
	kinds: string[];
	created_by: string;
	created_at: string;
	failing_since: string | null;
	disabled: boolean;
	disabled_by: string | null;
	dropped: number;
}

export interface Delivery {
	id: string;
	kind: string;
	board: string | null;
	room: string | null;
	created_at: string;
	state: 'pending' | 'delivered' | 'failed' | 'dropped';
	attempts: number;
	next_at: string | null;
	finished_at: string | null;
	status: number | null;
	error: string | null;
}

/** The analytics of a day, as counted from what the tests need. */
export const counts = (v: Record<string, number> = {}) => ({ messages: 0, anonymous_messages: 0, replies: 0, reactions: 0, polls: 0, votes: 0, files: 0, file_bytes: 0, users: 0, anonymous: 0, new_users: 0, new_anonymous: 0, held: 0, approved: 0, rejected: 0, reported: 0, dismissed: 0, removed: 0, withdrawn: 0, peak_sockets: 0, ...v });
