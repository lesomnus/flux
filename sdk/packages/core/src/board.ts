import type { Api } from './api.ts';
import { CountList, Counter } from './counts.ts';
import { MentionList, type MentionListOptions } from './mention-list.ts';
import type { Activity, Store } from './store.ts';
import type { Happening, ItemPage, Paged, PagedHost, PagedOptions } from './paged.ts';
import { type Blocks, MemberList, type MemberRole, readMembers } from './people.ts';
import { RoomList, type RoomListOptions } from './room-list.ts';
import { SearchList, type SearchOptions, type SearchPage, type SearchQuery } from './search.ts';
import {
	decodeEvent,
	factsOf,
	type FluxEvent,
	type Mention,
	messagesBy,
	type Policy,
	type RoomChange,
	type RoomListing,
	type WireEvent,
	type WireFacts,
} from './types.ts';

/** What a page of a board's list is asked with. */
export interface PageQuery {
	/** `next` of the page before. */
	cursor?: string;
	/** 50 by default, 200 at most. */
	limit?: number;
	signal?: AbortSignal;
}

/** What `flux.rooms()` takes. A cursor is good only for the `mine` and `order` it came from. */
export interface RoomsQuery extends PageQuery {
	/** Only the rooms the visitor is in: those it wrote a message in or has a read position in. */
	mine?: boolean;
	/** `recent`, the default, has the last active first. */
	order?: 'recent' | 'name';
	/** Only conversations, or with false only what is none. */
	direct?: boolean;
}

/** What `flux.unread()` takes. */
export interface UnreadQuery extends PageQuery {
	/** Only conversations, or with false only what is none. */
	direct?: boolean;
}

/** One page of rooms. */
export interface RoomPage {
	readonly rooms: readonly RoomListing[];
	/** Pass it as `cursor` to read on; null on the last page. */
	readonly next: string | null;
}

/** One page of mentions. */
export interface MentionPage {
	/** The newest first. */
	readonly mentions: readonly Mention[];
	/** Pass it as `cursor` to read on; null on the last page. */
	readonly next: string | null;
}

interface WireListing extends WireFacts {
	room: string;
	messages: number;
	head_seq: number;
	last_activity: string | null;
	write: Policy;
	react: Policy;
	closed: boolean;
	can_write: boolean;
	can_react: boolean;
	read_seq: number | null;
	unread: number | null;
}

/** How long what was heard is kept, for reads that take long, and how much of it. */
const KEEP_MS = 60_000;
const KEEP = 1_000;
const UNREAD_POLL_MS = 30_000;

/** @internal What a client knows of its board as a whole, and hears of any room of it. */
export class BoardReads {
	readonly counter: Counter;
	readonly #api: Api;
	readonly #path: string;
	readonly #lists = new Set<Paged<any, any>>();
	readonly #listeners = new Set<(m: Mention) => void>();
	/** Events somebody was told of as mentions. */
	readonly #told = new Set<string>();
	/** Messages hidden by reports, which do not count already when they are redacted. */
	readonly #hidden = new Set<string>();
	readonly #activity: Store<Activity> | undefined;
	readonly #blocks: Blocks;
	#recent: Happening[] = [];

	constructor(api: Api, board: string, blocks: Blocks, activity?: Store<Activity>) {
		this.#blocks = blocks;
		this.#api = api;
		this.#activity = activity;
		this.#path = `/v1/boards/${encodeURIComponent(board)}`;
		this.counter = new Counter(api, `${this.#path}/counts`);
	}

