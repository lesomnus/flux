import { asFluxError, FluxError, isFluxError } from './errors.ts';
import { type Http, type Request, retrying } from './http.ts';
import { type ListHost, type ListOptions, MessageList, type Page } from './list.ts';
import type { Outgoing } from './outbox.ts';
import type { Sessions } from './session.ts';
import type { Connection, RoomSink } from './socket.ts';
import { type Store, Value } from './store.ts';
import { type RoomSnapshot, RoomState } from './room-state.ts';
import { type LogPage, Timeline, type TimelineOptions } from './timeline.ts';
import {
	decodeEvent,
	encodeDraft,
	type EventDraft,
	type FluxEvent,
	type Json,
	type Message,
	type MessageDraft,
	type Order,
	type Participant,
	type Policy,
	type RoomChange,
	type RoomInfo,
	type Target,
	type WireEvent,
} from './types.ts';
import { uuidv7 } from './uuid.ts';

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

/** A hold on a room's live updates. */
export interface Subscription {
	/** Resolves when the timeline has its first page and follows the room; rejects when it cannot. */
	readonly ready: Promise<void>;
	/** Lets go. The room stops being live when nobody holds it. */
	close(): void;
}

/** @internal What a room needs of its client. */
export interface RoomHost {
	board: string;
	http: Http;
	sessions: Sessions;
	socket: Connection;
	timeline: TimelineOptions;
	sendAttempts: number;
	retryDelay: number;
	/** Whether reads go without a session. */
	bare(): boolean;
	/** The server refused such a read. */
	refuseBare(): void;
}

const TYPING_REPEAT_MS = 3_000;
const TYPING_STOP_MS = 5_000;
const TYPING_EXPIRE_MS = 6_000;
/** How far `unreact` looks for a reaction it does not know the id of. */
const SCAN_PAGES = 10;
/** Over how long those who are in a new room spread their asking about it, in ms. */
const ASK_SPREAD_MS = 1_000;

const none: readonly Participant[] = [];

/**
 * One room of the board. Get it from `flux.room(name)`; making one costs nothing
 * and calls nobody, and the same name gives the same object.
 */
export class Room {
	readonly name: string;
	/** The room's messages as a store. It follows the room while {@link Room.subscribe} is held. */
	readonly timeline: Timeline;
	/** Who else is typing. Filled while the room is subscribed. */
	readonly typing: Store<readonly Participant[]>;
	/** About how many sockets are on the room; null when unknown. Filled while the room is subscribed. */
	readonly presence: Store<number | null>;

	/**
	 * What this visitor may do in the room. Filled by {@link Room.info}, and kept
	 * up to date from then on: when staff change a room that is subscribed, when a
	 * write is refused, and when the visitor becomes somebody else.
	 */
	readonly state: Store<RoomSnapshot>;

	readonly #host: RoomHost;
	readonly #state: RoomState;
	readonly #path: string;
	readonly #outbox = new Map<string, Outgoing>();
	readonly #reactions = new Map<string, { target: string; key: string; sender: string | undefined }>();
	readonly #lists = new Set<MessageList>();
	readonly #listeners = new Set<(e: FluxEvent) => void>();
	readonly #typing = new Value<readonly Participant[]>(none);
	readonly #presence = new Value<number | null>(null);
	readonly #typists = new Map<string, ReturnType<typeof setTimeout>>();
	#holds = 0;
	/** Whether the connection has the room; it lets go of it itself when refused. */
	#held = false;
	#tail: Promise<unknown> = Promise.resolve();
	#typingSent = 0;
	#typingStop: ReturnType<typeof setTimeout> | undefined;
	#read = 0;
	#wasDown = false;
	/** Which life of the room is known: null before it exists, undefined when nobody said. */
	#generation: string | null | undefined;
	/** Counts the lives seen, so that a late answer about an earlier one is told apart. */
	#lives = 0;
	/** `#lives` when the subscription was asked for. */
	#subLife = 0;
	#asking: ReturnType<typeof setTimeout> | true | undefined;

