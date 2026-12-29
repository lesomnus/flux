import { asFluxError, FluxError, isFluxError } from './errors.ts';
import type { Answer, Api } from './api.ts';
import { checkCount, isSource, type LocalFile, Upload, UploadList, type UploadOptions } from './files.ts';
import { type Request, retrying } from './http.ts';
import { type InitialRoom, isFresh } from './initial.ts';
import { gone } from './changes.ts';
import { type ListHost, type ListOptions, MessageList, type Page } from './list.ts';
import { type Attached, heldBack, type Outgoing, outgoingView, restored, unsentOf } from './outbox.ts';
import type { Kept, Outbox } from './unsent.ts';
import type { Notifications } from './notifications.ts';
import { type Blocks, call, type MemberChange, type MemberList, type MemberPage, type MemberRole, nameOf, type PersonRef, readMembers } from './people.ts';
import type { PageQuery } from './board.ts';
import { type PresenceOptions, type PresenceSwitch, type Present, PresentList, type WirePresence } from './present.ts';
import type { ItemPage, PagedHost, PagedOptions } from './paged.ts';
import { type Reactor, ReactorList, type ReactorListOptions, reactorOf, type ReactorPage, type RelationPage, type RelationsQuery } from './reactors.ts';
import type { Remembered } from './remembered.ts';
import type { SearchPage, SearchQuery } from './search.ts';
import type { Sessions } from './session.ts';
import type { Connection, RoomSink, Wishes } from './socket.ts';
import { type Store, Value } from './store.ts';
import { Polls } from './polls.ts';
import { type RoomSnapshot, RoomState, stateOf } from './room-state.ts';
import { type LogPage, Timeline, type TimelineOptions } from './timeline.ts';
import {
	renderOf,
	decodeEvent,
	encodeDraft,
	type EventDraft,
	factsOf,
	type FileLimits,
	type FluxEvent,
	type Json,
	type Message,
	type MessageDraft,
	type Moderation,
	type MyVote,
	type Order,
	type Participant,
	type Policy,
	type Restriction,
	type RoomChange,
	type RoomCount,
	type RoomInfo,
	type Target,
	type WireRender,
	type WireEvent,
	type WireFacts,
	type WirePoll,
	veiled,
} from './types.ts';
import type { TypingSwitch } from './typing.ts';
import { Due } from './util.ts';
import { MessageWindow, type WindowOptions, type WindowTarget } from './window.ts';
import { uuidv7 } from './uuid.ts';

interface WireRoom extends WireFacts {
	head_seq: number;
	floor_seq: number;
	generation: string | null;
	write: Policy;
	react: Policy;
	moderation?: Moderation;
	closed: boolean;
	can_write: boolean;
	can_react: boolean;
	can_pin?: boolean;
	messages?: number;
	last_activity?: string | null;
	pins?: WireEvent[];
	read_seq?: number | null;
	refused?: Restriction | null;
	slow_mode?: number;
	slow_wait?: number;
	render?: WireRender | null;
	/** What a server from before v0.1.0 calls `render`. */
	content?: WireRender | null;
}

interface WirePage {
	events: WireEvent[];
	head_seq?: number;
	next?: string | null;
	generation?: string | null;
}

/** What a room's `messages()` takes. */
export interface MessagesQuery {
	/** `new` by default. */
	order?: Order;
	/** The root whose replies to read; without it, top-level messages. */
	thread?: string;
	/** `next` of the page before. */
	cursor?: string;
	/** 50 by default, 200 at most. */
	limit?: number;
	signal?: AbortSignal;
}

/** One page of messages. */
export interface MessagePage {
	readonly messages: readonly Message[];
	/** The room's newest seq when the page was read: the messages sum up every event until then. */
	readonly headSeq: number;
	/** Pass it as `cursor` to read on; null on the last page. */
	readonly next: string | null;
	/**
	 * Which life of the room it is of; another one than of the page before means that
	 * the room was deleted and began again, so begin again too. Null for a room that
	 * nobody wrote to.
	 */
	readonly generation: string | null;
}

/** What a room's `votes()` takes. */
export interface VotesQuery {
	/** `next` of the page before. */
	cursor?: string;
	/** 50 by default, 200 at most. */
	limit?: number;
	signal?: AbortSignal;
}

/** Who voted for what. */
export interface Vote {
	readonly participant: Participant;
	readonly options: readonly number[];
	readonly at: string;
}

/** One page of votes, the latest first. */
export interface VotePage {
	readonly votes: readonly Vote[];
	/** Pass it as `cursor` to read on; null on the last page. */
	readonly next: string | null;
}

/** What a room's `log()` takes: `after` or `before`, not both. Either is exclusive. */
export interface LogQuery {
	/** Read upwards from here. */
	after?: number;
	/** Read downwards from here. */
	before?: number;
	/** 50 by default, 200 at most. */
	limit?: number;
	signal?: AbortSignal;
}

/** What {@link Room.subscribe} takes. */
export interface SubscribeOptions {
	/** False where nothing shows who is typing. */
	typing?: boolean;
	/**
	 * `{ receive: false }` where nothing shows who is here, and `{ show: false }` to ask not to be listed in this
	 * room. One subscription that asks not to be is enough, for all of them.
	 */
	presence?: PresenceOptions;
}

/** A hold on a room's live updates. */
export interface Subscription {
	/**
	 * Resolves when the timeline has its first page and follows the room; rejects when it cannot, and with
	 * `closed` when this subscription is closed before that. Nobody has to look at it.
	 */
	readonly ready: Promise<void>;
	/** Lets go. The room stops being live when nobody holds it. */
	close(): void;
}

/** @internal What a room needs of its client. */
export interface RoomHost {
	board: string;
	api: Api;
	sessions: Sessions;
	socket: Connection;
	timeline: TimelineOptions;
	sendAttempts: number;
	retryDelay: number;
	/** An event of the room was heard, possibly more than once. */
	heard(room: string, event: FluxEvent): void;
	/** This client moved the read position. */
	read(room: string, seq: number): void;
	/** Staff changed the room. */
	changed(room: string, change: RoomChange): void;
	/** The room is in another life than before. */
	replaced(room: string): void;
	search(room: string, q: string, query: SearchQuery): Promise<SearchPage>;
	/** The room is followed from there on. */
	joined(room: string, seq: number): void;
	/** A server counted the room's messages already. */
	counted(count: RoomCount): void;
	notifications: Notifications;
	blocks: Blocks;
	unsent: Outbox;
	typing: TypingSwitch;
	presence: PresenceSwitch;
	/** The visitor is something else in the room, or with null out of it. */
	membership(room: string, role: MemberRole | null): void;
	/** This page changed who is in the room. */
	membersChanged(room: string): void;
	memberList(room: string, options: PagedOptions): MemberList;
	pagedHost<T>(read: PagedHost<T>['read']): PagedHost<T>;
	/** The lists that are remembered, of all rooms. */
	lists: Remembered;
}

/** The numbers are those of docs/protocol.md, and the others go by them. */
const TYPING_REPEAT_MS = 8_000;
const TYPING_EXPIRE_MS = 10_000;
/** How far `unreact` looks for a reaction it does not know the id of. */
const SCAN_PAGES = 10;
/** Over how long those who are in a new room spread their asking about it, in ms. */
const ASK_SPREAD_MS = 1_000;

/** Over how long the readers of a message that is shown again spread their reading it, in ms. */
const REVEAL_SPREAD_MS = 1_000;
/** Two reasons to look for held messages come at once: a timeline and a list. */
const HELD_GAP_MS = 1_000;

/** What shows messages of the room besides the timeline, and hears of all that happens in it. */
type Follower = Pick<
	MessageList | MessageWindow,
	'emptied' | 'expired' | 'find' | 'hears' | 'invalidate' | 'markMine' | 'polled' | 'receive' | 'replace' | 'restarted' | 'shut' | 'viewerChanged'
>;

const none: readonly Participant[] = [];

/**
 * One room of the board. Get it from `flux.room(name)`; making one costs nothing
 * and calls nobody, and the same name gives the same object.
 */
export class Room {
	readonly name: string;
	/** The room's messages as a store. It follows the room while {@link Room.subscribe} is held. */
	readonly timeline: Timeline;
	/**
	 * Who else is typing, as a hint: somebody who stopped is there for up to 10 seconds more. Filled while
	 * the room is subscribed, unless that or {@link Flux.typing} says otherwise.
	 */
	readonly typing: Store<readonly Participant[]>;
	/** About how many sockets are on the room; null when unknown. Filled while the room is subscribed. */
	readonly presence: Store<number | null>;
	/**
	 * Who is here, on a board whose `presence.list` is not `off`; null elsewhere, and whenever it is not known. "Here" is a
	 * page that has the room open, not somebody who looks at it. Filled while the room is subscribed,
	 * unless that or {@link Flux.presence} says otherwise. What changes comes at once; what a lost frame left wrong is
	 * put right every 2 minutes, while somebody listens to the store.
	 */
	readonly present: Store<Present | null>;

