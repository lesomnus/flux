// The administration API of the message server, section 9 of docs/protocol.md.
//
// Every call to it is made here and nowhere else, so that `@lesomnus/flux-admin`
// can take this module's place.

import { t as text } from '../i18n/index.ts';
import { Failure } from './failure.ts';
import type { TokenSource } from './pass.ts';

export type Who = 'anyone' | 'users' | 'writers';
export type Mode = 'none' | 'hold_anonymous' | 'hold_all' | 'hold_links';
export type Kind = 'anon' | 'user' | 'staff';

export interface Room {
	board: string;
	room: string;
	head_seq: number;
	floor_seq: number;
	events: number;
	bytes: number;
	write: Who | null;
	react: Who | null;
	moderation: Mode | null;
	closed: boolean;
	effective: { write: Who; react: Who; moderation: Mode };
	created_at: string;
	last_activity: string | null;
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
	kind: 'ban' | 'mute';
	board: string | null;
	room: string | null;
	reason: string | null;
	created_by: string;
	created_at: string;
	expires_at: string | null;
}

export interface Participant {
	id: string;
	kind: Kind;
	name: string;
	user: string | null;
	first_seen: string;
	last_seen: string;
}

export interface PlacedEvent {
	board: string;
	room: string;
	event: Event;
}

export interface Totals {
	rooms: number;
	events: number;
	bytes: number;
	last_activity: string | null;
}

export interface Day {
	day: string;
	events: number;
	bytes: number;
	active: number;
}

export interface Usage {
	from: string;
	to: string;
	totals?: Totals;
	boards?: (Totals & { board: string })[];
	days: Day[];
}

export interface LogEntry {
	id: number;
	at: string;
	by: string;
	action: string;
	board: string | null;
	room: string | null;
	participant: string | null;
	event: string | null;
	detail: Record<string, unknown> | null;
}

export interface Stats {
	node: string;
	version: string;
	go: string;
	bus: string;
	started_at: string;
	uptime_seconds: number;
	goroutines: number;
	connections: number;
	subscriptions: number;
	rooms: number;
	database: { max: number; total: number; in_use: number; idle: number; acquires: number; waited: number; acquire_ms: number };
}

