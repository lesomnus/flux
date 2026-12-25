// A control plane and a message server that live in memory, with as much of each
// as the pages ask for.

import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, createRouterTransport } from '@connectrpc/connect';
import { Anonymity, type Board, BoardSchema, Preset, Who } from '../gen/app/board_pb.js';
import { BoardService } from '../gen/app/board_svc_pb.js';
import { KeyAlg, type OperatorKey, OperatorKeySchema } from '../gen/app/operator_key_pb.js';
import { BillingService, type BillingStanding, BillingStandingSchema, type TenantBilling, TenantBillingSchema } from '../gen/app/billing_pb.js';
import { OperatorKeyService } from '../gen/app/operator_key_svc_pb.js';
import { StaffMeResponseSchema, StaffPassResponseSchema, StaffService } from '../gen/app/staff_pb.js';
import { TenantSecretSchema } from '../gen/app/tenant_secret_pb.js';
import { TenantSecretService } from '../gen/app/tenant_secret_svc_pb.js';
import { AuditSchema } from '../gen/flux/payday/audit_pb.js';
import { AuditService } from '../gen/flux/payday/audit_svc_pb.js';
import { HolderSchema } from '../gen/flux/payday/holder_pb.js';
import { HolderService } from '../gen/flux/payday/holder_svc_pb.js';
import { type Tenant, TenantSchema } from '../gen/flux/payday/tenant_pb.js';
import { TenantService } from '../gen/flux/payday/tenant_svc_pb.js';
import { bytes, uuid } from '../src/api/ids.ts';
import { counts, guard } from './wire.ts';
import type { Ban, Delivery, Event, Filter, Found, Grant, Held, LogEntry, Reported, Room, Webhook } from './wire.ts';

export const acme = '01a2ab09-95f6-8347-b601-6d4d73677de3';
export const blog = '00000000-0000-8000-8007-000000000001';
export const ann = `p_${'a'.repeat(26)}`;
const alice = '01a2ab09-0000-8000-8002-000000000001';

const id = (v: string) => bytes(v) as Uint8Array;
const now = () => timestampFromDate(new Date());
let made = 100;
const fresh = () => id(`00000000-0000-8000-8007-${String(++made).padStart(12, '0')}`);

export type As = 'admin' | 'moderator' | 'operator';

export interface Fakes {
	transport: ReturnType<typeof createRouterTransport>;
	fetch: typeof fetch;
	boards: Board[];
	keys: OperatorKey[];
	tenants: Tenant[];
	/** Whether this deployment bills its tenants. */
	billing: boolean;
	/** The only tenant, as it stands, and what levyan says of it. */
	standing: BillingStanding;
	bill: Partial<TenantBilling>;
	rooms: Room[];
	events: Event[];
	/** Who is in any room for members. */
	members: { id: string; kind: 'anon' | 'user' | null; name: string | null; role: string; joined_at: string }[];
	/** Whether staff read of conversations only what was reported. */
	onlyReported: boolean;
	bans: Ban[];
	grants: Grant[];
	log: LogEntry[];
	/** What the guard of the blog is by the directory, and what staff set. */
	guard: { of: typeof guard; set: Record<string, unknown> };
	held: Held[];
	reports: Reported[];
	filters: Filter[];
	webhooks: Webhook[];
	deliveries: Delivery[];
	/** What a search finds, a page for each call of it. */
	found: { results: Found[]; complete: boolean; next?: string }[];
	/** The lines of an export. */
	lines: unknown[];
	/** Up to when the analytics are counted. */
	counted: string | null;
	/** How many calls erasing or removing all takes. */
	steps: number;
	/** What was done to boards and keys: action, domain and field numbers. */
	audits: { action: string; domain: number; objectId: Uint8Array; actorId: Uint8Array; actorTenantId: Uint8Array; fields: number[] }[];
	emoji: { name: string; type: string; size: number; width: number; height: number; shared: boolean; created_by: string; created_at: string }[];
	/** What the message server was asked: `POST /tenants/... {json}`. */
	asked: string[];
	/** Every call of the control plane that changes something. */
	did: [string, unknown][];
	/** Passes that are good; the first is what the next Pass gives. */
	passes: string[];
}