	/**
	 * What this visitor may do in the room. Filled by {@link Room.info}, and kept
	 * up to date from then on: when staff change a room that is subscribed, when a
	 * write is refused, and when the visitor becomes somebody else.
	 */
	readonly state: Store<RoomSnapshot>;
	/** Whole seconds until the visitor may write the next message here, counting down; 0 when they may. `state.wait` has why. */
	readonly wait: Store<number>;

	readonly #host: RoomHost;
	readonly #state: RoomState;
	readonly #path: string;
	readonly #outbox = new Map<string, Outgoing>();
	readonly #reactions = new Map<string, { target: string; key: string; sender: string | undefined }>();
	readonly #lists = new Set<Follower>();
	readonly #listeners = new Set<(e: FluxEvent) => void>();
	readonly #typing = new Value<readonly Participant[]>(none);
	readonly #presence = new Value<number | null>(null);
	readonly #typists = new Map<string, ReturnType<typeof setTimeout>>();
	#holds = 0;
	/** Whether the connection has the room; it lets go of it itself when refused. */
	#held = false;
	/** Whether it is for a ban that the connection does not have it; it is taken up when the ban is over. */
	#bannedOut = false;
	#tail: Promise<unknown> = Promise.resolve();
	#typingSent = 0;
	/** How many of the holds want to know who is typing. */
	#watching = 0;
	/** How many want to know who is here. */
	#seeing = 0;
	/** How many ask not to be listed. */
	#hiding = 0;
	/** The wishes that the server was last told. */
	#told = '';
	readonly #present: PresentList;
	#read = 0;
	#wasDown = false;
	/** Which life of the room is known: null before it exists, undefined when nobody said. */
	#generation: string | null | undefined;
	/** Counts the lives seen, so that a late answer about an earlier one is told apart. */
	#lives = 0;
	/** `#lives` when the subscription was asked for. */
	#subLife = 0;
	/** Bumped when the room is gone, and what waited in it with it. */
	#gone = 0;
	#heldAt = 0;
	/** Whether this room was shown, so that the visitor's held messages belong there. */
	#opened = false;
	/** Messages of this visitor that came into the log, and rejected ones it dropped. */
	readonly #settled = new Set<string>();
	/** For whom the messages were taken up that an earlier page did not send; null for nobody known. */
	#restored: string | null | undefined;
	/** Messages that were read before that, and need not be sent. */
	#landed: Set<string> | null = new Set();
	/** Who the visitor was when last told. */
	#viewer: string | undefined;
	readonly #revealing = new Set<string>();
	readonly #uploads = new Set<Upload>();
	readonly #links = new Map<string, Promise<string | null>>();
	#asking: ReturnType<typeof setTimeout> | true | undefined;
	readonly #polls: Polls;
	readonly #ending: Due;
	/** Why the room is not for the visitor, once somebody said so. */
	#out: FluxError | null = null;
	/** Bumped when the visitor may have been let in, so that an answer from before is told apart. */
	#joins = 0;
	/** Since when all that happens in the room is heard. */
	#since = Infinity;
	/** Messages of who is blocked, as they are shown. */
	readonly #veils = new WeakMap<Message, Message>();