	/** @internal */
	constructor(name: string, host: RoomHost) {
		this.name = name;
		this.#host = host;
		this.#path = `/v1/boards/${encodeURIComponent(host.board)}/rooms/${encodeURIComponent(name)}`;
		this.typing = this.#typing;
		this.presence = this.#presence;
		this.#state = new RoomState(host.sessions.state, host.sessions.serverNow, () => this.info());
		this.state = this.#state;
		this.timeline = new Timeline(
			{
				read: async (q) => {
					const page = await this.#log(q, true);
					page.events.sort((a, b) => a.seq - b.seq);
					return page;
				},
				me: () => host.sessions.participant,
				isMe: (id) => host.sessions.isMe(id),
				outbox: this.#outbox,
				applied: (e) => {
					this.#spread(e);
					for (const fn of [...this.#listeners]) fn(e);
				},
				restarted: () => {
					this.#generation = undefined;
					this.#lives++;
					this.#forget();
					for (const list of this.#lists) list.restarted();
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
		const { answer: w, shared } = await this.#get<{
			head_seq: number;
			floor_seq: number;
			generation: string | null;
			write: Policy;
			react: Policy;
			closed: boolean;
			can_write: boolean;
			can_react: boolean;
			read_seq?: number | null;
		}>('', {}, options.signal, { mine: true }).catch((e: unknown) => {
			done(asFluxError(e));
			throw e;
		});
		this.#heard(w.generation, w.head_seq, life, shared);
		const info: RoomInfo = {
			headSeq: w.head_seq,
			floorSeq: w.floor_seq,
			write: w.write,
			react: w.react,
			closed: w.closed,
			canWrite: w.can_write,
			canReact: w.can_react,
			readSeq: w.read_seq ?? 0,
		};
		// There is no read position without a participant.
		done(info, w.read_seq == null ? null : (this.#host.sessions.participant?.id ?? null));
		return info;
	}

	/**
	 * Reads one page of messages with their summaries: top-level ones, or the
	 * replies of `thread`. Plain HTTP; no socket is opened. {@link Room.list} does
	 * the paging for you.
	 */
	async messages(query: MessagesQuery = {}): Promise<MessagePage> {
		const { signal, ...q } = query;
		const { answer: w } = await this.#get<{ events: WireEvent[]; head_seq?: number; next?: string | null }>(
			'/events',
			{ view: 'messages', order: 'new', ...q },
			signal,
		);
		const messages = w.events.map((e) => {
			for (const [key, id] of Object.entries(e.my_reactions ?? {})) this.#noteMine(id, e.id, key);
			return this.#message(decodeEvent(e));
		});
		return { messages, headSeq: w.head_seq ?? 0, next: w.next || null };
	}

	/**
	 * Reads the raw log, relations included: ascending after `after`, or
	 * descending before `before`; from the oldest event with neither.
	 */
	async log(query: LogQuery = {}): Promise<FluxEvent[]> {
		return (await this.#log(query, false)).events;
	}

	/** Makes a self-paging list for the comments path. Nothing is read before its `load()`. */
	list(options: ListOptions = {}): MessageList {
		const host: ListHost = {
			read: (o) => this.messages(o) as Promise<Page>,
			me: () => this.#host.sessions.participant,
			isMe: (id) => this.#host.sessions.isMe(id),
			outbox: this.#outbox,
			reactionOf: (id) => this.#reactions.get(id),
			attach: (list) => {
				this.#lists.add(list);
				return () => void this.#lists.delete(list);
			},
		};
		return new MessageList(host, options);
	}

	// Writing.

	/**
	 * Sends a message. It shows at once in the timeline and in lists as
	 * `pending`, and resolves to the stored event. When the SDK gives up it
	 * rejects and the message stays there as `failed`, for {@link Room.retry} or
	 * {@link Room.discard}.
	 */
	send(message: MessageDraft | string): Promise<FluxEvent> {
		const draft = typeof message === 'string' ? { body: message } : message;
		const o: Outgoing = {
			id: uuidv7(),
			draft: { ...draft, type: 'm.message' },
			ts: new Date().toISOString(),
			status: 'pending',
			event: null,
			error: null,
			view: null,
		};
		this.setTyping(false);
		return this.#dispatch(o);
	}

	/** Sends a failed message again, with the id it had, so it cannot end up there twice. */
	retry(id: string): Promise<FluxEvent> {
		const o = this.#outbox.get(id);
		if (!o || o.status !== 'failed') {
			return Promise.reject(new FluxError('not_found', 'no failed message has this id'));
		}
		this.#progress(o, 'pending', null);
		return this.#dispatch(o);
	}

	/**
	 * Drops a failed message from the timeline. When it failed for want of an
	 * answer the server may have it after all; it shows again then.
	 */
	discard(id: string): void {
		if (this.#outbox.get(id)?.status !== 'failed') return;
		this.#outbox.delete(id);
		this.#changed();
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
	 * Replaces what one of this participant's own messages shows: `body` and
	 * `content` together, so the one left out is gone.
	 */
	edit(target: Target, change: { body?: string; content?: Json }): Promise<FluxEvent> {
		return this.#write({ type: 'm.edit', target: idOf(target), ...change });
	}

	/** Takes away what an event shows: one's own, or anybody's for a moderator. */
	redact(target: Target): Promise<FluxEvent> {
		return this.#write({ type: 'm.redaction', target: idOf(target) });
	}

	/**
	 * Writes an event of any type, also one of the site's own. flux stores and
	 * delivers those; hear them with {@link Room.onEvent}.
	 */
	sendEvent(event: EventDraft): Promise<FluxEvent> {
		return event.type === 'm.message' ? this.send(event) : this.#write(event);
	}

	/** Moves this participant's read position forward. A seq behind it is ignored. */
	async markRead(seq: number = this.timeline.getSnapshot().headSeq): Promise<void> {
		if (seq <= this.#read) return;
		const was = this.#read;
		this.#read = seq;
		if (this.#host.socket.fire({ op: 'read', board: this.#host.board, room: this.name, seq })) return;
		try {
			await this.#authed((token) =>
				this.#host.http.once({ method: 'PUT', path: `${this.#path}/read`, body: { seq }, token }),
			);
		} catch (e) {
			if (this.#read === seq) this.#read = was;
			throw e;
		}
	}

	// Live.

	/**
	 * Follows the room live. The client's one socket is opened for the first
	 * subscription and shared by all; it closes a few seconds after the last one.
	 */
	subscribe(): Subscription {
		this.#holds++;
		if (!this.#held) {
			this.#held = true;
			this.timeline.starting();
			this.#host.socket.acquire(this.name, this.#sink);
		}

		let stop: () => void = () => {};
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
		});
		// Whoever does not look at `ready` sees the error in the timeline.
		ready.catch(() => {});

		let open = true;
		return {
			ready,
			close: () => {
				if (!open) return;
				open = false;
				stop();
				if (--this.#holds > 0) return;
				this.setTyping(false);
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
	 * Says whether this participant is typing. Call it with true on every
	 * keystroke: it is sent once per few seconds, and taken back after 5 seconds
	 * without a call or when a message is sent. Does nothing without a live
	 * subscription, or when the board has typing off.
	 */
	setTyping(on: boolean): void {
		clearTimeout(this.#typingStop);
		if (!on) {
			if (this.#typingSent > 0) this.#sayTyping(false);
			this.#typingSent = 0;
			return;
		}
		if (this.#host.sessions.state.getSnapshot().board?.features?.typing === false) return;
		if (Date.now() - this.#typingSent >= TYPING_REPEAT_MS && this.#sayTyping(true)) {
			this.#typingSent = Date.now();
		}
		this.#typingStop = setTimeout(() => this.setTyping(false), TYPING_STOP_MS);
	}

	// Inside.

	/** @internal */
	viewerChanged(): void {
		this.timeline.viewerChanged();
		for (const list of this.#lists) list.viewerChanged();
		this.#state.viewerChanged();
	}

	/** @internal */
	sessionChanged(): void {
		this.#state.invalidate();
	}

	/** @internal */
	dispose(): void {
		clearTimeout(this.#typingStop);
		this.#quiet();
		this.#state.dispose();
		if (this.#asking !== true) clearTimeout(this.#asking);
	}

	readonly #sink: RoomSink = {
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
			if (this.#host.sessions.isMe(p.id)) return;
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
		onPresence: (n) => this.#presence.set(n),
		onRoom: (change) => this.#staffChanged(change),
		onDown: () => {
			this.#quiet();
			this.#wasDown = true;
			this.timeline.down('reconnecting');
		},
		onError: (error) => {
			this.#held = false;
			this.#quiet();
			this.#state.refused(error);
			this.timeline.down('error', error);
		},
	};

	#staffChanged(change: RoomChange): void {
		if (change.deleted) {
			this.#generation = null;
			this.#lives++;
			this.#forget();
			for (const list of this.#lists) list.emptied();
			this.timeline.deleted();
		}
		this.#state.changed(change);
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
		for (const list of this.#lists) list.restarted();
		this.timeline.replaced(head);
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
		this.#read = 0;
		this.#reactions.clear();
		for (const [id, o] of this.#outbox) if (o.event) this.#outbox.delete(id);
	}

	#stopped(id: string): void {
		clearTimeout(this.#typists.get(id));
		this.#typists.delete(id);
		const now = this.#typing.getSnapshot();
		if (now.some((p) => p.id === id)) this.#typing.set(now.filter((p) => p.id !== id));
	}

	/** Forgets what only a live socket can tell. */
	#quiet(): void {
		for (const t of this.#typists.values()) clearTimeout(t);
		this.#typists.clear();
		if (this.#typing.getSnapshot().length > 0) this.#typing.set(none);
		this.#presence.set(null);
		this.#typingSent = 0;
	}

	#sayTyping(on: boolean): boolean {
		return this.#host.socket.fire({ op: 'typing', board: this.#host.board, room: this.name, on });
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
			return await this.#write(o.draft, o.id, (event) => {
				o.event = event;
				if (this.timeline.awaits(event.seq)) this.#progress(o, 'sent', null);
				else this.#outbox.delete(o.id);
			});
		} catch (e) {
			this.#progress(o, 'failed', asFluxError(e));
			throw e;
		}
	}

	/**
	 * Writes one event, after the ones before it: a room's writes go out one at a
	 * time so they are stored in the order they were made.
	 */
	#write(draft: EventDraft, id = uuidv7(), stored?: (e: FluxEvent) => void): Promise<FluxEvent> {
		const run = async () => {
			const event = await this.#deliver(encodeDraft(id, draft)).catch((e: unknown) => {
				this.#state.refused(asFluxError(e));
				throw e;
			});
			this.#state.wrote();
			stored?.(event);
			this.#spread(event);
			this.timeline.receive(event);
			this.#changed();
			return event;
		};
		const p = this.#tail.then(run, run);
		this.#tail = p.catch(() => {});
		return p;
	}

	#deliver(event: ReturnType<typeof encodeDraft>): Promise<FluxEvent> {
		const { http, sessions, socket, sendAttempts, retryDelay } = this.#host;
		const attempt = async (n: number): Promise<FluxEvent> => {
			// A socket that just failed may look open for a while: retry over HTTP.
			if (n === 0 && socket.ready) {
				try {
					return await socket.send(this.name, event);
				} catch (e) {
					if (!isFluxError(e, 'unauthenticated')) throw e;
					await sessions.renew(sessions.current?.token);
				}
			}
			const w = await this.#authed((token) =>
				http.once<{ event: WireEvent }>({
					method: 'POST',
					path: `${this.#path}/events`,
					body: event,
					token,
				}),
			);
			return decodeEvent(w.event);
		};
		return retrying(sendAttempts, retryDelay, undefined, async (n) => {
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
	}

	/** Makes a call with the session's token, and once more with a new one after a 401. */
	async #authed<T>(call: (token: string) => Promise<T>): Promise<T> {
		const { sessions } = this.#host;
		const s = await sessions.get();
		try {
			return await call(s.token);
		} catch (e) {
			if (!isFluxError(e, 'unauthenticated')) throw e;
			return call((await sessions.renew(s.token)).token);
		}
	}

	#get<T>(
		path: string,
		query: Request['query'],
		signal: AbortSignal | undefined,
		opts: { mine?: boolean; fresh?: boolean } = {},
	): Promise<{ answer: T; shared: boolean }> {
		const { http } = this.#host;
		return retrying(3, this.#host.retryDelay, signal, async () => {
			const r: Request = {
				method: 'GET',
				path: this.#path + path,
				query: query ?? {},
				fresh: opts.fresh ?? false,
				signal,
			};
			// A read that must be fresh carries the token so a shared cache lets it by.
			if (this.#host.bare() && !opts.fresh && !(opts.mine && this.#host.sessions.current)) {
				try {
					return { answer: await http.once<T>(r), shared: true };
				} catch (e) {
					if (!isFluxError(e, 'unauthenticated')) throw e;
					this.#host.refuseBare();
				}
			}
			return { answer: await this.#authed((token) => http.once<T>({ ...r, token })), shared: false };
		});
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
		for (const e of events) this.#note(e);
		return { events, head: w.head_seq ?? null };
	}

	#noteMine(id: string, target: string, key: string): void {
		this.#reactions.set(id, { target, key, sender: this.#host.sessions.participant?.id });
	}

	/** Remembers what a reaction was about: a redaction names only its id. */
	#note(e: FluxEvent): void {
		if (e.type === 'm.reaction' && e.target && e.key !== null && !e.redacted) {
			this.#reactions.set(e.id, { target: e.target, key: e.key, sender: e.sender?.id });
		}
	}

	#spread(e: FluxEvent): void {
		this.#note(e);
		if (e.sender) this.#stopped(e.sender.id);
		for (const list of this.#lists) list.receive(e, () => this.#message(e));
		if (e.type === 'm.redaction' && e.target) this.#reactions.delete(e.target);
	}

	#message(e: FluxEvent): Message {
		const me = this.#host.sessions.participant;
		const mine: string[] = [];
		if (me) {
			for (const r of this.#reactions.values()) {
				if (r.target === e.id && r.sender === me.id) mine.push(r.key);
			}
		}
		return {
			id: e.id,
			seq: e.seq,
			ts: e.ts,
			sender: e.sender,
			mine: this.#host.sessions.isMe(e.sender?.id),
			body: e.body,
			content: e.content,
			thread: e.thread,
			replyTo: e.replyTo,
			edited: e.editedSeq !== null,
			redacted: e.redacted,
			reactions: e.reactions,
			myReactions: mine,
			replyCount: e.replyCount,
			score: e.score,
			status: 'sent',
			error: null,
		};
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
