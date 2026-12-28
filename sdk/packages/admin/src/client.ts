import { FluxAdminError } from './errors.ts';
import { Http, type Query, segment } from './http.ts';
import { type EventsPage, Pages, type SearchPage } from './pages.ts';
import type {
	AdminEvent,
	AdminParticipant,
	AdminRoom,
	AdminRoomDetails,
	Analytics,
	Ban,
	BanInput,
	BansQuery,
	BoardGuard,
	BoardParticipant,
	BoardUsage,
	BusyRooms,
	BusyTenants,
	BusyWriters,
	CallOptions,
	Conversation,
	Delivery,
	Emoji,
	EventsQuery,
	ExportLine,
	Filter,
	FoundEvent,
	FilterAction,
	Grant,
	GrantInput,
	GrantsQuery,
	Guard,
	GuardPatch,
	HeldItem,
	HeldQuery,
	HeldResult,
	Imported,
	ImportLine,
	ListQuery,
	LogEntry,
	Me,
	MemberChange,
	MembersChanged,
	MessagesQuery,
	OfBoard,
	ParticipantDetails,
	ParticipantsQuery,
	PlacedEvent,
	PostInput,
	ProgressOptions,
	Purged,
	PurgeOptions,
	ReportedEvent,
	ReportsQuery,
	RoomMember,
	RoomPresence,
	RoomPatch,
	RoomsQuery,
	SearchQuery,
	Stats,
	TenantTotals,
	TenantUsage,
	TopQuery,
	Usage,
	UsageQuery,
	Webhook,
	WebhookInput,
	WebhookPatch,
} from './types.ts';

/** What {@link createFluxAdmin} takes. */
export interface AdminOptions {
	/** Where the message server is, such as `https://flux.example.com`. */
	url: string;
	/**
	 * The credential of staff or of the operator. As a function it is asked before
	 * every call, and once more, with the one that was refused, when the server does
	 * not know it any more: a pass of the control plane ends after minutes, so keep
	 * one and get another when `refused` is it. Whoever holds it can do all
	 * that its role allows: keep it out of pages that visitors load.
	 */
	token: string | ((refused?: string) => string | Promise<string>);
	/** Used in place of the global `fetch`. */
	fetch?: typeof fetch;
	/** How many more times to try a read that got no answer. 2 by default. A change is never tried again. */
	retries?: number;
}

const DELETE_TIMEOUT_MS = 65_000;
/** One turn of an erasure takes 20 seconds, of a purge 40. */
const LONG_MS = 90_000;

function list<T>(
	http: Http,
	name: string,
	path: string,
	{ signal, cursor, ...query }: ListQuery,
	decode: (item: T) => T = (item) => item,
): Pages<T> {
	return new Pages<T>(async (cursor) => {
		const { items, next } = await http.page<T>(name, { path, query: { ...(query as Query), cursor }, signal });
		return { items: items.map(decode), next };
	}, cursor);
}

/** What has been redacted comes as null. */
const eventOf = (e: AdminEvent): AdminEvent => ({
	...e,
	body: e.body ?? null,
	content: e.content ?? null,
	held: e.held ?? false,
	files: e.files ?? [],
	reactions: e.reactions ?? {},
});
const placed = <T extends PlacedEvent>(p: T): T => ({ ...p, event: eventOf(p.event) });

/** What is `set` are names of the protocol, as the fields of the guard are here. */
const guardOf = (w: { set: readonly string[]; guard: Guard }): BoardGuard => ({
	...w,
	set: w.set.map((k) => k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()) as keyof Guard),
});

/** Settings with the names of the protocol. There is none of somebody's own data in them. */
const wire = (v: unknown): unknown =>
	typeof v === 'object' && v !== null
		? Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), wire(x)]))
		: v;

function days({ from, to }: UsageQuery): Query {
	const day = (d: string | Date | undefined) => (d instanceof Date ? d.toISOString().slice(0, 10) : d);
	return { from: day(from), to: day(to) };
}

/** Calls that are about the deployment, and the way to those about a tenant or a board. */
export class FluxAdmin {
	readonly #http: Http;

	/** @internal */
	constructor(options: AdminOptions) {
		const { token, fetch: fetcher, retries = 2 } = options;
		const base = options.url.replace(/\/+$/, '');
		if (!/^https?:\/\//.test(base)) throw new FluxAdminError('invalid', 'url must begin with http:// or https://');
		this.#http = new Http(
			base,
			typeof token === 'string' ? () => token : token,
			fetcher ?? ((...args) => globalThis.fetch(...args)),
			retries,
		);
	}