	/** @internal */
	constructor(name: string, host: RoomHost) {
		this.name = name;
		this.#host = host;
		this.#viewer = host.sessions.participant?.id;
		this.#path = `/v1/boards/${encodeURIComponent(host.board)}/rooms/${encodeURIComponent(name)}`;
		this.typing = this.#typing;
		this.presence = this.#presence;
		this.present = this.#present = new PresentList(
			async () => (await this.#get<WirePresence>('/presence', {}, undefined, { fresh: true })).answer,
			host.blocks,
		);
		this.#state = new RoomState(host.sessions.state, host.sessions.serverNow, () => this.info(), (id) =>
			this.#find(id),
			this.#veil,
		);
		this.state = this.#state;
		this.wait = this.#state.left;
		this.#polls = new Polls({
			read: (id) => this.#pollOf(id),
			me: () => host.sessions.participant,
			isMe: (id) => host.sessions.isMe(id),
			serverNow: host.sessions.serverNow,
			changed: (id) => {
				this.timeline.touch(id);
				const view = this.#polls.view(id)!;
				for (const list of this.#lists) list.polled(id, view);
			},
		});
		this.#ending = new Due(host.sessions.serverNow, (id) => {
			this.#polls.heard({ type: 'm.redaction', target: id } as FluxEvent);
			this.timeline.touch(id);
			for (const list of this.#lists) list.expired(id);
			this.#state.invalidate();
		});
		this.timeline = new Timeline(
			{
				poll: (id) => this.#polls.view(id),
				over: (e) => this.#isOver(e),
				read: (q) => this.#stretch(q),
				closing: host.api.http.closing,
				me: () => host.sessions.participant,
				isMe: (id) => host.sessions.isMe(id),
				outbox: this.#outbox,
				applied: (e) => {
					this.#spread(e);
					for (const fn of [...this.#listeners]) fn(e);
				},
				// A list may have been read before the room was live, and knows what it has seen.
				loaded: (events, from) => {
					for (const e of events) for (const list of this.#lists) list.receive(e, () => this.#message(e));
					for (const list of this.#lists) list.hears(from);
					this.#since = Date.now();
					if (events.length > 0) host.joined(name, events.at(-1)!.seq);
				},
				reveal: (id, seq) => this.#reveal(id, seq),
				veil: this.#veil,
				restarted: () => {
					this.#generation = undefined;
					this.#lives++;
					this.#forget();
					this.#host.lists.drop(this.name);
					for (const list of this.#lists) list.restarted();
					host.replaced(name);
					this.#state.reread();
				},
			},
			host.timeline,
		);
	}

	// Reading.

	/** Reads where the room's log is and what this visitor may do. `state` shows it from then on. */
	async info(options: { signal?: AbortSignal } = {}): Promise<RoomInfo> {
		const done = this.#state.reading();
		const life = this.#lives;
		const { answer: w, shared } = await this.#get<WireRoom>('', {}, options.signal, { mine: true }).catch((e: unknown) => {
			done(asFluxError(e));
			throw e;
		});
		this.#heard(w.generation, w.head_seq, life, shared);
		const info = this.#infoOf(w);
		// There is no read position without a participant.
		done(info, w.read_seq == null ? null : (this.#host.sessions.participant?.id ?? null));
		if (this.#bannedOut && !info.refused) this.#acquire();
		if (info.access === 'members') this.#host.blocks.load().catch(() => {});
		return info;
	}

	/**
	 * Reads one page of messages with their summaries: top-level ones, or the
	 * replies of `thread`. Plain HTTP; no socket is opened. {@link Room.list} does
	 * the paging for you.
	 */
	async messages(query: MessagesQuery = {}): Promise<MessagePage> {
		const { signal, ...q } = query;
		const life = this.#lives;
		const { answer: w, shared, as } = await this.#get<WirePage>(
			'/events',
			{ view: 'messages', order: 'new', ...q },
			signal,
		);
		this.#heard(w.generation, w.head_seq, life, shared);
		for (const e of w.events) for (const [key, id] of Object.entries(e.my_reactions ?? {})) this.#noteMine(id, e.id, key, as ?? undefined);
		// It may come when the visitor is somebody else already, whose votes these are not.
		const own = !shared && as === (this.#host.sessions.participant?.id ?? null);
		if (!own) for (const e of w.events) delete e.my_vote;
		return this.#pageOf(w, own);
	}

	#infoOf(w: WireRoom): RoomInfo {
		return {
			headSeq: w.head_seq,
			floorSeq: w.floor_seq,
			write: w.write,
			react: w.react,
			moderation: w.moderation ?? 'none',
			closed: w.closed,
			canWrite: w.can_write,
			canReact: w.can_react,
			canPin: w.can_pin ?? false,
			messages: w.messages ?? 0,
			lastActivity: w.last_activity ?? null,
			pins: (w.pins ?? []).map((e) => this.#message(decodeEvent(e))),
			readSeq: w.read_seq ?? 0,
			refused: w.refused ?? null,
			slowMode: w.slow_mode ?? 0,
			slowWait: w.slow_wait ?? 0,
			...factsOf(w),
			render: renderOf(w),
		};
	}

	/** With `whole` it says what the visitor has on the messages. */
	#pageOf(w: WirePage, whole: boolean): MessagePage {
		const events = w.events.map(decodeEvent);
		for (const e of events) this.#seen(e, w.head_seq ?? e.seq, whole);
		return {
			messages: events.map((e) => this.#message(e)),
			headSeq: w.head_seq ?? 0,
			next: w.next || null,
			generation: w.generation ?? null,
		};
	}

	/**
	 * Has `state` and the counts begin with what a server read, unless they know something.
	 * Returns whether that will do: when it is false, read `info()` as if there were none.
	 */
	prime(initial: InitialRoom): boolean {
		if (!this.#isOfThis(initial)) return false;
		const w = initial.info as WireRoom;
		this.#state.prime(this.#infoOf(w));
		this.#host.counted({ room: this.name, messages: w.messages ?? 0, headSeq: w.head_seq, lastActivity: w.last_activity ?? null });
		return this.#host.api.bare && isFresh(initial);
	}

	#isOfThis(initial: InitialRoom | undefined): initial is InitialRoom {
		return initial?.room === this.name && initial.board === this.#host.board;
	}

	/** What `state` says of it for somebody who is not known, for a server that renders. It changes nothing. */
	preview(initial: InitialRoom): RoomSnapshot {
		return stateOf(this.#infoOf(initial.info as WireRoom));
	}

	/**
	 * Reads the raw log, relations included: ascending after `after`, or
	 * descending before `before`; from the oldest event with neither.
	 */
	async log(query: LogQuery = {}): Promise<FluxEvent[]> {
		return (await this.#log(query, false)).events;
	}

	/**
	 * A self-paging list for the comments path. Nothing is read before its `load()`. The same options give
	 * the same list for as long as it is remembered, unless `remember` is false.
	 */
	list(options: ListOptions = {}): MessageList {
		const host: ListHost = {
			read: async (o) => {
				const page = (await this.messages(o)) as Page;
				if (o.cursor === undefined && o.thread === undefined) this.#open();
				return page;
			},
			reveal: (id, seq) => this.#reveal(id, seq),
			me: () => this.#host.sessions.participant,
			isMe: (id) => this.#host.sessions.isMe(id),
			outbox: this.#outbox,
			reactionOf: (id) => this.#reactions.get(id),
			veil: this.#veil,
			attach: this.#tells,
			from: () => this.timeline.from,
			live: () => this.timeline.live,
		};
		const { initial, order = 'new', thread = null, limit = 50, hold = false, remember = true } = options;
		// Replies are read in the order they came.
		const page =
			!this.#isOfThis(initial) || order !== (thread === null ? initial.order : 'old') ? undefined : thread === null ? initial.page : initial.threads[thread];
		const make = () => {
			if (!page) return new MessageList(host, options);
			const fresh = this.#host.api.bare && isFresh(initial!);
			return new MessageList(host, options, { page: this.#pageOf(page as WirePage, false) as Page, fresh });
		};
		return remember ? this.#host.lists.get(this.name, ['messages', order, thread, limit, hold], make, page && initial!.at) : make();
	}

	/**
	 * The messages around one of them, such as one that a search found, without all that came since. Nothing is
	 * read before its `load()`. Each call makes a window of its own, and none is remembered.
	 */
	around(target: WindowTarget, options: WindowOptions = {}): MessageWindow {
		const { sessions } = this.#host;
		return new MessageWindow(
			{
				read: async (q) => {
					const page = await this.#stretch(q);
					// Whom the visitor blocks is to be known.
					if (!this.#opened) this.#open();
					return page;
				},
				message: (e) => this.#message(e),
				me: () => sessions.participant,
				isMe: (id) => sessions.isMe(id),
				reactionOf: (id) => this.#reactions.get(id),
				reveal: (id, seq) => this.#reveal(id, seq),
				veil: this.#veil,
				attach: this.#tells,
			},
			target,
			options,
		);
	}

	/**
	 * Reads what this participant sent here and staff have not let through: messages
	 * that wait (`held`) and, for up to 30 days, those they `rejected`; the oldest
	 * first, 50 at most. The timeline and lists show them as well. That is read when
	 * the room is opened and after each reconnect; nobody tells of a rejection.
	 */
	async held(options: { signal?: AbortSignal } = {}): Promise<Message[]> {
		const began = Date.now();
		const gone = this.#gone;
		const { answer, as } = await this.#get<{ events: WireEvent[] }>('/held', {}, options.signal, { session: true });
		const me = this.#host.sessions.participant;
		// Edits and events of the site's own wait there too.
		const messages = answer.events
			.map((e) => heldBack(decodeEvent(e), began))
			.filter((o) => o.draft.type === 'm.message')
			.reverse();
		if (gone === this.#gone && as === me?.id) this.#tookHeld(messages, began);
		return messages.map((o) => outgoingView(o, me));
	}

	/** Reads one page of what is found in this room: see `flux.search()`. */
	search(q: string, query: SearchQuery = {}): Promise<SearchPage> {
		return this.#host.search(this.name, q, query);
	}

	// Writing.

	/**
	 * Sends a message. It shows at once in the timeline and in lists as
	 * `pending`, and resolves to the stored event. When the SDK gives up it
	 * rejects and the message stays there as `failed`, for {@link Room.retry} or
	 * {@link Room.discard}. Where staff look at messages first, the event may be
	 * `held` and have the seq 0; it shows as `held` until they do, and to nobody else.
	 *
	 * One with `files` goes out when all of them are uploaded, so what is sent
	 * meanwhile comes before it. What goes out is kept in the client's `outbox` until the server has it, and
	 * is sent by the next page when this one is left before.
	 */
	send(message: MessageDraft | string): Promise<FluxEvent> {
		const draft = typeof message === 'string' ? { body: message } : message;
		const o: Outgoing = {
			id: uuidv7(),
			draft: { ...draft, type: 'm.message', files: draft.files?.map((f) => (isSource(f) ? this.upload(f) : f)) },
			ts: new Date().toISOString(),
			status: 'pending',
			event: null,
			error: null,
			view: null,
		};
		this.#typingSent = 0; // the message ends it for the others, and the next one begins it anew
		this.#keep(o);
		return this.#dispatch(o);
	}

	/** Sends a failed message again, with the id it had, so it cannot end up there twice. Files that failed are uploaded again. */
	retry(id: string): Promise<FluxEvent> {
		const o = this.#outbox.get(id);
		if (!o || o.status !== 'failed') {
			return Promise.reject(new FluxError('not_found', 'no failed message has this id'));
		}
		this.#progress(o, 'pending', null);
		this.#keep(o);
		return this.#dispatch(o);
	}

	/**
	 * Drops a failed or a rejected message from the timeline, or one whose files are
	 * still being uploaded, which cancels them; `send` rejects with `aborted` then. When it failed for want of an
	 * answer the server may have it after all; it shows again then.
	 */
	discard(id: string): void {
		const o = this.#outbox.get(id);
		const status = o?.status;
		if (status !== 'failed' && status !== 'rejected' && !o?.uploading) return;
		for (const u of uploadsOf(o)) u.cancel();
		if (status === 'rejected') this.#settled.add(id);
		this.#unkeep(id);
		this.#outbox.delete(id);
		this.#changed();
	}

	/**
	 * Uploads a file, for `send({ files })` to carry. It starts at once and gives a
	 * handle, which is a store of how far it is; `done` on it is a promise. What the
	 * board does not take fails before anything is sent, with `forbidden`,
	 * `too_large` or `invalid` and a `reason`.
	 */
	upload(file: Blob | LocalFile, options?: UploadOptions): Upload {
		const { api } = this.#host;
		const upload = new Upload({ path: this.#path, api, limits: () => this.#limits() }, file, options);
		this.#uploads.add(upload);
		const over = () => void this.#uploads.delete(upload);
		upload.done.then(over, over);
		return upload;
	}

	/** Makes a list of files that are picked for a message and uploaded meanwhile. */
	uploadList(): UploadList {
		const { state } = this.#host.sessions;
		return new UploadList(
			(file) => this.upload(file),
			() => state.getSnapshot().board?.files ?? null,
		);
	}

	/**
	 * Asks for a new `url` of a file of a message, for when the one it has does not
	 * load. Null when the server has the file no more.
	 */
	fileUrl(file: string | { readonly id: string }): Promise<string | null> {
		const id = typeof file === 'string' ? file : file.id;
		let asked = this.#links.get(id);
		if (!asked) {
			asked = this.#get<{ file: { url?: string } }>(`/files/${encodeURIComponent(id)}`, {}, undefined, { fresh: true })
				.then(
					(a) => a.answer.file.url ?? null,
					(e: unknown) => {
						if (isFluxError(e, 'not_found')) return null;
						throw e;
					},
				)
				.finally(() => this.#links.delete(id));
			this.#links.set(id, asked);
		}
		return asked;
	}

	/**
	 * Reacts to a message. Resolves to the event, or to null when this participant
	 * had that reaction there already.
	 */
	async react(target: Target, key: string): Promise<FluxEvent | null> {
		const id = idOf(target);
		try {
			return await this.#write({ type: 'm.reaction', target: id, key });
		} catch (e) {
			if (!isFluxError(e, 'already')) throw e;
			if (e.eventId) this.#noteMine(e.eventId, id, key);
			for (const list of this.#lists) list.markMine(id, key);
			return null;
		}
	}

	/**
	 * Takes a reaction back. Resolves to null when none is found. One the SDK has
	 * not seen is looked for in the last 2000 events of the log.
	 */
	async unreact(target: Target, key: string): Promise<FluxEvent | null> {
		const reaction = await this.#findMine(target, key);
		return reaction ? this.redact(reaction) : null;
	}

	/** Reacts when `message.myReactions` does not have `key`, and takes it back when it does. */
	toggleReaction(message: Message, key: string): Promise<FluxEvent | null> {
		return message.myReactions.includes(key) ? this.unreact(message, key) : this.react(message, key);
	}

	/**
	 * Reads one page of the events that have a message, or another event, as their target and still hold, the
	 * newest first: reactions that were not taken back, edits, and events of the site's own types. Like `log()`
	 * it has those of participants whom the visitor blocks. `not_found` once the target is redacted.
	 */
	async relations(target: Target, query: RelationsQuery = {}): Promise<RelationPage> {
		const { items, next } = await this.#relations(target, query);
		return { events: items, next };
	}

	/**
	 * Reads one page of who reacted to a message, the newest first, with `key` only of those with that reaction.
	 * Those whom the visitor blocks are left out, though `reactions` of the message counts them.
	 */
	async reactors(target: Target, key?: string, query: PageQuery = {}): Promise<ReactorPage> {
		const { items, next } = await this.#reactionsTo(target, key, query);
		return { reactors: items.filter((r) => !this.#hides(r.participant.id)), next };
	}

	/** The same as a self-paging store. Nothing is read before its `load()`. The same options give the same list, as with {@link Room.list}. */
	reactorList(target: Target, { key, remember = true, ...options }: ReactorListOptions = {}): ReactorList {
		const id = idOf(target);
		const { limit = 50, poll = 0 } = options;
		const make = () => {
			const host = this.#host.pagedHost((q) => this.#reactionsTo(id, key, q));
			host.unbroken = () => (this.timeline.live ? this.#since : Infinity);
			return new ReactorList(host, { room: this.name, target: id, key, hides: this.#hides }, options);
		};
		return remember ? this.#host.lists.get(this.name, ['reactors', id, key ?? null, limit, poll], make) : make();
	}

	async #relations(target: Target, { signal, ...query }: RelationsQuery): Promise<ItemPage<FluxEvent>> {
		const { answer, as } = await this.#get<{ events: WireEvent[]; next?: string }>(
			`/events/${encodeURIComponent(idOf(target))}/relations`, { ...query }, signal, { mine: true },
		);
		const items = answer.events.map(decodeEvent);
		for (const e of items) this.#note(e);
		return { items, next: answer.next || null, as };
	}

	/** With those of whom the visitor blocks. */
	async #reactionsTo(target: Target, key: string | undefined, query: PageQuery): Promise<ItemPage<Reactor>> {
		const page = await this.#relations(target, { ...query, type: 'm.reaction', ...(key === undefined ? {} : { key }) });
		return { ...page, items: page.items.map(reactorOf).filter((r) => r !== null) };
	}

	/**
	 * Votes in a poll for one option, or for several where it is `multiple`; the first is 0.
	 * Who voted already votes anew: the vote before is taken back, and is gone also when
	 * the new one fails then. `forbidden` once the poll is closed.
	 */
	async vote(target: Target, options: number | readonly number[]): Promise<FluxEvent> {
		const id = idOf(target);
		const cast = () => this.#write({ type: 'm.vote', target: id, options: typeof options === 'number' ? [options] : options });
		return this.#voting(id, async () => {
			const before = this.#polls.view(id)?.myVote;
			if (before) await this.#takeBack(before.id);
			try {
				return await cast();
			} catch (e) {
				// It was voted in another tab.
				if (!isFluxError(e, 'already') || !e.eventId) throw e;
				await this.#takeBack(e.eventId);
				return cast();
			}
		});
	}

	/** Takes the vote back. Resolves to null when there is none. */
	async unvote(target: Target): Promise<FluxEvent | null> {
		const id = idOf(target);
		return this.#voting(id, async () => {
			const known = this.#polls.view(id)?.myVote;
			const vote = known ?? (await this.#pollOf(id)).my_vote;
			return vote ? this.#takeBack(vote.id) : null;
		});
	}

	/** Closes a poll before its time: one's own, or anybody's for a moderator. Null when it is closed already. */
	async closePoll(target: Target): Promise<FluxEvent | null> {
		const id = idOf(target);
		return this.#voting(id, async () => {
			try {
				return await this.#write({ type: 'm.poll_close', target: id });
			} catch (e) {
				if (!isFluxError(e, 'already')) throw e;
				this.#polls.refresh(id);
				return null;
			}
		});
	}

	/** Reads who voted for what, the latest first. Only of a `named` poll whose results show; `forbidden` elsewhere. */
	async votes(target: Target, { signal, ...query }: VotesQuery = {}): Promise<VotePage> {
		const path = `/events/${encodeURIComponent(idOf(target))}/votes`;
		const { answer } = await this.#get<{ votes: Vote[] | null; next?: string }>(path, { ...query }, signal);
		return { votes: answer.votes ?? [], next: answer.next || null };
	}

	async #pollOf(id: string): Promise<{ poll: WirePoll; my_vote: MyVote | null }> {
		const path = `/events/${encodeURIComponent(id)}/poll`;
		return (await this.#get<{ poll: WirePoll; my_vote: MyVote | null }>(path, {}, undefined, { fresh: true })).answer;
	}

	async #voting<T>(id: string, work: () => Promise<T>): Promise<T> {
		try {
			return await work();
		} catch (e) {
			this.#polls.refresh(id); // it may be closed, or somebody's vote not what it was taken for
			throw e;
		}
	}

	async #takeBack(vote: string): Promise<FluxEvent | null> {
		try {
			return await this.redact(vote);
		} catch (e) {
			if (isFluxError(e, 'already') || isFluxError(e, 'not_found')) return null;
			throw e;
		}
	}

	/**
	 * Replaces what one of this participant's own messages shows: `body` and
	 * `content` together, so the one left out is gone. Where messages wait for staff
	 * an edit does too: the event is `held` then, and the old text shows until they
	 * let it through.
	 */
	edit(target: Target, change: { body?: string; content?: Json }): Promise<FluxEvent> {
		this.#unkeep(idOf(target));
		return this.#write({ type: 'm.edit', target: idOf(target), ...change });
	}

	/**
	 * Takes away what an event shows: one's own, or anybody's for a moderator. A
	 * message of one's own that is `held` is withdrawn, and nobody ever sees it.
	 */
	redact(target: Target): Promise<FluxEvent> {
		this.#unkeep(idOf(target));
		return this.#write({ type: 'm.redaction', target: idOf(target) });
	}

	/**
	 * Pins a message, which takes the role `writer` or `moderator`, or `moderator` alone where the board
	 * has it so: `state.canPin`. `state` has the pins. Resolves to null when it is pinned already.
	 */
	pin(target: Target): Promise<FluxEvent | null> {
		return this.#pin('m.pin', target);
	}

	/** Takes a pin away. Resolves to null when there is none. */
	unpin(target: Target): Promise<FluxEvent | null> {
		return this.#pin('m.unpin', target);
	}

	async #pin(type: string, target: Target): Promise<FluxEvent | null> {
		try {
			return await this.#write({ type, target: idOf(target) });
		} catch (e) {
			if (!isFluxError(e, 'already')) throw e;
			this.#state.reread(0); // somebody else did it, and it was not heard of
			return null;
		}
	}

	/**
	 * Writes an event of any type, also one of the site's own. flux stores and
	 * delivers those; hear them with {@link Room.onEvent}.
	 */
	sendEvent(event: EventDraft): Promise<FluxEvent> {
		if (event.type === 'm.message') return this.send(event);
		const { files: _, ...draft } = event; // only messages carry them
		return this.#write(draft);
	}

	/**
	 * Asks staff to look at an event; `reason` is up to 1000 bytes. Resolves to false
	 * when this participant reported it before. `forbidden` where the board does not
	 * take reports from them.
	 */
	async report(target: Target, reason?: string): Promise<boolean> {
		const { api, retryDelay } = this.#host;
		const path = `${this.#path}/events/${encodeURIComponent(idOf(target))}/report`;
		try {
			await api.proven(() =>
				retrying(3, retryDelay, undefined, api.http.closing, () =>
					api.authed((token) => api.http.once({ method: 'POST', path, body: reason ? { reason } : {}, token })),
				),
			);
			return true;
		} catch (e) {
			if (isFluxError(e, 'already')) return false;
			throw e;
		}
	}

	/** Whether the visitor follows the room, and so is told of its messages while they are away. */
	following(): Promise<boolean> {
		return this.#host.notifications.following(this.name);
	}

	/** Follows the room, which need not exist yet. `forbidden` where the board has no `notifications`. */
	follow(): Promise<void> {
		return this.#host.notifications.follow(this.name, true);
	}

	/** Stops following it. Writing in it does not follow it again. */
	unfollow(): Promise<void> {
		return this.#host.notifications.follow(this.name, false);
	}

	// Who is in it, for a room for members.

	/** Reads one page of who is in the room. `not_member` for who is not, and `forbidden` of an open room. */
	async members(query: PageQuery = {}): Promise<MemberPage> {
		const joins = this.#joins;
		const { items, next } = await readMembers(this.#host.api, this.#path, query).catch((e: unknown) => this.#asRefused(e, joins));
		return { members: items, next };
	}

	/** The same as a self-paging store. Nothing is read before its `load()`; it is read again after what this page changes. */
	memberList(options: PagedOptions = {}): MemberList {
		return this.#host.memberList(this.name, options);
	}

	/**
	 * Adds up to 50 people, which takes an owner. Nobody is asked before. With `role` it is given to those
	 * who are in the room as well. `forbidden` when one of them and the visitor block each other.
	 */
	addMembers(people: readonly PersonRef[], role?: MemberRole): Promise<MemberChange> {
		return this.#changeMembers('POST', '/members', { people: people.map(nameOf), ...(role ? { role } : {}) });
	}

	/** Takes somebody out, which takes an owner. */
	removeMember(who: PersonRef): Promise<MemberChange> {
		return this.#changeMembers('DELETE', `/members/${encodeURIComponent(nameOf(who))}`);
	}

	/** Leaves the room; nothing of it is shown after. Of a conversation of two nobody can: `forbidden`. */
	async leave(): Promise<void> {
		await this.#call('DELETE', '/members/me');
		this.#shut(new FluxError('not_member', 'you left the room'));
	}

	/** Gives the room another name to show, which takes an owner. */
	async setTitle(title: string): Promise<void> {
		await this.#call('PATCH', '', { title });
		if (this.#state.asked) await this.info().catch(() => {});
	}

	async #changeMembers(method: 'POST' | 'DELETE', path: string, body?: unknown): Promise<MemberChange> {
		const change = await this.#call<MemberChange>(method, path, body);
		this.#host.membersChanged(this.name);
		return change;
	}

	#call<T>(method: Request['method'], path: string, body?: unknown): Promise<T> {
		const joins = this.#joins;
		return call<T>(this.#host.api, method, this.#path + path, body).catch((e: unknown) => this.#asRefused(e, joins));
	}

	/** Moves this participant's read position forward. A seq behind it is ignored. */
	async markRead(seq: number = this.timeline.getSnapshot().headSeq): Promise<void> {
		if (seq <= this.#read) return;
		const was = this.#read;
		this.#read = seq;
		const { api, socket, board } = this.#host;
		if (socket.fire({ op: 'read', board, room: this.name, seq })) {
			// The server tells every socket of the participant, unless it is lost.
			this.#moved(Math.min(seq, this.timeline.getSnapshot().headSeq || seq));
			return;
		}
		try {
			const w = await api.authed((token) =>
				api.http.once<{ read_seq: number }>({ method: 'PUT', path: `${this.#path}/read`, body: { seq }, token }),
			);
			this.#moved(w.read_seq);
		} catch (e) {
			if (this.#read === seq) this.#read = was;
			throw e;
		}
	}

	/** @internal Somebody made the visitor a member, gave it another role or took it out. */
	membership(role: MemberRole | null): void {
		if (role !== null) this.#joins++;
		if (this.#out) {
			if (role !== null) this.#letIn();
		} else if (role === null ? this.#shows : this.#state.info) {
			// It may still be let in by its token, or since the room is open: the server knows.
			this.info().catch(() => {});
		}
	}

	/** @internal There is another session, which may be let in where the one before was not. */
	renewed(): void {
		if (!this.#out) return;
		this.#joins++;
		this.#letIn();
	}

	/** @internal Whom the visitor blocks is known, or has changed. */
	blocksChanged(): void {
		for (const { id } of this.#typing.getSnapshot()) if (this.#host.blocks.has(id)) this.#stopped(id);
		this.#present.redraw();
		this.#state.invalidate();
		this.#changed();
		this.#host.lists.invalidate(this.name);
	}

	get #shows(): boolean {
		return this.#state.info !== null || this.#lists.size > 0;
	}

	#letIn(): void {
		this.#out = null;
		this.#acquire();
		if (this.#state.asked) this.info().catch(() => {});
		for (const list of this.#lists) list.restarted();
	}

	/** Passes an error on. When it is that the room is not for the visitor, what is shown of it goes. */
	#asRefused(e: unknown, joins: number): never {
		if (isFluxError(e, 'not_member') && joins === this.#joins) this.#shut(e);
		throw e;
	}

	#shut(error: FluxError): void {
		if (this.#out) return;
		this.#out = error;
		this.#generation = undefined;
		this.#lives++;
		this.#opened = false;
		this.#forget();
		this.#links.clear();
		this.#quiet();
		if (this.#held) {
			this.#held = false;
			this.#host.socket.release(this.name);
		}
		this.timeline.shut(error);
		this.#host.lists.drop(this.name, error);
		for (const list of this.#lists) list.shut(error);
		this.#state.shut(error);
		this.#host.membership(this.name, null);
	}

	/** Whether what somebody does is not shown, since the visitor blocks them. Two people in a conversation see all of it. */
	readonly #hides = (id: string | undefined): boolean => this.#host.blocks.has(id) && this.#state.info?.direct?.people.length !== 2;

	/** What a message of somebody who is blocked shows, which is nothing. */
	readonly #veil = (m: Message): Message => {
		if (m.mine || m.redacted || !this.#hides(m.sender?.id)) return m;
		let v = this.#veils.get(m);
		if (!v) this.#veils.set(m, (v = veiled(m)));
		return v;
	};

	readonly #tells = (list: Follower): (() => void) => {
		this.#lists.add(list);
		// Of a room that was closed to the visitor meanwhile nothing is shown.
		if (this.#out) list.shut(this.#out);
		return () => void this.#lists.delete(list);
	};

	#acquire(): void {
		this.#bannedOut = false;
		if (this.#holds === 0 || this.#held) return;
		this.#held = true;
		this.timeline.starting();
		this.#host.socket.acquire(this.name, this.#sink);
	}

	#moved(seq: number): void {
		this.#state.readTo(seq);
		this.#host.read(this.name, seq);
	}

	// Live.

	/**
	 * Follows the room live. The client's one socket is opened for the first
	 * subscription and shared by all; it closes a few seconds after the last one.
	 *
	 * With `typing: false` the server does not send who is typing, for a page that does not show it, unless
	 * another subscription of the room wants it. `presence: { receive: false }` is the same for who is here.
	 */
	subscribe({ typing = true, presence: { show = true, receive = true } = {} }: SubscribeOptions = {}): Subscription {
		const count = (n: 1 | -1) => {
			this.#holds += n;
			if (typing) this.#watching += n;
			if (receive) this.#seeing += n;
			if (!show) this.#hiding += n;
		};
		count(1);
		if (!this.#held) this.#acquire();
		this.wishesChanged();

		let stop: () => void = () => {};
		let settle: () => void = () => {};
		const ready = new Promise<void>((resolve, reject) => {
			const look = () => {
				const s = this.timeline.getSnapshot();
				if (s.status === 'live') resolve();
				else if (s.status === 'error') reject(s.error ?? new FluxError('closed', 'closed'));
				else return;
				stop();
			};
			stop = this.timeline.subscribe(look);
			look();
			settle = () => {
				look(); // the timeline may not have told of it yet
				reject(new FluxError('closed', 'the subscription was closed'));
			};
		});
		// Whoever does not look at `ready` sees the error in the timeline.
		ready.catch(() => {});

		let open = true;
		return {
			ready,
			close: () => {
				if (!open) return;
				open = false;
				settle();
				stop();
				count(-1);
				if (this.#holds > 0) return this.wishesChanged();
				if (this.#held) {
					this.#held = false;
					this.#host.socket.release(this.name);
				}
				this.#quiet();
				this.timeline.down('idle');
			},
		};
	}

	/**
	 * Hears every event of the log as the timeline applies it: in seq order, each
	 * once, while the room is subscribed. Not those of the first page and of older
	 * pages. When too much was missed (`maxCatchUp`) the events between are skipped.
	 */
	onEvent(listener: (event: FluxEvent) => void): () => void {
		const entry = (e: FluxEvent) => listener(e);
		this.#listeners.add(entry);
		return () => void this.#listeners.delete(entry);
	}

	/**
	 * Says that this participant is typing. Call it with true on every keystroke: it is sent every
	 * 8 seconds at most. False sends nothing, so it need not be called: the others take somebody for having
	 * stopped when a message of theirs comes, or 10 seconds after the last signal. Does nothing without a live
	 * subscription, when the board has typing off, or while `flux.typing.send` is false.
	 */
	setTyping(on: boolean): void {
		if (!on || !this.#held || !this.#host.typing.send) return;
		if (this.#host.sessions.state.getSnapshot().board?.features?.typing === false) return;
		if (Date.now() - this.#typingSent < TYPING_REPEAT_MS) return;
		if (this.#fire({ op: 'typing', on: true })) this.#typingSent = Date.now();
	}

	// Inside.

	get #wantsTyping(): boolean {
		return this.#watching > 0 && this.#host.typing.receive;
	}

	get #wantsPresent(): boolean {
		return this.#seeing > 0 && this.#host.presence.receive;
	}

	get #wishes(): Wishes {
		const show = this.#hiding === 0 && this.#host.presence.show;
		const receive = this.#wantsPresent;
		return {
			...(this.#wantsTyping ? {} : { typing: false }),
			...(show && receive ? {} : { presence: { ...(show ? {} : { show }), ...(receive ? {} : { receive }) } }),
		};
	}

	/** @internal Somebody may want to know who is typing or here now, or nobody any more, and to be seen or not. */
	wishesChanged(): void {
		if (!this.#wantsTyping) this.#nobodyTypes();
		if (!this.#wantsPresent) this.#present.whole(null, false);
		if (this.#held && this.#host.socket.ready && JSON.stringify(this.#wishes) !== this.#told) this.#host.socket.resub(this.name);
	}

	/** @internal */
	viewerChanged(): void {
		this.#read = 0;
		this.#typingSent = 0;
		for (const [id, o] of this.#outbox) {
			const waits = o.status === 'held' || o.status === 'rejected';
			if (waits && !this.#host.sessions.isMe(o.event?.sender?.id)) this.#outbox.delete(id);
			if (waits || o.status === 'sent') continue;
			// It is kept for who wrote it, and what was written before anybody was known is this visitor's.
			if (o.by !== undefined && !this.#host.sessions.isMe(o.by)) {
				const me = this.#host.sessions.participant;
				if (o.guest && me?.kind === 'user') {
					if (uploadsOf(o).length > 0) this.#host.unsent.forget(id);
					o.by = me.id;
					o.guest = false;
					this.#keep(o);
				} else this.#outbox.delete(id);
			} else if (this.#viewer === undefined) this.#keep(o);
		}
		// They may be told apart no more than by the session, and are the same visitor then.
		const { participant } = this.#host.sessions;
		if (this.#viewer !== undefined && !(participant && this.#host.sessions.isMe(this.#viewer))) this.#host.lists.drop(this.name);
		this.#viewer = participant?.id;
		this.#restored = undefined;
		this.#heldAt = 0;
		if (this.#opened) this.#open();
		this.#polls.viewerChanged();
		this.timeline.viewerChanged();
		for (const list of this.#lists) list.viewerChanged();
		this.#state.viewerChanged();
		// Nothing else would tell that it is not for who the visitor is now.
		if (this.#lists.size > 0 && !this.#state.info && this.name.startsWith('~')) this.info().catch(() => {});
	}

	/** @internal The server says how far this participant has read, here or in another tab. */
	readTo(seq: number): void {
		// Of a room that is not live nobody would tell that it began again.
		if (this.#held) this.#read = Math.max(this.#read, seq);
		this.#state.readTo(seq);
	}

	/** @internal Staff changed what this visitor may do. */
	standingChanged(): void {
		this.#state.standing();
	}

	/** @internal */
	sessionChanged(): void {
		this.#state.invalidate();
	}

	/** @internal */
	dispose(): void {
		this.#quiet();
		for (const u of this.#uploads) u.cancel();
		this.#state.dispose();
		this.#polls.dispose();
		this.#ending.clear();
		if (this.#asking !== true) clearTimeout(this.#asking);
	}

	readonly #sink: RoomSink = {
		wishes: () => {
			const now = this.#wishes;
			this.#told = JSON.stringify(now);
			return now;
		},
		onAsk: () => {
			this.#subLife = this.#lives;
			this.timeline.asking();
		},
		onSub: (head, floor, generation) => {
			// What staff did while the socket was away was not told.
			if (this.#wasDown) this.#state.reread();
			this.#wasDown = false;
			this.#heard(generation, head, this.#subLife);
			this.timeline.subscribed(head, floor);
			this.#open();
		},
		onHead: (head, floor, generation) => {
			this.#heard(generation, head);
			this.timeline.told(head, floor);
		},
		onEvent: (e) => {
			this.#askLife();
			this.timeline.receive(e);
		},
		onTyping: (p, on) => {
			// A server from before it could be asked not to sends them all the same.
			if (!this.#wantsTyping || this.#host.sessions.isMe(p.id) || this.#host.blocks.has(p.id)) return;
			clearTimeout(this.#typists.get(p.id));
			this.#typists.delete(p.id);
			if (on) {
				this.#typists.set(
					p.id,
					setTimeout(() => this.#stopped(p.id), TYPING_EXPIRE_MS),
				);
				if (!this.#typing.getSnapshot().some((x) => x.id === p.id)) {
					this.#typing.set([...this.#typing.getSnapshot(), p]);
				}
			} else {
				this.#stopped(p.id);
			}
		},
		onPresence: (change) => {
			this.#presence.set(change.count);
			this.#present.heard(change, this.#wantsPresent);
		},
		onPresent: (all, truncated) => this.#present.whole(this.#wantsPresent ? all : null, truncated),
		onRoom: (change) => this.#staffChanged(change),
		onDown: () => {
			this.#quiet();
			this.#wasDown = true;
			this.timeline.down('reconnecting');
		},
		onError: (error) => {
			this.#held = false;
			if (error.code === 'not_member') return this.#shut(error);
			this.#quiet();
			this.#state.refused(error);
			this.timeline.down('error', error);
			if (error.code === 'banned') {
				this.#bannedOut = true;
				// Its end is known from then on, and is waited for.
				this.info().catch(() => {});
			}
		},
	};

	#staffChanged(change: RoomChange): void {
		if (change.deleted) {
			this.#generation = null;
			this.#lives++;
			this.#forget();
			this.#host.lists.drop(this.name);
			for (const list of this.#lists) list.emptied();
			this.timeline.deleted();
			for (const list of this.#lists) list.hears(this.timeline.from);
		}
		this.#state.changed(change);
		this.#host.changed(this.name, change);
	}

	/**
	 * Somebody said which life the room is in. When it is another one than was
	 * known, what is held of the room goes. An answer says in which life it was
	 * asked for; one that a cache may have kept tells nothing.
	 */
	#heard(generation: string | null | undefined, head: number | undefined, asked = this.#lives, shared = false): void {
		// What is missing says nothing, least of all that the room is gone.
		if (generation === undefined || head === undefined || shared || asked !== this.#lives) return;
		const known = this.#generation;
		if (known === generation) return;
		this.#generation = generation;
		// Also when the room was only created: what was asked before may say null yet.
		this.#lives++;
		if (known == null) return;
		this.#forget();
		this.#host.lists.drop(this.name);
		for (const list of this.#lists) list.restarted();
		this.timeline.replaced(head);
		this.#host.replaced(this.name);
		this.#state.reread();
	}

	/** An event came of a room that did not exist when it was subscribed; events do not say which life they are of. */
	#askLife(): void {
		if (this.#generation !== null || this.#asking) return;
		// Everybody who is there hears the first event at once.
		this.#asking = setTimeout(() => {
			this.#asking = true;
			this.info()
				.catch(() => {}) // the next event asks again
				.finally(() => {
					this.#asking = undefined;
				});
		}, Math.random() * ASK_SPREAD_MS);
	}

	/** The seqs and ids known are of a room that is gone. */
	#forget(): void {
		this.#gone++;
		this.#read = 0;
		this.#state.forget();
		this.#polls.clear();
		this.#ending.clear();
		this.#reactions.clear();
		for (const [id, o] of this.#outbox) if (o.event) this.#outbox.delete(id);
	}

	/** The room is shown: its visitor's messages that wait belong there. */
	#open(): void {
		this.#opened = true;
		this.#restore();
		const { board } = this.#host.sessions.state.getSnapshot();
		if (this.#host.sessions.participant && (board?.direct || board?.memberRooms)) void this.#host.blocks.load();
		if (!this.#host.sessions.participant || Date.now() - this.#heldAt < HELD_GAP_MS) return;
		this.#heldAt = Date.now();
		this.held().catch(() => {}); // the room is there without them
	}

	/** Takes up what this visitor wrote here on an earlier page and was not sent. */
	#restore(): void {
		const { sessions, unsent } = this.#host;
		const me = sessions.participant?.id ?? null;
		if (this.#restored === me) return;
		this.#restored = me;
		if (!unsent.on) return void (this.#landed = null);
		unsent.load(this.name, (kept) => {
			if (this.#restored !== me) return;
			if (me === null && kept.length > 0) {
				// It takes a session to know whose they are; with it this is called again.
				sessions.get().catch(() => (this.#restored = undefined));
				return;
			}
			const mine = kept.filter((x) => x.by === me && !this.#outbox.has(x.id));
			const landed = this.#landed;
			this.#landed = null;
			const before = [...this.#outbox];
			this.#outbox.clear();
			const again: Outgoing[] = [];
			for (const x of mine) {
				if (landed?.has(x.id)) {
					unsent.forget(x.id);
					continue;
				}
				const o = restored(x);
				this.#outbox.set(o.id, o);
				if (o.status === 'pending') again.push(o);
			}
			for (const [id, o] of before) this.#outbox.set(id, o);
			if (mine.length > 0) this.#changed();
			for (const o of again) this.#dispatch(o).catch(() => {}); // it shows as failed
		});
	}

	/** Keeps a message for the next page, until the server has it. One with files, once they are uploaded. */
	#keep(o: Outgoing, files = o.draft.files): void {
		const { sessions, unsent } = this.#host;
		const { id: by, kind } = sessions.participant ?? {};
		if (by === undefined || !unsent.on || files?.some((f) => f instanceof Upload)) return;
		if (o.by === undefined) o.guest = kind === 'anon';
		o.by = by;
		unsent.keep(unsentOf(o, this.name, by, files as Kept[] | undefined));
		if (o.error) unsent.failed(o.id, o.error);
	}

	/** The server has it, or its writer does not want it sent. */
	#unkeep(id: string): void {
		if (this.#outbox.get(id)?.by !== undefined) this.#host.unsent.forget(id);
		else this.#landed?.add(id);
	}

	#tookHeld(held: Outgoing[], began: number): void {
		const before = new Map(this.#outbox);
		this.#outbox.clear();
		for (const o of held) {
			// It may have been let through while the answer was on its way.
			if (this.#settled.has(o.id) || this.#find(o.id)) continue;
			const was = before.get(o.id);
			if (was?.by !== undefined) this.#host.unsent.forget(o.id);
			this.#outbox.set(o.id, was && (was.status === 'pending' || was.status === o.status) ? was : o);
		}
		const me = this.#host.sessions.participant?.id;
		for (const [id, o] of before) {
			if (this.#outbox.has(id)) continue;
			// What waits no more is in the log, or was dropped.
			const over = (o.status === 'held' || o.status === 'rejected') && o.event?.sender?.id === me;
			if (!over || (o.since ?? 0) >= began) this.#outbox.set(id, o);
		}
		this.#changed();
	}

	/** Reads a message anew that was hidden and is shown again. */
	#reveal(id: string, seq: number): void {
		if (this.#revealing.has(id)) return;
		this.#revealing.add(id);
		const gone = this.#gone;
		// Everybody who is there hears of it at once.
		setTimeout(async () => {
			const page = await this.#log({ after: seq - 1, limit: 1 }, true).catch(() => null);
			this.#revealing.delete(id);
			const e = page?.events.find((x) => x.id === id);
			if (!e || gone !== this.#gone) return; // it stays hidden here until it is read again
			this.timeline.replace(e);
			for (const list of this.#lists) list.replace(this.#message(e));
		}, Math.random() * REVEAL_SPREAD_MS);
	}

	#stopped(id: string): void {
		clearTimeout(this.#typists.get(id));
		this.#typists.delete(id);
		const now = this.#typing.getSnapshot();
		if (now.some((p) => p.id === id)) this.#typing.set(now.filter((p) => p.id !== id));
	}

	/** Forgets what only a live socket can tell. */
	#quiet(): void {
		this.#nobodyTypes();
		this.#presence.set(null);
		this.#present.clear();
		this.#typingSent = 0;
	}

	#nobodyTypes(): void {
		for (const t of this.#typists.values()) clearTimeout(t);
		this.#typists.clear();
		if (this.#typing.getSnapshot().length > 0) this.#typing.set(none);
	}

	#fire(frame: { op: string; [key: string]: unknown }): boolean {
		return this.#host.socket.fire({ ...frame, board: this.#host.board, room: this.name });
	}

	#changed(): void {
		this.timeline.invalidate();
		for (const list of this.#lists) list.invalidate();
	}

	#progress(o: Outgoing, status: Outgoing['status'], error: FluxError | null): void {
		o.status = status;
		o.error = error;
		o.view = null;
		this.#changed();
	}

	async #dispatch(o: Outgoing): Promise<FluxEvent> {
		this.#outbox.set(o.id, o);
		this.#changed();
		try {
			// What has no files goes out in the order it was sent.
			const draft = o.draft.files?.length ? await this.#attach(o) : { ...o.draft, files: [] };
			if (uploadsOf(o).length > 0) this.#keep(o, draft.files);
			return await this.#write(draft, o.id, (event) => {
				this.#host.unsent.forget(o.id);
				for (const u of uploadsOf(o)) u.release();
				o.event = event;
				o.since = Date.now();
				// One that is sent again may have been rejected since.
				if (event.seq === 0) this.#progress(o, event.redacted ? 'rejected' : 'held', null);
				else if (this.timeline.awaits(event.seq)) this.#progress(o, 'sent', null);
				else this.#outbox.delete(o.id);
			}, o);
		} catch (e) {
			const error = asFluxError(e);
			// So that another try uploads what the server does not have, or has of somebody else.
			if (error.reason === 'not_uploaded' || error.code === 'not_found') for (const u of uploadsOf(o)) u.lost();
			this.#progress(o, 'failed', error);
			// A client that is closed gave up nothing, and neither did who left.
			if (error.code !== 'closed' && this.#outbox.get(o.id) === o) this.#host.unsent.failed(o.id, error);
			throw e;
		}
	}

	/** Waits for the files of a message, and names them. */
	async #attach(o: Outgoing): Promise<Omit<EventDraft, 'files'> & { files: Kept[] }> {
		const files = o.draft.files ?? [];
		o.uploading = true;
		const stops = uploadsOf(o).map((u) => {
			u.retry();
			let { file } = u.getSnapshot();
			return u.subscribe(() => {
				if (file === (file = u.getSnapshot().file) || o.event) return;
				o.view = null;
				this.#changed();
			});
		});
		try {
			const limits = await this.#limits();
			const wrong = limits && checkCount(limits, files.length);
			if (wrong) throw wrong;
			const there = await Promise.all(files.map((f) => (f instanceof Upload ? f.done : f)));
			if (this.#outbox.get(o.id) !== o) throw new FluxError('aborted', 'the message was discarded');
			return { ...o.draft, files: there };
		} finally {
			o.uploading = false;
			for (const stop of stops) stop();
		}
	}

	async #limits(): Promise<FileLimits | null> {
		const { sessions } = this.#host;
		await sessions.get();
		return sessions.state.getSnapshot().board?.files ?? null;
	}

	/**
	 * Writes one event, after the ones before it: a room's writes go out one at a
	 * time so they are stored in the order they were made.
	 */
	#write(draft: Parameters<typeof encodeDraft>[1], id = uuidv7(), stored?: (e: FluxEvent) => void, o?: Outgoing): Promise<FluxEvent> {
		const run = async () => {
			const joins = this.#joins;
			const event = await this.#deliver(encodeDraft(id, draft), o).catch((e: unknown) => {
				this.#state.refused(asFluxError(e));
				return this.#asRefused(e, joins);
			});
			this.#state.wrote(event.type);
			stored?.(event);
			if (event.seq === 0) {
				// It is not in the log: it waits, or it took back something that did.
				if (draft.type === 'm.redaction' && draft.target) this.#outbox.delete(draft.target);
				this.#changed();
				return event;
			}
			this.#spread(event);
			this.timeline.receive(event);
			this.#changed();
			return event;
		};
		const p = this.#tail.then(run, run);
		this.#tail = p.catch(() => {});
		return p;
	}

	#deliver(event: ReturnType<typeof encodeDraft>, o?: Outgoing): Promise<FluxEvent> {
		const { api, sessions, socket, sendAttempts, retryDelay } = this.#host;
		const check = () => {
			if (o?.by !== undefined && !sessions.isMe(o.by)) throw new FluxError('aborted', 'the visitor is not who wrote it any more');
		};
		const attempt = async (n: number): Promise<FluxEvent> => {
			// A socket that just failed may look open for a while: retry over HTTP.
			check();
			if (n === 0 && socket.ready) {
				try {
					return await socket.send(this.name, event);
				} catch (e) {
					if (!isFluxError(e, 'unauthenticated')) throw e;
					await sessions.renew(sessions.current?.token);
				}
			}
			const w = await api.authed(async (token) => {
				check();
				return api.http.once<{ event: WireEvent }>({
					method: 'POST',
					path: `${this.#path}/events`,
					body: event,
					token,
				});
			});
			return decodeEvent(w.event);
		};
		const write = () => retrying(sendAttempts, retryDelay, undefined, this.#host.api.http.closing, async (n) => {
			try {
				return await attempt(n);
			} catch (e) {
				// The first try may have been stored under the session before this one,
				// as another participant: the id is taken then, by us.
				if (!isFluxError(e, 'already') || e.eventId || n === 0) throw e;
				const { events } = await this.#log({ before: (await this.info()).headSeq + 1, limit: 200 }, true);
				const stored = events.find((x) => x.id === event.id && sessions.isMe(x.sender?.id));
				if (!stored) throw e;
				return stored;
			}
		});
		// What was written may be taken back by anybody.
		return event.type === 'm.redaction' ? write() : api.proven(write);
	}

	#get<T>(
		path: string,
		query: Request['query'],
		signal: AbortSignal | undefined,
		opts: { mine?: boolean; fresh?: boolean; session?: boolean } = {},
	): Promise<Answer<T>> {
		const joins = this.#joins;
		// Of a room for members nothing is the same for everybody.
		const own = this.#state.info?.access === 'members' || this.name.startsWith('~');
		return this.#host.api
			.get<T>(this.#path + path, query, signal, own ? { ...opts, session: true } : opts)
			.catch((e: unknown) => this.#asRefused(e, joins));
	}

	async #log(query: LogQuery, fresh: boolean): Promise<LogPage> {
		const { signal, ...q } = query;
		const life = this.#lives;
		const { answer: w, shared } = await this.#get<{ events: WireEvent[]; head_seq?: number; generation?: string | null }>(
			'/events',
			{ view: 'log', ...q },
			signal,
			{ fresh },
		);
		this.#heard(w.generation, w.head_seq, life, shared);
		const events = w.events.map(decodeEvent);
		for (const e of events) {
			this.#note(e);
			this.#seen(e, w.head_seq ?? e.seq, false);
		}
		return { events, head: w.head_seq ?? null, generation: w.generation };
	}

	/** A page of the log as it is now, ascending. */
	async #stretch(q: LogQuery): Promise<LogPage> {
		const page = await this.#log(q, true);
		page.events.sort((a, b) => a.seq - b.seq);
		return page;
	}

	#noteMine(id: string, target: string, key: string, sender = this.#host.sessions.participant?.id): void {
		this.#reactions.set(id, { target, key, sender });
	}

	/** Remembers what a reaction was about: a redaction names only its id. */
	#note(e: FluxEvent): void {
		if (e.type === 'm.reaction' && e.target && e.key !== null && !e.redacted) {
			this.#reactions.set(e.id, { target: e.target, key: e.key, sender: e.sender?.id });
		}
	}

	#spread(e: FluxEvent): void {
		this.#note(e);
		this.#seen(e, e.seq, false);
		this.#polls.heard(e);
		// Who reacts to something meanwhile is still at it, and is not heard of again for a while.
		if (e.type === 'm.message' && e.sender) this.#stopped(e.sender.id);
		for (const list of this.#lists) list.receive(e, () => this.#message(e));
		const waited = this.#outbox.get(e.id);
		if (waited?.status === 'held' || waited?.status === 'rejected') {
			this.#outbox.delete(e.id);
			this.#settled.add(e.id);
			this.#changed();
		}
		this.#state.heard(e);
		this.#host.heard(this.name, e);
		if (e.type === 'm.redaction' && e.target) this.#reactions.delete(e.target);
	}

	/** A message was read, or came: what of it changes without an event about it is kept apart. */
	#seen(e: FluxEvent, asOf: number, whole: boolean): void {
		if (e.type !== 'm.message') return;
		this.#unkeep(e.id);
		if (e.redacted) return;
		this.#polls.saw(e, asOf, whole);
		if (e.expiresAt) this.#ending.add(e.id, Date.parse(e.expiresAt));
	}

	#isOver(e: FluxEvent): boolean {
		return e.expiresAt !== null && Date.parse(e.expiresAt) <= this.#host.sessions.serverNow();
	}

	#find(id: string): Message | undefined {
		const m = this.timeline.find(id);
		if (m) return m;
		for (const list of this.#lists) {
			const found = list.find(id);
			if (found) return found;
		}
		return undefined;
	}

	#message(e: FluxEvent): Message {
		const me = this.#host.sessions.participant;
		const mine: string[] = [];
		if (me) {
			for (const r of this.#reactions.values()) {
				if (r.target === e.id && r.sender === me.id) mine.push(r.key);
			}
		}
		const poll = this.#polls.view(e.id);
		const m: Message = {
			id: e.id,
			seq: e.seq,
			ts: e.ts,
			sender: e.sender,
			mine: this.#host.sessions.isMe(e.sender?.id),
			body: e.body ?? '',
			content: e.content,
			thread: e.thread,
			replyTo: e.replyTo,
			mentions: e.mentions,
			files: e.files,
			edited: e.editedSeq !== null,
			redacted: e.redacted,
			hidden: e.held && !e.redacted,
			blocked: false,
			reactions: e.reactions,
			myReactions: mine,
			replyCount: e.replyCount,
			score: e.score,
			poll: e.poll && (poll?.poll ?? e.poll),
			myVote: e.poll && (poll?.myVote ?? e.myVote),
			previews: e.previews,
			silent: e.silent,
			expiresAt: e.expiresAt,
			status: 'sent',
			error: null,
		};
		return !m.redacted && this.#isOver(e) ? gone(m) : m;
	}

	async #findMine(target: Target, key: string): Promise<string | null> {
		const id = idOf(target);
		const { participant } = await this.#ensure();
		const known = () => {
			for (const [rid, r] of this.#reactions) {
				if (r.target === id && r.key === key && r.sender === participant?.id) return rid;
			}
			return null;
		};
		let found = known();
		let before = found ? 0 : (await this.info()).headSeq + 1;
		// A reaction comes after what it is about.
		const until = typeof target === 'string' ? 0 : (target.seq ?? 0);
		for (let i = 0; !found && i < SCAN_PAGES && before > until + 1; i++) {
			const page = (await this.#log({ before, limit: 200 }, true)).events;
			if (page.length === 0) break;
			before = Math.min(...page.map((e) => e.seq));
			found = known();
		}
		return found;
	}

	async #ensure(): Promise<{ participant: Participant | null }> {
		await this.#host.sessions.get();
		return { participant: this.#host.sessions.participant };
	}
}

function idOf(target: Target): string {
	return typeof target === 'string' ? target : target.id;
}

function uploadsOf(o: Outgoing | undefined): Upload[] {
	return (o?.draft.files ?? []).filter((f: Attached) => f instanceof Upload);
}