export function room(name: string, v: Partial<Room> = {}): Room {
	const write = v.write ?? null;
	const react = v.react ?? null;
	const moderation = v.moderation ?? null;
	return {
		board: blog,
		room: name,
		head_seq: 2,
		floor_seq: 1,
		messages: 2,
		events: 2,
		bytes: 2048,
		closed: false,
		created_at: '2026-12-01T00:00:00Z',
		last_activity: '2026-12-25T00:00:00Z',
		history: 'all',
		title: '',
		direct: null,
		...v,
		access: v.access ?? null,
		slow_mode: v.slow_mode ?? null,
		write,
		react,
		moderation,
		effective: { write: write ?? 'anyone', react: react ?? 'anyone', moderation: moderation ?? 'none', slow_mode: v.slow_mode ?? 0, access: v.access ?? 'open' },
	};
}

export function message(seq: number, body: string, v: Partial<Event> = {}): Event {
	return {
		id: `0199c3f4-0000-7000-8000-${String(seq).padStart(12, '0')}`,
		seq,
		type: 'm.message',
		ts: '2026-12-25T00:00:00Z',
		sender: { id: ann, kind: 'anon', name: 'anon-7f3a' },
		body,
		content: null,
		target: null,
		thread: null,
		redacted: false,
		reactions: {},
		reply_count: 0,
		edited_seq: null,
		...v,
	};
}