	/** Whose credential this is. */
	me({ signal }: CallOptions = {}): Promise<Me> {
		return this.#http.call({ path: '/me', signal });
	}

	/** A tenant as a whole. Calls nobody by itself. */
	tenant(id: string): TenantAdmin {
		return new TenantAdmin(id, this.#http);
	}

	/** A board and its rooms. Calls nobody by itself. */
	board(id: string): BoardAdmin {
		return new BoardAdmin(id, this.#http);
	}

	/** Operator only: the tenants that have rooms, by id. */
	tenants(query: ListQuery = {}): Pages<TenantTotals> {
		return list(this.#http, 'tenants', '/tenants', query);
	}

	/** Operator only: what was written in the whole deployment, by day. */
	usage(query: UsageQuery = {}): Promise<Usage> {
		return this.#http.call({ path: '/usage', query: days(query), signal: query.signal });
	}

	/** Operator only: messages, people and moderation of all tenants, by day. */
	analytics(query: UsageQuery = {}): Promise<Analytics> {
		return this.#http.call({ path: '/analytics', query: days(query), signal: query.signal });
	}

	/** Operator only: the tenants with the most messages. */
	busiestTenants(query: TopQuery = {}): Promise<BusyTenants> {
		return this.#http.call({ path: '/analytics/tenants', query: { ...days(query), limit: query.limit }, signal: query.signal });
	}

	/** Operator only: how the process that answers is doing. With several, any one of them does. */
	stats({ signal }: CallOptions = {}): Promise<Stats> {
		return this.#http.call({ path: '/stats', signal });
	}
}

/** A participant: its id, or the site's own id of a user. */
export type ParticipantRef = string | { readonly user: string };

const wireRef = (who: ParticipantRef): string => (typeof who === 'string' ? who : `user:${who.user}`);
const refOf = (who: ParticipantRef): string => segment(wireRef(who));

/** Something that waits: its id, or the item itself. */
export type HeldRef = number | { readonly id: number };

const idOf = (x: HeldRef): number => (typeof x === 'number' ? x : x.id);

/**
 * What there is of a tenant and of one of its boards alike: roles, bans, what waits,
 * reports, search, webhooks, and what is known of somebody. `Where` is how a call names a
 * board, and `GrantWhere` how a grant does, which has to.
 */
export abstract class ScopeAdmin<Where, GrantWhere, Participant extends BoardParticipant> {
	readonly #http: Http;
	readonly #path: string;

	/** @internal */
	constructor(path: string, http: Http) {
		this.#http = http;
		this.#path = path;
	}

	/** The roles that staff granted, the latest first. */
	grants(query?: Where & OfBoard<GrantsQuery>): Pages<Grant> {
		return list(this.#http, 'grants', `${this.#path}/grants`, query ?? {});
	}

	/** Role `admin`. Gives a role; granting the same again keeps its `id` and sets who granted it and when anew. It works in open sessions at once. */
	grant(input: GrantWhere & OfBoard<GrantInput>, { signal }: CallOptions = {}): Promise<Grant> {
		return this.#http.call({ method: 'POST', path: `${this.#path}/grants`, body: input, signal });
	}

	/** Role `admin`. Takes a granted role back. */
	async revoke(grant: number | Grant, { signal }: CallOptions = {}): Promise<void> {
		const id = typeof grant === 'number' ? grant : grant.id;
		await this.#http.call({ method: 'DELETE', path: `${this.#path}/grants/${segment(id)}`, signal });
	}

	/** The bans, mutes and shadow bans in force, the latest first. */
	bans(query?: Where & OfBoard<BansQuery>): Pages<Ban> {
		return list(this.#http, 'bans', `${this.#path}/bans`, query ?? {});
	}

	/**
	 * Refuses all that a participant sends, and their sessions and live updates.
	 * One for the same participant and scope replaces the one before.
	 */
	ban(input: Where & OfBoard<BanInput>, options: CallOptions = {}): Promise<Ban> {
		return this.#restrict('ban', input, options);
	}

	/** Refuses all that a participant sends; they go on reading. */
	mute(input: Where & OfBoard<BanInput>, options: CallOptions = {}): Promise<Ban> {
		return this.#restrict('mute', input, options);
	}

	/**
	 * Shows what a participant sends to nobody but them, and does not tell them. It is of a board or of
	 * the tenant, not of a room. What they send meanwhile is in `held({ cause: 'shadow' })`.
	 */
	shadowBan(input: Where & OfBoard<BanInput> & { room?: undefined }, options: CallOptions = {}): Promise<Ban> {
		return this.#restrict('shadow', input, options);
	}

	/** Lifts a ban, a mute or a shadow ban. */
	async unban(ban: number | Ban, { signal }: CallOptions = {}): Promise<void> {
		const id = typeof ban === 'number' ? ban : ban.id;
		await this.#http.call({ method: 'DELETE', path: `${this.#path}/bans/${segment(id)}`, signal });
	}

	/** What is known of one of them. */
	async participant(who: ParticipantRef, { signal }: CallOptions = {}): Promise<ParticipantDetails<Participant>> {
		const p = await this.#http.call<ParticipantDetails<Participant>>({ path: `${this.#path}/participants/${refOf(who)}`, signal });
		return { ...p, events: p.events.map(placed) };
	}

	/** What they wrote, reactions aside, the latest first: on every board of a tenant, or on the one. */
	participantEvents(who: ParticipantRef, query: ListQuery = {}): Pages<PlacedEvent> {
		return list(this.#http, 'events', `${this.#path}/participants/${refOf(who)}/events`, query, placed);
	}

	/**
	 * Messages with certain words, the newest first, on the boards that have the feature
	 * `search`. A page may have none and still have a `next`, which walking takes care of.
	 * Common words over a large tenant may take too long (`unavailable`): name a board.
	 * Of a board without the feature it is `forbidden`.
	 */
	search(input: Where & OfBoard<SearchQuery>): Pages<FoundEvent, SearchPage<FoundEvent>> {
		const { signal, cursor, ...query }: OfBoard<SearchQuery> = input;
		return new Pages<FoundEvent, SearchPage<FoundEvent>>(async (cursor) => {
			const { results, complete, next } = await this.#http.call<{ results: FoundEvent[]; complete: boolean; next?: string }>({
				path: `${this.#path}/search`,
				query: { ...query, cursor },
				signal,
			});
			return { items: results.map((r) => ({ ...placed(r), matches: r.matches ?? [] })), complete, next: next || null };
		}, cursor);
	}

	/** What waits for staff, the oldest first. */
	held(query?: Where & OfBoard<HeldQuery>): Pages<HeldItem> {
		return list(this.#http, 'held', `${this.#path}/held`, query ?? {}, placed);
	}

	/**
	 * Publishes what waits, 100 at most, each at the end of its room. Each is decided
	 * on its own, so look at the results: one that failed has an `error`.
	 */
	approve(items: HeldRef | readonly HeldRef[], options: CallOptions = {}): Promise<HeldResult[]> {
		return this.#decide('approve', items, options);
	}

	/** Erases what waits, 100 at most. `reason` is only in the staff log. */
	reject(items: HeldRef | readonly HeldRef[], options: CallOptions & { reason?: string } = {}): Promise<HeldResult[]> {
		return this.#decide('reject', items, options);
	}

	async #decide(
		what: 'approve' | 'reject',
		items: HeldRef | readonly HeldRef[],
		{ reason, signal }: CallOptions & { reason?: string },
	): Promise<HeldResult[]> {
		const ids = (Array.isArray(items) ? (items as readonly HeldRef[]) : [items as HeldRef]).map(idOf);
		const { results } = await this.#http.call<{ results: HeldResult[] }>({
			method: 'POST',
			path: `${this.#path}/held/${what}`,
			body: { ids, reason },
			signal,
		});
		return results.map((r) => (r.event ? { ...r, event: eventOf(r.event) } : r));
	}

	/**
	 * The events with open reports, the last to be reported for the first time first.
	 * `room.dismiss()` and `room.redact()` resolve them.
	 */
	reports(query?: Where & OfBoard<ReportsQuery>): Pages<ReportedEvent> {
		return list(this.#http, 'reports', `${this.#path}/reports`, query ?? {}, placed);
	}

	/** Role `admin`. All of the tenant's webhooks, or those made for the board alone. */
	async webhooks({ signal }: CallOptions = {}): Promise<Webhook[]> {
		return (await this.#http.call<{ webhooks: Webhook[] }>({ path: `${this.#path}/webhooks`, signal })).webhooks;
	}

	/** Role `admin`. Adds a webhook, 20 for the tenant at most. Its `secret` is never told again. */
	addWebhook(input: Where & OfBoard<WebhookInput>, { signal }: CallOptions = {}): Promise<Webhook & { readonly secret: string }> {
		return this.#http.call({ method: 'POST', path: `${this.#path}/webhooks`, body: input, signal });
	}

	/** Role `admin`. Changes a webhook; `{ disabled: false }` turns one on again. */
	setWebhook(webhook: number | Webhook, patch: WebhookPatch, { signal }: CallOptions = {}): Promise<Webhook> {
		return this.#http.call({ method: 'PATCH', path: this.#webhook(webhook), body: patch, signal });
	}

	/** Role `admin`. */
	async deleteWebhook(webhook: number | Webhook, { signal }: CallOptions = {}): Promise<void> {
		await this.#http.call({ method: 'DELETE', path: this.#webhook(webhook), signal });
	}

	/** Role `admin`. Sends a `webhook.test` now, and says how it went. */
	testWebhook(webhook: number | Webhook, { signal }: CallOptions = {}): Promise<Delivery> {
		return this.#http.call({ method: 'POST', path: `${this.#webhook(webhook)}/test`, signal });
	}

	/** Role `admin`. The deliveries of the last day, the latest first. */
	deliveries(webhook: number | Webhook, query: ListQuery = {}): Pages<Delivery> {
		return list(this.#http, 'deliveries', `${this.#webhook(webhook)}/deliveries`, query);
	}

	#webhook(webhook: number | Webhook): string {
		return `${this.#path}/webhooks/${segment(typeof webhook === 'number' ? webhook : webhook.id)}`;
	}

	#restrict(kind: Ban['kind'], { expiresAt, ...input }: OfBoard<BanInput>, { signal }: CallOptions): Promise<Ban> {
		const expires_at = expiresAt instanceof Date ? expiresAt.toISOString() : expiresAt;
		return this.#http.call({ method: 'POST', path: `${this.#path}/bans`, body: { ...input, kind, expires_at }, signal });
	}
}

/** One tenant: its people, what staff did, and all of its boards at once. A credential of some boards alone is refused all of it, with `forbidden`. */
export class TenantAdmin extends ScopeAdmin<{ board?: string }, { board: string }, AdminParticipant> {
	readonly id: string;
	readonly #http: Http;
	readonly #path: string;

	/** @internal */
	constructor(id: string, http: Http) {
		const path = `/tenants/${segment(id)}`;
		super(path, http);
		this.id = id;
		this.#http = http;
		this.#path = path;
	}

	/** Those who ever wrote. */
	participants(query: ParticipantsQuery = {}): Pages<AdminParticipant> {
		return list(this.#http, 'participants', `${this.#path}/participants`, query);
	}

	/**
	 * Role `admin`. Everything there is about a participant, line by line, for one who
	 * asks for it. It throws at the end when it is not whole: ask for it again then. The
	 * files of messages have links that expire, so fetch them soon.
	 */
	exportParticipant(who: ParticipantRef, options: CallOptions = {}): AsyncGenerator<ExportLine, void, undefined> {
		return this.#export(`${this.#path}/participants/${refOf(who)}/export`, options);
	}

	/** Role `admin`. The rooms, events, participants, bans and grants of the tenant, line by line, as {@link exportParticipant}. */
	export(options: CallOptions = {}): AsyncGenerator<ExportLine, void, undefined> {
		return this.#export(`${this.#path}/export`, options);
	}

	/**
	 * Role `admin`. The bytes of an export as they come, of a participant or without one of
	 * the tenant: to keep it the way the protocol has it. Nothing looks whether it is whole,
	 * which it is when its last line has the `kind` `end`.
	 */
	exportBytes({ participant, signal }: CallOptions & { participant?: ParticipantRef } = {}): AsyncGenerator<Uint8Array<ArrayBuffer>, void, undefined> {
		const of = participant === undefined ? '' : `/participants/${refOf(participant)}`;
		return this.#http.bytes({ path: `${this.#path}${of}/export`, signal });
	}

	async *#export(path: string, { signal }: CallOptions): AsyncGenerator<ExportLine, void, undefined> {
		let whole = false;
		for await (const line of this.#http.lines<ExportLine>({ path, signal })) {
			whole = line.kind === 'end';
			yield line.kind === 'event' || line.kind === 'held' ? placed(line) : line;
		}
		if (!whole) throw new FluxAdminError('unavailable', 'the export broke off: ask for it again');
	}

	/**
	 * Role `admin`. Erases all that a participant wrote and what is known of them, for
	 * good, and resolves to how many events that were. It asks again until all is done, so
	 * it goes on for as long as they write: ban them first if they are not to. Bans and
	 * roles stay, and so does what others wrote about them. After a failure call it again.
	 */
	async eraseParticipant(who: ParticipantRef, { signal, onProgress }: ProgressOptions<{ events: number }> = {}): Promise<{ events: number }> {
		const path = `${this.#path}/participants/${refOf(who)}/erase`;
		for (let events = 0; ; ) {
			const w = await this.#http.call<{ done: boolean; events: number }>({ method: 'POST', path, signal, timeout: LONG_MS });
			events += w.events;
			onProgress?.({ events });
			if (w.done) return { events };
		}
	}

	/**
	 * Removes what a participant wrote, on one board or all, as a moderator would one by one, and resolves
	 * to how many events that were. It asks again until all is done. Unlike an erasure it leaves
	 * who they are. After a failure call it again, without the `ban` if that is there.
	 */
	async purgeParticipant(who: ParticipantRef, { board, since, reason, ban, signal, onProgress }: PurgeOptions = {}): Promise<{ events: number; ban: Ban | null }> {
		const time = (t: Date | string | undefined) => (t instanceof Date ? t.toISOString() : t);
		const path = `${this.#path}/participants/${refOf(who)}/purge`;
		const body = { board, since: time(since), reason };
		const first = ban && { ban: { kind: ban.kind ?? 'ban', board: ban.board, room: ban.room, reason: ban.reason, expires_at: time(ban.expiresAt) } };
		let banned: Ban | null = null;
		for (let events = 0, again = false; ; again = true) {
			const w = await this.#http.call<{ done: boolean; events: number; ban: Ban | null }>({
				method: 'POST',
				path,
				body: again ? body : { ...body, ...first },
				signal,
				timeout: LONG_MS,
			});
			banned ??= w.ban;
			events += w.events;
			onProgress?.({ events });
			if (w.done) return { events, ban: banned };
		}
	}

	/**
	 * Operator only. Removes EVERYTHING that is stored for the tenant, for good, and asks
	 * again until all is done. `tenant` is its id once more. Close the tenant first, or its
	 * visitors go on writing.
	 */
	async purge(tenant: string, { signal, onProgress }: ProgressOptions<Purged> = {}): Promise<Purged> {
		if (tenant !== this.id) throw new FluxAdminError('invalid', 'the id is of another tenant');
		for (let rooms = 0, events = 0; ; ) {
			const w = await this.#http.call<Purged & { done: boolean }>({
				method: 'DELETE',
				path: `${this.#path}/data`,
				body: { tenant },
				signal,
				timeout: LONG_MS,
			});
			rooms += w.rooms;
			events += w.events;
			onProgress?.({ rooms, events, files: w.files });
			if (w.done) return { rooms, events, files: w.files };
		}
	}

	/** What is stored, and what was written by day. */
	async usage(query: UsageQuery = {}): Promise<TenantUsage> {
		const u = await this.#http.call<TenantUsage>({ path: `${this.#path}/usage`, query: days(query), signal: query.signal });
		return { ...u, boards: u.boards ?? [] };
	}

	/** Messages, people and moderation by day, about a minute behind. */
	analytics(query: UsageQuery = {}): Promise<Analytics> {
		return this.#http.call({ path: `${this.#path}/analytics`, query: days(query), signal: query.signal });
	}

	/** The rooms with the most messages. */
	busiestRooms(query: TopQuery = {}): Promise<BusyRooms> {
		return this.#http.call({ path: `${this.#path}/analytics/rooms`, query: { ...days(query), limit: query.limit }, signal: query.signal });
	}

	/** The users of the site who wrote the most messages. */
	busiestWriters(query: TopQuery = {}): Promise<BusyWriters> {
		return this.#http.call({ path: `${this.#path}/analytics/writers`, query: { ...days(query), limit: query.limit }, signal: query.signal });
	}

	/** The emoji that all boards of the tenant have, without a `url`: that is in the lists of boards. */
	async emoji({ signal }: CallOptions = {}): Promise<Emoji[]> {
		return (await this.#http.call<{ emoji: Emoji[] }>({ path: `${this.#path}/emoji`, signal })).emoji;
	}

	/**
	 * Adds an emoji for all boards, or gives the one of the name another image: a PNG, JPEG, GIF or
	 * WebP of 256 KiB and 1024 pixels a side at most. `name` is 2 to 32 of `a-z`, `0-9` and `_`.
	 * `too_large` past 200 of them, `forbidden` when the server keeps no files.
	 */
	setEmoji(name: string, image: Blob | Uint8Array<ArrayBuffer>, { signal }: CallOptions = {}): Promise<Emoji> {
		return this.#http.call({ method: 'PUT', path: `${this.#path}/emoji/${segment(name)}`, file: image, signal, timeout: DELETE_TIMEOUT_MS });
	}

	/** Reactions with it stay, and show as its name. */
	async deleteEmoji(name: string, { signal }: CallOptions = {}): Promise<void> {
		await this.#http.call({ method: 'DELETE', path: `${this.#path}/emoji/${segment(name)}`, signal });
	}

	/** Role `admin`. Every change that staff made, the latest first. */
	log(query: ListQuery = {}): Pages<LogEntry> {
		return list(this.#http, 'log', `${this.#path}/log`, query);
	}
}

/**
 * One board. All of it is there for a credential of some boards alone. Its bans and roles are
 * those of the board and its rooms, and its webhooks those made for it: what is of the whole
 * tenant is not among them, though it holds here too.
 */
export class BoardAdmin extends ScopeAdmin<unknown, unknown, BoardParticipant> {
	readonly id: string;
	readonly #http: Http;
	readonly #path: string;

	/** @internal */
	constructor(id: string, http: Http) {
		const path = `/boards/${segment(id)}`;
		super(path, http);
		this.id = id;
		this.#http = http;
		this.#path = path;
	}

	/** The rooms that were written to or set up. */
	rooms(query: RoomsQuery = {}): Pages<AdminRoom> {
		return list(this.#http, 'rooms', `${this.#path}/rooms`, query);
	}

	/** What the board does against abuse. */
	async guard({ signal }: CallOptions = {}): Promise<BoardGuard> {
		return guardOf(await this.#http.call({ path: `${this.#path}/guard`, signal }));
	}

	/** Role `admin`. Changes that, for good or until it is changed again. */
	async setGuard(patch: GuardPatch, { signal }: CallOptions = {}): Promise<BoardGuard> {
		return guardOf(await this.#http.call({ method: 'PATCH', path: `${this.#path}/guard`, body: wire(patch), signal }));
	}

	/** The blocklist. */
	async filters({ signal }: CallOptions = {}): Promise<Filter[]> {
		return (await this.#http.call<{ filters: Filter[] }>({ path: `${this.#path}/filters`, signal })).filters;
	}

	/** Adds to the blocklist. A pattern that is there already gets the new action. */
	async addFilters(patterns: string | readonly string[], action: FilterAction, { signal }: CallOptions = {}): Promise<Filter[]> {
		const body = { patterns: typeof patterns === 'string' ? [patterns] : patterns, action };
		return (await this.#http.call<{ filters: Filter[] }>({ method: 'POST', path: `${this.#path}/filters`, body, signal })).filters;
	}

	async deleteFilter(filter: number | Filter, { signal }: CallOptions = {}): Promise<void> {
		const id = typeof filter === 'number' ? filter : filter.id;
		await this.#http.call({ method: 'DELETE', path: `${this.#path}/filters/${segment(id)}`, signal });
	}

	/** The emoji of the board, and those of the tenant after them, which are `shared`. */
	async emoji({ signal }: CallOptions = {}): Promise<Emoji[]> {
		return (await this.#http.call<{ emoji: Emoji[] }>({ path: `${this.#path}/emoji`, signal })).emoji;
	}

	/**
	 * Adds an emoji for this board, or gives the one of the name another image: a PNG, JPEG, GIF or
	 * WebP of 256 KiB and 1024 pixels a side at most. `name` is 2 to 32 of `a-z`, `0-9` and `_`.
	 * `too_large` past 200 of them, `forbidden` when the server keeps no files.
	 */
	setEmoji(name: string, image: Blob | Uint8Array<ArrayBuffer>, { signal }: CallOptions = {}): Promise<Emoji> {
		return this.#http.call({ method: 'PUT', path: `${this.#path}/emoji/${segment(name)}`, file: image, signal, timeout: DELETE_TIMEOUT_MS });
	}

	/** Reactions with it stay, and show as its name. */
	async deleteEmoji(name: string, { signal }: CallOptions = {}): Promise<void> {
		await this.#http.call({ method: 'DELETE', path: `${this.#path}/emoji/${segment(name)}`, signal });
	}

	/**
	 * Role `admin`. Finds or begins the conversation of these people, all of them.
	 * `forbidden` on a board that has none.
	 */
	openDirect(people: readonly ParticipantRef[], { signal }: CallOptions = {}): Promise<Conversation> {
		return this.#http.call({ method: 'POST', path: `${this.#path}/direct`, body: { people: people.map(wireRef) }, signal });
	}

	/** One room, by its name. Calls nobody by itself, and the room need not exist. */
	room(name: string): RoomAdmin {
		return new RoomAdmin(this.id, name, this.#http);
	}

	/** What is stored, and what was written by day. */
	usage(query: UsageQuery = {}): Promise<BoardUsage> {
		return this.#http.call({ path: `${this.#path}/usage`, query: days(query), signal: query.signal });
	}

	/** Messages, people and moderation by day, about a minute behind. */
	analytics(query: UsageQuery = {}): Promise<Analytics> {
		return this.#http.call({ path: `${this.#path}/analytics`, query: days(query), signal: query.signal });
	}

	/** The rooms with the most messages. */
	busiestRooms(query: TopQuery = {}): Promise<BusyRooms> {
		return this.#http.call({ path: `${this.#path}/analytics/rooms`, query: { ...days(query), limit: query.limit }, signal: query.signal });
	}

	/** The users of the site who wrote the most messages. */
	busiestWriters(query: TopQuery = {}): Promise<BusyWriters> {
		return this.#http.call({ path: `${this.#path}/analytics/writers`, query: { ...days(query), limit: query.limit }, signal: query.signal });
	}
}

/** One room of a board. */
export class RoomAdmin {
	readonly board: string;
	readonly name: string;
	readonly #http: Http;
	readonly #path: string;

	/** @internal */
	constructor(board: string, name: string, http: Http) {
		this.board = board;
		this.name = name;
		this.#http = http;
		this.#path = `/boards/${segment(board)}/rooms/${segment(name)}`;
	}

	/** The room with its pins; `not_found` when nobody wrote to it or set it up. */
	async get({ signal }: CallOptions = {}): Promise<AdminRoomDetails> {
		const room = await this.#http.call<AdminRoomDetails>({ path: this.#path, signal });
		return { ...room, pins: (room.pins ?? []).map(eventOf) };
	}

	/**
	 * Changes the room, and makes it when there is none, so that it can be set up
	 * before anybody writes. `write`, `react` and `moderation` take the role `admin`.
	 */
	set(patch: RoomPatch, { signal }: CallOptions = {}): Promise<AdminRoom> {
		return this.#http.call({ method: 'PATCH', path: this.#path, body: wire(patch), signal });
	}

	/** Has the room take nothing but redactions. It can still be read. */
	close(options: CallOptions = {}): Promise<AdminRoom> {
		return this.set({ closed: true }, options);
	}

	reopen(options: CallOptions = {}): Promise<AdminRoom> {
		return this.set({ closed: false }, options);
	}

	/**
	 * Role `admin`. Removes the room with its events and what was set for it, for
	 * good. Whoever writes to it again starts it over.
	 */
	async delete({ signal }: CallOptions = {}): Promise<void> {
		await this.#http.call({ method: 'DELETE', path: this.#path, signal, timeout: DELETE_TIMEOUT_MS });
	}

	/** Who has the room open now, whatever `presence.list` of the board says: also those who hide, and anonymous ones. It is nowhere kept. */
	presence({ signal }: CallOptions = {}): Promise<RoomPresence> {
		return this.#http.call({ path: `${this.#path}/presence`, signal });
	}

	/** Who is in the room, by id. Those whom a user token lets in are not. */
	members(query: ListQuery = {}): Pages<RoomMember> {
		return list(this.#http, 'members', `${this.#path}/members`, query);
	}

	/**
	 * Role `admin`. Adds people to the room and takes others out. In a room that is `open` it
	 * means nothing until its `access` changes.
	 */
	setMembers({ add, remove, role }: MemberChange, { signal }: CallOptions = {}): Promise<MembersChanged> {
		const body = { add: add?.map(wireRef), remove: remove?.map(wireRef), role };
		return this.#http.call({ method: 'POST', path: `${this.#path}/members`, body, signal });
	}

	/** The messages with their summaries, as readers see them. Of a conversation it is in the staff log that you looked. */
	messages({ signal, cursor, ...query }: MessagesQuery = {}): Pages<AdminEvent, EventsPage<AdminEvent>> {
		return new Pages((cursor) => this.#events({ ...query, view: 'messages', cursor }, signal), cursor);
	}

	async #events(query: Query, signal: AbortSignal | undefined): Promise<EventsPage<AdminEvent>> {
		const { events, next, onlyReported = false } = await this.#http.call<{ events: AdminEvent[]; next?: string; onlyReported?: boolean }>({
			path: `${this.#path}/events`,
			query,
			signal,
		});
		return { items: events.map(eventOf), next: next || null, onlyReported };
	}

	/**
	 * The log: every event, relations included. A `cursor` goes on in the direction
	 * that `after` or `before` gives, which has to be there as it was. For the newest
	 * first, give a `before` past the head, such as `Number.MAX_SAFE_INTEGER`.
	 */
	events({ after, before, limit = 50, cursor, signal }: EventsQuery = {}): Pages<AdminEvent, EventsPage<AdminEvent>> {
		if (after !== undefined && before !== undefined) throw new FluxAdminError('invalid', 'after or before, not both');
		// The server cuts longer pages, and a page that is not full means the end.
		const size = Math.min(limit, 200);
		const [way, start] = before === undefined ? ['after', after ?? 0] : ['before', before];
		const read = async (at: string | undefined): Promise<EventsPage<AdminEvent>> => {
			const { items, onlyReported } = await this.#events({ view: 'log', [way]: at, limit: size }, signal);
			// Of what was reported there is one page, whatever its size.
			return { items, onlyReported, next: onlyReported || items.length < size ? null : String(items.at(-1)!.seq) };
		};
		return new Pages(read, cursor ?? String(start));
	}

	/**
	 * Role `admin`. Writes history after what is in the room, with the times and the
	 * authors it had: lines of an export, at most 1000 and 4 MiB a call, all of them or none.
	 * Nobody is told. What is there already is left alone, so a call can be made again.
	 */
	import(lines: string | readonly ImportLine[], { signal }: CallOptions = {}): Promise<Imported> {
		const text = typeof lines === 'string' ? lines : lines.map((l) => JSON.stringify(l)).join('\n');
		return this.#http.call({ method: 'POST', path: `${this.#path}/import`, lines: text, signal, timeout: DELETE_TIMEOUT_MS });
	}

	/**
	 * Redacts anybody's event. Readers see that staff did it; who it was and
	 * `reason` are in the staff log only. `already` when it is redacted.
	 */
	async redact(event: string | { readonly id: string }, { reason, signal }: CallOptions & { reason?: string } = {}): Promise<AdminEvent> {
		const id = typeof event === 'string' ? event : event.id;
		const { event: redaction } = await this.#http.call<{ event: AdminEvent }>({
			method: 'POST',
			path: `${this.#path}/events/${segment(id)}/redact`,
			body: { reason },
			signal,
		});
		return eventOf(redaction);
	}

	/**
	 * Role `admin`. Writes a message in the name of the site, past the policy, the rates, the
	 * blocklist and a closed room. For notices and bots; never from a page.
	 */
	async post({ replyTo, expiresIn, poll, ...message }: PostInput, { signal }: CallOptions = {}): Promise<{ readonly event: AdminEvent; readonly duplicate: boolean }> {
		const { closesIn, ...rules } = poll ?? {};
		const { event, duplicate } = await this.#http.call<{ event: AdminEvent; duplicate: boolean }>({
			method: 'POST',
			path: `${this.#path}/messages`,
			body: { id: crypto.randomUUID(), ...message, reply_to: replyTo, expires_in: expiresIn, poll: poll && { ...rules, closes_in: closesIn } },
			signal,
		});
		return { event: eventOf(event), duplicate };
	}

	/** Takes the previews of links off a message, for good. */
	removePreviews(message: string | { readonly id: string }, options: CallOptions = {}): Promise<AdminEvent> {
		return this.#mark('remove_previews', message, options);
	}

	/** Ends a poll; `already` when it is closed. */
	closePoll(message: string | { readonly id: string }, options: CallOptions = {}): Promise<AdminEvent> {
		return this.#mark('close_poll', message, options);
	}

	/** Pins a message; the last pinned is the first. `already` when it is, and `too_large` when the room has 10. */
	pin(message: string | { readonly id: string }, options: CallOptions = {}): Promise<AdminEvent> {
		return this.#mark('pin', message, options);
	}

	/** Takes a pin away; `already` when there is none. */
	unpin(message: string | { readonly id: string }, options: CallOptions = {}): Promise<AdminEvent> {
		return this.#mark('unpin', message, options);
	}

	async #mark(what: 'pin' | 'unpin' | 'remove_previews' | 'close_poll', message: string | { readonly id: string }, { signal }: CallOptions): Promise<AdminEvent> {
		const id = typeof message === 'string' ? message : message.id;
		const path = `${this.#path}/events/${segment(id)}/${what}`;
		return eventOf((await this.#http.call<{ event: AdminEvent }>({ method: 'POST', path, signal })).event);
	}

	/**
	 * Says that nothing is wrong with a reported event, which shows it again when the
	 * reports hid it: the `m.release` then, and null otherwise.
	 */
	async dismiss(event: string | { readonly id: string }, { reason, signal }: CallOptions & { reason?: string } = {}): Promise<AdminEvent | null> {
		const id = typeof event === 'string' ? event : event.id;
		const { event: release } = await this.#http.call<{ event: AdminEvent | null }>({
			method: 'POST',
			path: `${this.#path}/events/${segment(id)}/dismiss`,
			body: { reason },
			signal,
		});
		return release && eventOf(release);
	}
}

/**
 * Makes a client of the administration API.
 *
 * ```ts
 * const admin = createFluxAdmin({ url: 'https://flux.example.com', token: process.env.FLUX_STAFF_TOKEN! });
 * await admin.board('blog').room('news').set({ write: 'writers' });
 * ```
 */
export function createFluxAdmin(options: AdminOptions): FluxAdmin {
	return new FluxAdmin(options);
}
