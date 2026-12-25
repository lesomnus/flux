import { FluxAdminError } from './errors.ts';
import { Http, type Query, segment } from './http.ts';
import { type Page, Pages } from './pages.ts';
import type {
	AdminEvent,
	AdminParticipant,
	AdminRoom,
	Ban,
	BanInput,
	BansQuery,
	BoardUsage,
	CallOptions,
	EventsQuery,
	Grant,
	GrantInput,
	GrantsQuery,
	ListQuery,
	LogEntry,
	Me,
	MessagesQuery,
	ParticipantDetails,
	ParticipantsQuery,
	PlacedEvent,
	RoomPatch,
	RoomsQuery,
	Stats,
	TenantTotals,
	TenantUsage,
	Usage,
	UsageQuery,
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
const eventOf = (e: AdminEvent): AdminEvent => ({ ...e, body: e.body ?? '', content: e.content ?? null, reactions: e.reactions ?? {} });
const placed = (p: PlacedEvent): PlacedEvent => ({ ...p, event: eventOf(p.event) });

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

	/** The people of a tenant. Calls nobody by itself. */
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

	/** Operator only: how the process that answers is doing. With several, any one of them does. */
	stats({ signal }: CallOptions = {}): Promise<Stats> {
		return this.#http.call({ path: '/stats', signal });
	}
}

/** The people of one tenant: roles, bans, and what staff did. */
export class TenantAdmin {
	readonly id: string;
	readonly #http: Http;
	readonly #path: string;

	/** @internal */
	constructor(id: string, http: Http) {
		this.id = id;
		this.#http = http;
		this.#path = `/tenants/${segment(id)}`;
	}