export function fakes(as: As = 'admin'): Fakes {
	const tenant = create(TenantSchema, { id: id(acme), alias: 'acme', name: 'Acme', dateCreated: now() });
	const f: Fakes = {
		boards: [create(BoardSchema, { id: id(blog), tenant, alias: 'blog', name: 'The blog', preset: Preset.COMMENTS, anonymity: Anonymity.BOARD, write: Who.ANYONE, react: Who.ANYONE, publicRead: true, origins: {}, retention: {}, features: { typing: false, presence: false }, dateUpdated: now(), dateCreated: now() })],
		keys: [],
		tenants: [tenant],
		billing: true,
		standing: create(BillingStandingSchema, { tenant: id(acme), tenantAlias: 'acme', tenantName: 'Acme', features: { files: true, search: true, webhooks: true, holds: true }, monthEvents: { used: 12n } }),
		bill: { reachable: true },
		rooms: [room('post-1'), room('news/2027', { write: 'writers', react: 'anyone' })],
		events: [message(1, 'First!'), message(2, 'Buy my pills', { sender: { id: ann, kind: 'anon', name: 'spammer' } })],
		members: [],
		onlyReported: false,
		bans: [],
		grants: [],
		log: [],
		held: [],
		reports: [],
		guard: { of: guard, set: {} },
		filters: [],
		webhooks: [],
		deliveries: [],
		found: [],
		lines: [{ kind: 'participant' }, { kind: 'end' }],
		steps: 2,
		counted: '2026-12-25T00:00:00Z',
		audits: [],
		emoji: [],
		asked: [],
		did: [],
		passes: ['fxp_1'],
		transport: undefined as never,
		fetch: undefined as never,
	};
	const refused = (what: string) => new ConnectError(what, Code.PermissionDenied);
	const idOf = (ref?: { key: { case?: string; value?: unknown } }) => uuid(ref?.key.value as Uint8Array);
	const board = (ref?: Parameters<typeof idOf>[0]) => {
		const b = f.boards.find((v) => uuid(v.id) === idOf(ref));
		if (!b) throw new ConnectError('no such board', Code.NotFound);
		return b;
	};

	f.transport = createRouterTransport(({ service }) => {
		service(StaffService, {
			me: () =>
				create(StaffMeResponseSchema, {
					holder: id(alice),
					holderAlias: as === 'moderator' ? 'mia' : 'alice',
					tenant: id(acme),
					tenantAlias: 'acme',
					tenantName: 'Acme',
					operator: as === 'operator',
					methods: as === 'moderator' ? ['/flux.BoardService/Get', '/flux.BoardService/List', '/flux.HolderService/List', '/flux.Permission/Moderate'] : ['/flux.*/*'],
				}),
			pass: () => create(StaffPassResponseSchema, { pass: f.passes[0], dateExpired: timestampFromDate(new Date(Date.now() + 300_000)) }),
		});
		service(BoardService, {
			list: () => ({ items: f.boards }),
			get: (r) => board(r.ref),
			add: (r) => {
				f.did.push(['add', r]);
				if (f.boards.some((b) => b.alias === r.alias)) throw new ConnectError('that alias is taken', Code.AlreadyExists);
				const b = create(BoardSchema, { ...r, $typeName: undefined, id: fresh(), tenant, dateUpdated: now(), dateCreated: now() } as never);
				f.boards.push(b);
				return b;
			},
			update: (r) => {
				f.did.push(['update', r]);
				const b = board(r.ref);
				if (r.dateUpdated && b.dateUpdated && r.dateUpdated.seconds !== b.dateUpdated.seconds) throw new ConnectError('written since', Code.Aborted);
				Object.assign(b, Object.fromEntries(Object.entries(r).filter(([k]) => !['$typeName', 'ref', 'dateUpdated'].includes(k))));
				return b;
			},
			erase: (r) => {
				f.did.push(['erase', r]);
				f.boards = f.boards.filter((b) => uuid(b.id) !== uuid(r.key.value as Uint8Array));
				return { erased: true };
			},
		});
		service(OperatorKeyService, {
			list: () => ({ items: f.keys }),
			issue: (r) => {
				f.did.push(['issue', r]);
				const key = create(OperatorKeySchema, { id: fresh(), name: r.name, alg: r.alg, publicKey: r.publicKey, boards: r.boards, dateCreated: now() });
				f.keys.push(key);
				return { key, kid: uuid(key.id), secret: r.alg === KeyAlg.HS256 ? 'fxs_once' : '' };
			},
			erase: (r) => {
				f.did.push(['revoke', r]);
				f.keys = f.keys.filter((k) => uuid(k.id) !== uuid(r.key.value as Uint8Array));
				return { erased: true };
			},
		});
		service(AuditService, { list: (r) => ({ items: f.audits.filter((a) => !r.filters.length || r.filters.some((v) => v.domain === a.domain)).map((a) => create(AuditSchema, { ...a, id: fresh(), dateCreated: now() })) }) });
		service(BillingService, {
			get: (r) => create(TenantBillingSchema, { enabled: true, ...(r.bill ? (f.bill as object) : {}), standing: f.standing }),
			list: () => ({ enabled: true, items: [f.standing], total: 1 }),
		});
		service(HolderService, { list: () => ({ items: [create(HolderSchema, { id: id(alice), alias: 'alice', name: 'Alice', dateCreated: now() })] }) });
		service(TenantService, {
			list: () => ({ items: f.tenants }),
			get: () => tenant,
			close: (r) => {
				if (as !== 'operator') throw refused('for whoever runs this deployment');
				f.did.push(['close', r]);
				tenant.dateClosed = now();
				return tenant;
			},
			reopen: () => {
				tenant.dateClosed = undefined;
				return tenant;
			},
		});
		service(TenantSecretService, {
			get: () => create(TenantSecretSchema, {}),
			rotate: (r) => {
				f.did.push(['rotate', r]);
				return {};
			},
		});
	});

	const json = (status: number, body: unknown) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
	const no = (status: number, code: string, message: string) => json(status, { error: { code, message } });
	f.fetch = async (input, init = {}) => {
		const url = new URL(String(input), 'http://console.test');
		if (url.pathname === '/console.json') return json(200, { messageServer: 'https://msg.test', roster: 'https://{tenant}.id.test', version: 'v0', signIn: true, issuer: 'https://id.test', directory: true, billing: f.billing });
		const path = decodeURIComponent(url.pathname.replace('/v1/admin', ''));
		if (init.method === 'PUT') {
			const emoji = { name: path.split('/').at(-1) ?? '', type: 'image/png', size: (init.body as Blob).size, width: 32, height: 32, shared: path.startsWith('/tenants/'), created_by: `staff/${alice}`, created_at: new Date().toISOString() };
			f.asked.push(`PUT ${path}`);
			f.emoji = [...f.emoji.filter((e) => e.name !== emoji.name || e.shared !== emoji.shared), emoji];
			return json(200, emoji);
		}
		if (path.endsWith('/import')) {
			const lines = String(init.body).split('\n');
			f.asked.push(`${init.method} ${path} ${lines.length} lines`);
			return json(200, { imported: lines.length - 1, duplicates: 1, dangling: 0, expiring: 2, head_seq: lines.length });
		}
		const body = init.body ? JSON.parse(String(init.body)) : undefined;
		f.asked.push(`${init.method} ${path}${url.search}${body ? ` ${JSON.stringify(body)}` : ''}`);
		const token = new Headers(init.headers).get('authorization')?.replace('Bearer ', '') ?? '';
		if (!f.passes.includes(token)) return no(401, 'unauthenticated', 'nobody has this credential');

		const call = `${init.method} ${path}`;
		const named = (name: string) => f.rooms.find((r) => r.room === name);
		let m: RegExpExecArray | null;
		if (call === `GET /tenants/${acme}/held`) return json(200, { held: f.held.filter((h) => (url.searchParams.get('cause') ? h.cause === url.searchParams.get('cause') : h.cause !== 'shadow')) });
		if ((m = /^POST \/tenants\/[^/]+\/held\/(approve|reject)$/.exec(call))) {
			const results = (body.ids as number[]).map((id) => (f.held.some((h) => h.id === id) ? { id } : { id, error: { code: 'not_found', message: 'it does not wait' } }));
			f.held = f.held.filter((h) => !body.ids.includes(h.id));
			return json(200, { results });
		}
		if ((m = /\/rooms\/(.+)\/events\/([^/]+)\/(pin|unpin)$/.exec(call))) {
			const [r, e] = [named(m[1] ?? ''), f.events.find((v) => v.id === m?.[2])];
			if (!r || !e) return no(404, 'not_found', 'no such event');
			r.pins = (r.pins ?? []).filter((v) => v.id !== e.id).concat(m[3] === 'pin' ? [e] : []);
			return json(200, { event: message(9, '', { type: `m.${m[3]}` }) });
		}
		if (call === `GET /tenants/${acme}/search`) return f.found.length ? json(200, f.found.shift()) : no(503, 'unavailable', 'the search took too long');
		if (call.endsWith('/export')) return new Response(`${f.lines.map((v) => JSON.stringify(v)).join('\n')}\n`, { headers: { 'content-type': 'application/x-ndjson' } });
		// These take a while, so that there is something to see on the way.
		if (call.endsWith('/erase') || call.endsWith('/data')) await new Promise((r) => setTimeout(r, 200));
		if (call.endsWith('/erase')) return json(200, { participant_id: ann, events: 1000, done: --f.steps <= 0 });
		if (call === `DELETE /tenants/${acme}/data`) return json(200, { rooms: 1, events: 1000, files: 0, done: --f.steps <= 0 });
		if (call === `GET /tenants/${acme}/reports`) return json(200, { reports: f.reports });
		if ((m = /\/events\/([^/]+)\/dismiss$/.exec(call))) {
			f.reports = f.reports.filter((r) => r.event.id !== m?.[1]);
			return json(200, { event: null });
		}
		if (path === `/boards/${blog}/guard`) {
			const [set, before] = [f.guard.set, { ...f.guard.set }];
			for (const [k, v] of Object.entries((body ?? {}) as Record<string, unknown>)) {
				if (v === null) delete set[k];
				else set[k] = typeof v === 'object' ? { ...(guard[k as keyof typeof guard] as object), ...v } : v;
			}
			const now = { ...f.guard.of, ...set };
			const first = !before.hook && body?.hook?.url && !body.hook.secret;
			return json(200, { set: Object.keys(set).sort(), guard: { ...now, hook: { ...now.hook, has_secret: !!(now.hook as { url: string }).url, ...(first ? { secret: 'whs_once' } : {}) } } });
		}
		if (call === `POST /boards/${blog}/direct`) return json(200, { room: '~dm-1', created: true, people: [] });
		if (call.endsWith('/purge')) {
			await new Promise((r) => setTimeout(r, 200));
			return json(200, { participant_id: ann, events: 300, done: --f.steps <= 0, ban: null });
		}
		if (call === `GET /boards/${blog}/filters`) return json(200, { filters: f.filters });
		if (call === `POST /boards/${blog}/filters`) {
			for (const pattern of body.patterns) f.filters = [...f.filters.filter((v) => v.pattern !== pattern), { id: ++made, pattern, action: body.action, created_by: `staff/${alice}`, created_at: new Date().toISOString() }];
			return json(200, { filters: f.filters });
		}
		if ((m = /\/filters\/(\d+)$/.exec(call))) {
			f.filters = f.filters.filter((v) => v.id !== Number(m?.[1]));
			return json(204, null);
		}
		if (call === `GET /tenants/${acme}/webhooks`) return json(200, { webhooks: f.webhooks });
		if (call === `POST /tenants/${acme}/webhooks`) {
			const w: Webhook = { id: 4, board: null, created_by: `staff/${alice}`, created_at: new Date().toISOString(), failing_since: null, disabled: false, disabled_by: null, dropped: 0, ...body };
			f.webhooks.push(w);
			return json(200, { ...w, secret: 'whs_once' });
		}
		if ((m = /^(\w+) \/tenants\/[^/]+\/webhooks\/(\d+)(\/\w+)?$/.exec(call))) {
			if (m[3] === '/deliveries') return json(200, { deliveries: f.deliveries });
			if (m[3] === '/test') {
				const d: Delivery = { id: '7b0c', kind: 'webhook.test', board: null, room: null, created_at: new Date().toISOString(), state: 'failed', attempts: 1, next_at: null, finished_at: null, status: 500, error: 'answered 500' };
				f.deliveries.unshift(d);
				return json(200, d);
			}
			if (m[1] === 'PATCH') f.webhooks = f.webhooks.map((w) => ({ ...w, ...body }));
			if (m[1] === 'DELETE') f.webhooks = [];
			return m[1] === 'DELETE' ? json(204, null) : json(200, f.webhooks[0]);
		}
		if ((m = /^(GET|DELETE) \/(boards|tenants)\/[^/]+\/emoji(?:\/(\w+))?$/.exec(call))) {
			const ofAll = m[2] === 'tenants';
			if (m[1] === 'GET') return json(200, { emoji: ofAll ? f.emoji.filter((e) => e.shared) : f.emoji.map((e) => ({ ...e, url: `https://msg.test/emoji/${e.name}` })) });
			f.emoji = f.emoji.filter((e) => e.name !== m?.[3] || e.shared !== ofAll);
			return json(204, null);
		}
		if (/^POST \/boards\/[^/]+\/rooms\/.+\/messages$/.test(call)) {
			f.did.push(['post', body]);
			f.events.push(message(8, body.body, { sender: { id: 'system', kind: 'system', name: body.as?.name ?? 'system' } }));
			return json(200, { event: f.events.at(-1), duplicate: false });
		}
		if ((m = /^POST .*\/events\/([^/]+)\/(close_poll|remove_previews)$/.exec(call))) {
			const e = f.events.find((v) => v.id === m?.[1]);
			if (m[2] === 'close_poll') Object.assign(e?.poll as object, { closed: true });
			else Object.assign(e ?? {}, { previews: [] });
			return json(200, { event: message(9, '', { type: 'm.preview' }) });
		}
		if (call === `GET /boards/${blog}/rooms`) return json(200, { rooms: f.rooms.filter((r) => r.room.startsWith(url.searchParams.get('prefix') ?? '')) });
		if ((m = /^POST \/boards\/[^/]+\/rooms\/(.+)\/events\/([^/]+)\/redact$/.exec(call))) {
			const e = f.events.find((v) => v.id === m?.[2]);
			if (!e) return no(404, 'not_found', 'no such event');
			Object.assign(e, { redacted: true, body: null });
			return json(200, { event: message(9, '', { type: 'm.redaction' }) });
		}
		if ((m = /^GET \/boards\/[^/]+\/rooms\/(.+)\/events$/.exec(call))) return json(200, { events: f.onlyReported ? f.events : [...f.events].reverse(), head_seq: 2, floor_seq: 1, ...(f.onlyReported ? { only_reported: true } : {}) });
		if (/^GET .*\/members$/.test(call)) return json(200, { members: f.members });
		if (/^POST .*\/members$/.test(call)) {
			const added = (body.add as string[] | undefined) ?? [];
			f.members = [...f.members.filter((v) => !body.remove?.includes(v.id)), ...added.map((id) => ({ id, kind: null, name: null, role: body.role ?? 'member', joined_at: new Date().toISOString() }))];
			return json(200, { added, removed: body.remove ?? [] });
		}
		if ((m = /^(GET|PATCH|DELETE) \/boards\/[^/]+\/rooms\/(.+)$/.exec(call))) {
			const name = m[2] ?? '';
			if (m[1] === 'PATCH') {
				const r = room(name, { ...named(name), ...body });
				f.rooms = [...f.rooms.filter((v) => v.room !== name), r];
				return json(200, r);
			}
			if (!named(name)) return no(404, 'not_found', 'no such room');
			if (m[1] === 'GET') return json(200, named(name));
			f.rooms = f.rooms.filter((r) => r.room !== name);
			return json(204, null);
		}
		const analytics = /^GET .*\/analytics(?:\/(\w+))?$/.exec(call);
		if (analytics) {
			const about = { from: url.searchParams.get('from'), to: url.searchParams.get('to'), as_of: f.counted };
			if (analytics[1] === 'rooms') return json(200, { ...about, rooms: [{ board: blog, room: '=cmd()', messages: 40, reactions: 2 }] });
			if (analytics[1] === 'writers') return json(200, { ...about, writers: [{ participant: ann, user: '42', name: 'Ann', messages: 12 }] });
			if (analytics[1] === 'tenants') return json(200, { ...about, tenants: [{ tenant: acme, ...counts({ messages: 1234, new_users: 1, new_anonymous: 2, peak_sockets: 9 }) }] });
			const hours = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
			(hours[4] as number[])[9] = 50;
			return json(200, { ...about, days: [{ day: url.searchParams.get('to'), ...counts({ messages: 50, anonymous_messages: 30, users: 3, anonymous: 11, held: 8, approved: 3, rejected: 1, removed: 2 }) }], hours });
		}
		if (call.endsWith('/usage'))
			return json(200, { from: url.searchParams.get('from'), to: url.searchParams.get('to'), totals: { rooms: 2, events: 4, bytes: 4096, files: 3, file_bytes: 3 * 2 ** 20, last_activity: null }, days: [{ day: url.searchParams.get('to'), events: 4, bytes: 4096, active: 1 }] });
		if (call === `GET /tenants/${acme}/bans`) return json(200, { bans: f.bans });
		if (call === `POST /tenants/${acme}/bans`) {
			const b: Ban = { id: f.bans.length + 1, participant: body.participant ?? ann, name: 'spammer', board: null, room: null, reason: null, expires_at: null, created_by: `staff/${alice}`, created_at: new Date().toISOString(), ...body };
			f.bans.push(b);
			return json(200, b);
		}
		if ((m = /^DELETE \/tenants\/[^/]+\/bans\/(\d+)$/.exec(call))) {
			f.bans = f.bans.filter((b) => b.id !== Number(m?.[1]));
			return json(204, null);
		}
		if (call === `GET /tenants/${acme}/grants`) return json(200, { grants: f.grants });
		if (call === `POST /tenants/${acme}/grants`) {
			const g: Grant = { id: f.grants.length + 1, participant: body.participant ?? ann, name: null, room: null, created_by: `staff/${alice}`, created_at: new Date().toISOString(), ...body };
			f.grants.push(g);
			return json(200, g);
		}
		if (call === `GET /tenants/${acme}/participants`) return json(200, { participants: [{ id: ann, kind: 'anon', name: 'spammer', user: null, first_seen: '2026-12-01T00:00:00Z', last_seen: '2026-12-02T00:00:00Z' }] });
		if (call === `GET /tenants/${acme}/participants/${ann}`) return json(200, { participant: { id: ann, kind: 'anon', name: 'spammer', user: null, first_seen: '2026-12-01T00:00:00Z', last_seen: '2026-12-02T00:00:00Z' }, bans: f.bans, grants: f.grants, events: [] });
		if (call.startsWith(`GET /tenants/${acme}/participants/user:`)) return no(404, 'not_found', 'nobody such');
		if (call === `GET /tenants/${acme}/participants/${ann}/events`) return json(200, { events: [{ board: blog, room: 'post-1', event: message(2, 'Buy my pills') }] });
		if (call === `GET /tenants/${acme}/log`) return json(200, { log: f.log });
		if (call === 'GET /tenants') return json(200, { tenants: [{ tenant: acme, rooms: 2, events: 4, bytes: 4096, last_activity: '2026-12-25T00:00:00Z' }] });
		if (call === 'GET /stats') return json(200, { node: 'n1', version: 'v0', go: 'go1.27', bus: 'local', started_at: '', uptime_seconds: 3600, goroutines: 12, connections: 3, subscriptions: 4, rooms: 2, database: { max: 20, total: 8, in_use: 1, idle: 7, acquires: 10, waited: 0, acquire_ms: 5 } });
		return no(404, 'not_found', `the fake has no ${call}`);
	};
	return f;
}