	async rooms(which: 'all' | 'mine' | 'unread', q: RoomsQuery): Promise<ItemPage<RoomListing>> {
		const { answer, as } = await this.#api.get<{ rooms: WireListing[]; next?: string | null }>(
			which === 'unread' ? `${this.#path}/unread` : `${this.#path}/rooms`,
			{
				...(which === 'mine' ? { mine: 1 } : {}),
				...(which === 'unread' ? {} : { order: q.order ?? 'recent' }),
				...(q.direct === undefined ? {} : { direct: q.direct ? 1 : 0 }),
				cursor: q.cursor,
				limit: q.limit,
			},
			q.signal,
			{ mine: true, session: which !== 'all' },
		);
		const items = answer.rooms.map((w) => ({
			room: w.room,
			messages: w.messages,
			headSeq: w.head_seq,
			lastActivity: w.last_activity,
			write: w.write,
			react: w.react,
			closed: w.closed,
			canWrite: w.can_write,
			canReact: w.can_react,
			readSeq: w.read_seq,
			unread: w.unread,
			...factsOf(w),
		}));
		return { items, next: answer.next || null, as };
	}

	async mentions(q: PageQuery): Promise<ItemPage<Mention>> {
		const { answer, as } = await this.#api.get<{
			mentions: { room: string; read: boolean; event: WireEvent }[];
			next?: string | null;
		}>(`${this.#path}/mentions`, { cursor: q.cursor, limit: q.limit }, q.signal, { session: true });
		const items = answer.mentions.map((m) => ({ room: m.room, read: m.read, event: decodeEvent(m.event) }));
		return { items, next: answer.next || null, as };
	}

	/** Asking again rarely helps a search that took too long, so it is asked once. */
	async search(q: string, room: string | undefined, { signal, ...query }: SearchQuery): Promise<SearchPage> {
		const path =
			room === undefined ? `${this.#path}/search` : `${this.#path}/rooms/${encodeURIComponent(room)}/search`;
		const { answer } = await this.#api.get<{
			results: { room: string; event: WireEvent; matches?: [number, number][] | null }[];
			complete: boolean;
			next?: string | null;
		}>(path, { q, ...query }, signal, { tries: 1 });
		return {
			results: answer.results.map((r) => ({ room: r.room, event: decodeEvent(r.event), matches: r.matches ?? [] })),
			complete: answer.complete,
			next: answer.next || null,
		};
	}

	searchList(o: SearchOptions): SearchList {
		return new SearchList((q, query) => this.search(q, o.room, query), o);
	}

	roomList(which: 'all' | 'mine' | 'unread', o: RoomListOptions): RoomList {
		const { order = 'recent', direct } = o;
		const host = {
			...this.#host((q) => this.rooms(which, { ...q, order, ...(direct === undefined ? {} : { direct }) })),
			isMe: (id: string | undefined) => this.#api.sessions.isMe(id),
		};
		return new RoomList(host, which, which === 'unread' || (which === 'mine' && direct) ? { poll: UNREAD_POLL_MS, ...o } : o);
	}

	mentionList(o: MentionListOptions): MentionList {
		return new MentionList(this.#host((q) => this.mentions(q)), o);
	}

	memberList(room: string, o: PagedOptions): MemberList {
		const path = `${this.#path}/rooms/${encodeURIComponent(room)}`;
		return new MemberList(room, this.#host((q) => readMembers(this.#api, path, q)), o);
	}

	/** What a list in pages needs that is about one room. */
	pagedHost<T>(read: PagedHost<T>['read']): PagedHost<T> {
		return this.#host(read);
	}

	countList(names: readonly string[]): CountList {
		return new CountList(this.counter, names);
	}

	onMention(listener: (m: Mention) => void): () => void {
		const entry = (m: Mention) => listener(m);
		this.#listeners.add(entry);
		return () => void this.#listeners.delete(entry);
	}

	/** An event of any room, from the room itself or as a mention, possibly more than once. */
	heard(room: string, event: FluxEvent): void {
		if (event.type === 'm.hold' && event.target) this.#hidden.add(event.target);
		if (event.type === 'm.release' && event.target) this.#hidden.delete(event.target);
		const again = event.type === 'm.redaction' && event.target !== null && this.#hidden.has(event.target);
		const by = again ? 0 : messagesBy(event);
		this.counter.heard(room, event, by);
		this.#tell({ at: Date.now(), room, event, by });

		const me = this.#api.sessions.participant?.id;
		if (me === undefined || event.silent || !event.mentions.includes(me) || this.#told.has(event.id)) return;
		if (this.#blocks.has(event.sender?.id)) return;
		this.#told.add(event.id);
		if (this.#told.size > KEEP) this.#told.delete(this.#told.values().next().value!);
		const read = this.#recent.some((h) => h.room === room && 'read' in h && h.read >= event.seq);
		for (const fn of [...this.#listeners]) fn({ room, read, event });
	}

	/** The visitor's read position moved, here or elsewhere. It may be told late. */
	read(room: string, read: number): void {
		this.#tell({ at: Date.now(), room, read });
	}

	changed(room: string, change: RoomChange): void {
		if (change.deleted) this.#forget(room);
		this.#tell({ at: Date.now(), room, change });
	}

	/** The visitor is something else in a room, or with null out of it. */
	membership(room: string, role: MemberRole | null): void {
		if (role === null) this.#forget(room);
		this.#tell({ at: Date.now(), room, role });
	}

	/** This page changed who is in a room. */
	membersChanged(room: string): void {
		this.#tell({ at: Date.now(), room, members: true });
	}

	replaced(room: string): void {
		this.#forget(room);
		this.#tell({ at: Date.now(), room, replaced: true });
	}

	viewerChanged(): void {
		for (const list of [...this.#lists]) list.viewerChanged();
	}

	/** Something may have been missed. */
	reconnected(): void {
		for (const list of this.#lists) list.soon();
	}

	dispose(): void {
		for (const list of [...this.#lists]) list.dispose();
		this.#listeners.clear();
	}

	#host<T>(read: PagedHost<T>['read']): PagedHost<T> {
		return {
			read,
			me: () => this.#api.sessions.participant?.id ?? null,
			activity: this.#activity,
			since: (at) => this.#recent.filter((h) => h.at >= at),
			attach: (list) => {
				this.#lists.add(list);
				return () => void this.#lists.delete(list);
			},
		};
	}

	#tell(h: Happening): void {
		this.#recent.push(h);
		if (this.#recent.length > KEEP || h.at - this.#recent[0]!.at > KEEP_MS * 2) {
			this.#recent = this.#recent.slice(-KEEP / 2).filter((x) => h.at - x.at < KEEP_MS);
		}
		for (const list of [...this.#lists]) list.heard(h);
	}

	#forget(room: string): void {
		this.#recent = this.#recent.filter((h) => h.room !== room);
		this.counter.gone(room);
	}
}