	/** The roles that staff granted, the latest first. */
	grants(query: GrantsQuery = {}): Pages<Grant> {
		return list(this.#http, 'grants', `${this.#path}/grants`, query);
	}

	/** Role `admin`. Gives a role; granting the same again keeps its `id`. It works in open sessions at once. */
	grant(input: GrantInput, { signal }: CallOptions = {}): Promise<Grant> {
		return this.#http.call({ method: 'POST', path: `${this.#path}/grants`, body: input, signal });
	}

	/** Role `admin`. Takes a granted role back. */
	async revoke(grant: number | Grant, { signal }: CallOptions = {}): Promise<void> {
		const id = typeof grant === 'number' ? grant : grant.id;
		await this.#http.call({ method: 'DELETE', path: `${this.#path}/grants/${segment(id)}`, signal });
	}

	/** The bans and mutes in force, the latest first. */
	bans(query: BansQuery = {}): Pages<Ban> {
		return list(this.#http, 'bans', `${this.#path}/bans`, query);
	}

	/**
	 * Refuses all that a participant sends, and their sessions and live updates.
	 * One for the same participant and scope replaces the one before.
	 */
	ban(input: BanInput, options: CallOptions = {}): Promise<Ban> {
		return this.#restrict('ban', input, options);
	}

	/** Refuses all that a participant sends; they go on reading. */
	mute(input: BanInput, options: CallOptions = {}): Promise<Ban> {
		return this.#restrict('mute', input, options);
	}

	/** Lifts a ban or a mute. */
	async unban(ban: number | Ban, { signal }: CallOptions = {}): Promise<void> {
		const id = typeof ban === 'number' ? ban : ban.id;
		await this.#http.call({ method: 'DELETE', path: `${this.#path}/bans/${segment(id)}`, signal });
	}

	/** Those who ever wrote. */
	participants(query: ParticipantsQuery = {}): Pages<AdminParticipant> {
		return list(this.#http, 'participants', `${this.#path}/participants`, query);
	}

	/** What is known of one of them. */
	async participant(id: string, { signal }: CallOptions = {}): Promise<ParticipantDetails> {
		const p = await this.#http.call<ParticipantDetails>({ path: `${this.#path}/participants/${segment(id)}`, signal });
		return { ...p, events: p.events.map(placed) };
	}

	/** What they wrote on every board, reactions aside, the latest first. */
	participantEvents(id: string, query: ListQuery = {}): Pages<PlacedEvent> {
		return list(this.#http, 'events', `${this.#path}/participants/${segment(id)}/events`, query, placed);
	}

	/** What is stored, and what was written by day. */
	async usage(query: UsageQuery = {}): Promise<TenantUsage> {
		const u = await this.#http.call<TenantUsage>({ path: `${this.#path}/usage`, query: days(query), signal: query.signal });
		return { ...u, boards: u.boards ?? [] };
	}

	/** Role `admin`. Every change that staff made, the latest first. */
	log(query: ListQuery = {}): Pages<LogEntry> {
		return list(this.#http, 'log', `${this.#path}/log`, query);
	}

	#restrict(kind: Ban['kind'], { expiresAt, ...input }: BanInput, { signal }: CallOptions): Promise<Ban> {
		const expires_at = expiresAt instanceof Date ? expiresAt.toISOString() : expiresAt;
		return this.#http.call({ method: 'POST', path: `${this.#path}/bans`, body: { ...input, kind, expires_at }, signal });
	}
}

/** One board. */
export class BoardAdmin {
	readonly id: string;
	readonly #http: Http;
	readonly #path: string;

	/** @internal */
	constructor(id: string, http: Http) {
		this.id = id;
		this.#http = http;
		this.#path = `/boards/${segment(id)}`;
	}

	/** The rooms that were written to or set up. */
	rooms(query: RoomsQuery = {}): Pages<AdminRoom> {
		return list(this.#http, 'rooms', `${this.#path}/rooms`, query);
	}

	/** One room, by its name. Calls nobody by itself, and the room need not exist. */
	room(name: string): RoomAdmin {
		return new RoomAdmin(this.id, name, this.#http);
	}

	/** What is stored, and what was written by day. */
	usage(query: UsageQuery = {}): Promise<BoardUsage> {
		return this.#http.call({ path: `${this.#path}/usage`, query: days(query), signal: query.signal });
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

	/** The room; `not_found` when nobody wrote to it or set it up. */
	get({ signal }: CallOptions = {}): Promise<AdminRoom> {
		return this.#http.call({ path: this.#path, signal });
	}

	/**
	 * Changes the room, and makes it when there is none, so that it can be set up
	 * before anybody writes. `write` and `react` take the role `admin`.
	 */
	set(patch: RoomPatch, { signal }: CallOptions = {}): Promise<AdminRoom> {
		return this.#http.call({ method: 'PATCH', path: this.#path, body: patch, signal });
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

	/** The messages with their summaries, as readers see them. */
	messages(query: MessagesQuery = {}): Pages<AdminEvent> {
		return list(this.#http, 'events', `${this.#path}/events`, { ...query, view: 'messages' } as MessagesQuery, eventOf);
	}

	/**
	 * The log: every event, relations included. A `cursor` goes on in the direction
	 * that `after` or `before` gives, which has to be there as it was. For the newest
	 * first, give a `before` past the head, such as `Number.MAX_SAFE_INTEGER`.
	 */
	events({ after, before, limit = 50, cursor, signal }: EventsQuery = {}): Pages<AdminEvent> {
		if (after !== undefined && before !== undefined) throw new FluxAdminError('invalid', 'after or before, not both');
		// The server cuts longer pages, and a page that is not full means the end.
		const size = Math.min(limit, 200);
		const [way, start] = before === undefined ? ['after', after ?? 0] : ['before', before];
		const read = async (at: string | undefined): Promise<Page<AdminEvent>> => {
			const { items } = await this.#http.page<AdminEvent>('events', {
				path: `${this.#path}/events`,
				query: { view: 'log', [way]: at, limit: size },
				signal,
			});
			return { items: items.map(eventOf), next: items.length < size ? null : String(items.at(-1)!.seq) };
		};
		return new Pages(read, cursor ?? String(start));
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