/** A message that waits for staff. */
export interface Held {
	id: number;
	board: string;
	room: string;
	cause: 'policy' | 'links' | 'filter';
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

export type FilterAction = 'reject' | 'hold' | 'mask';

export interface Filter {
	id: number;
	pattern: string;
	action: FilterAction;
	created_by: string;
	created_at: string;
}

export const webhookKinds = ['message.created', 'message.held', 'report.opened', 'mention.created', 'ban.created', 'room.closed', 'room.deleted'] as const;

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

/** What became of one of the messages that were decided on together. */
export interface Decided {
	id: number;
	error?: { code: string; message: string };
}

/** Who a ban or a grant is about: a participant, or the site's own user id. */
export type Subject = { participant: string } | { user: string };

export interface Page<T> {
	items: T[];
	next?: string;
}

type Query = Record<string, string | number | undefined>;

export interface AdminOptions {
	url: string;
	token: TokenSource;
	fetch?: typeof fetch;
}

export type Admin = ReturnType<typeof createAdmin>;

export function createAdmin({ url, token, fetch: send = (...a) => globalThis.fetch(...a) }: AdminOptions) {
	const base = `${url.replace(/\/+$/, '')}/v1/admin`;
	const e = encodeURIComponent;

	async function call<T>(method: string, path: string, query: Query = {}, body?: unknown): Promise<T> {
		const q = new URLSearchParams();
		for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') q.set(k, String(v));
		const target = `${base}${path}${q.size ? `?${q}` : ''}`;

		for (let again = true; ; again = false) {
			const t = await token.get();
			const headers: Record<string, string> = { authorization: `Bearer ${t}` };
			if (body !== undefined) headers['content-type'] = 'application/json';
			let res: Response;
			try {
				res = await send(target, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
			} catch {
				throw new Failure('network', text.errors.message(url));
			}
			// A pass that ended on the way; one more with another.
			if (res.status === 401 && again) {
				token.drop(t);
				continue;
			}
			if (!res.ok) throw await refusal(res);
			return (res.status === 204 ? undefined : await res.json()) as T;
		}
	}

	async function list<T>(name: string, path: string, query: Query): Promise<Page<T>> {
		const v = await call<Record<string, unknown>>('GET', path, query);
		return { items: (v[name] ?? []) as T[], next: v.next as string | undefined };
	}

	const T = (tenant: string) => `/tenants/${e(tenant)}`;
	const B = (board: string) => `/boards/${e(board)}`;
	const R = (board: string, room: string) => `${B(board)}/rooms/${e(room)}`;
	const decide = (tenant: string, how: 'approve' | 'reject', ids: number[], reason?: string) =>
		call<{ results: Decided[] }>('POST', `${T(tenant)}/held/${how}`, {}, { ids, ...(reason ? { reason } : {}) }).then((v) => v.results);

	return {
		rooms: (board: string, q: { order?: 'name' | 'recent'; prefix?: string; cursor?: string; limit?: number } = {}) => list<Room>('rooms', `${B(board)}/rooms`, q),
		room: (board: string, room: string) => call<Room>('GET', R(board, room)),
		setRoom: (board: string, room: string, v: { write?: Who | null; react?: Who | null; moderation?: Mode | null; closed?: boolean }) => call<Room>('PATCH', R(board, room), {}, v),
		deleteRoom: (board: string, room: string) => call<void>('DELETE', R(board, room)),
		messages: (board: string, room: string, q: { cursor?: string; thread?: string; order?: 'new' | 'old' | 'top'; limit?: number } = {}) =>
			list<Event>('events', `${R(board, room)}/events`, { view: 'messages', ...q }),
		log: (board: string, room: string, q: { before?: number; after?: number; limit?: number } = {}) =>
			call<{ events: Event[]; head_seq: number; floor_seq: number }>('GET', `${R(board, room)}/events`, { view: 'log', ...q }),
		redact: (board: string, room: string, event: string, reason?: string) =>
			call<{ event: Event }>('POST', `${R(board, room)}/events/${e(event)}/redact`, {}, reason ? { reason } : {}),
		dismiss: (board: string, room: string, event: string, reason?: string) => call<unknown>('POST', `${R(board, room)}/events/${e(event)}/dismiss`, {}, reason ? { reason } : {}),
		/** The room's pinned messages, as any visitor reads them: a board without public reading, or one that does not allow this page's address, refuses. */
		async pins(board: string, room: string): Promise<Event[]> {
			let res: Response;
			try {
				res = await send(`${url.replace(/\/+$/, '')}/v1${R(board, room)}`, { credentials: 'omit' });
			} catch {
				throw new Failure('network', text.errors.message(url));
			}
			if (!res.ok) throw await refusal(res);
			return ((await res.json()) as { pins?: Event[] }).pins ?? [];
		},
		filters: (board: string) => list<Filter>('filters', `${B(board)}/filters`, {}).then((v) => v.items),
		addFilters: (board: string, patterns: string[], action: FilterAction) => call<unknown>('POST', `${B(board)}/filters`, {}, { patterns, action }),
		deleteFilter: (board: string, id: number) => call<void>('DELETE', `${B(board)}/filters/${id}`),
		boardUsage: (board: string, q: { from?: string; to?: string } = {}) => call<Usage>('GET', `${B(board)}/usage`, q),

		tenantUsage: (tenant: string, q: { from?: string; to?: string } = {}) => call<Usage>('GET', `${T(tenant)}/usage`, q),
		held: (tenant: string, q: Query = {}) => list<Held>('held', `${T(tenant)}/held`, q),
		approve: (tenant: string, ids: number[]) => decide(tenant, 'approve', ids),
		reject: (tenant: string, ids: number[], reason?: string) => decide(tenant, 'reject', ids, reason),
		reports: (tenant: string, q: Query = {}) => list<Reported>('reports', `${T(tenant)}/reports`, q),
		webhooks: (tenant: string) => list<Webhook>('webhooks', `${T(tenant)}/webhooks`, {}).then((v) => v.items),
		addWebhook: (tenant: string, v: { url: string; kinds: string[]; board?: string }) => call<Webhook & { secret: string }>('POST', `${T(tenant)}/webhooks`, {}, v),
		setWebhook: (tenant: string, id: number, v: { disabled?: boolean }) => call<Webhook>('PATCH', `${T(tenant)}/webhooks/${id}`, {}, v),
		deleteWebhook: (tenant: string, id: number) => call<void>('DELETE', `${T(tenant)}/webhooks/${id}`),
		testWebhook: (tenant: string, id: number) => call<Delivery>('POST', `${T(tenant)}/webhooks/${id}/test`),
		deliveries: (tenant: string, id: number, q: Query = {}) => list<Delivery>('deliveries', `${T(tenant)}/webhooks/${id}/deliveries`, q),
		grants: (tenant: string, q: Query = {}) => list<Grant>('grants', `${T(tenant)}/grants`, q),
		grant: (tenant: string, v: Subject & { role: Grant['role']; board: string; room?: string }) => call<Grant>('POST', `${T(tenant)}/grants`, {}, v),
		revoke: (tenant: string, id: number) => call<void>('DELETE', `${T(tenant)}/grants/${id}`),
		bans: (tenant: string, q: Query = {}) => list<Ban>('bans', `${T(tenant)}/bans`, q),
		ban: (tenant: string, v: Subject & { kind: Ban['kind']; board?: string; room?: string; reason?: string; expires_at?: string }) =>
			call<Ban>('POST', `${T(tenant)}/bans`, {}, v),
		lift: (tenant: string, id: number) => call<void>('DELETE', `${T(tenant)}/bans/${id}`),
		participants: (tenant: string, q: Query = {}) => list<Participant>('participants', `${T(tenant)}/participants`, q),
		participant: (tenant: string, id: string) =>
			call<{ participant: Participant | null; bans: Ban[]; grants: Grant[]; events: PlacedEvent[] }>('GET', `${T(tenant)}/participants/${e(id)}`),
		participantEvents: (tenant: string, id: string, q: Query = {}) => list<PlacedEvent>('events', `${T(tenant)}/participants/${e(id)}/events`, q),
		staffLog: (tenant: string, q: Query = {}) => list<LogEntry>('log', `${T(tenant)}/log`, q),

		tenants: (q: Query = {}) => list<Totals & { tenant: string }>('tenants', '/tenants', q),
		usage: (q: { from?: string; to?: string } = {}) => call<Usage>('GET', '/usage', q),
		stats: () => call<Stats>('GET', '/stats'),
	};
}

async function refusal(res: Response): Promise<Failure> {
	try {
		const { error } = (await res.json()) as { error: { code: string; message: string } };
		if (error?.code) return new Failure(error.code, error.message, true);
	} catch {
		// Not from the server itself; what follows says as much.
	}
	return new Failure(`http_${res.status}`, text.errors.notMessage);
}
