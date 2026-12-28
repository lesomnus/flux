import { EmojiList } from './emoji.ts';
import { type InitialCounts, isFresh } from './initial.ts';
import { Api } from './api.ts';
import { BoardReads, type MentionPage, type PageQuery, type RoomPage, type RoomsQuery, type UnreadQuery } from './board.ts';
import type { CountList } from './counts.ts';
import { Http } from './http.ts';
import { Blocks, call, type Member, type Membership, memberOf, nameOf, type PersonRef, type RoomDraft, type WireMember } from './people.ts';
import type { MentionList, MentionListOptions } from './mention-list.ts';
import { type FollowPage, type NotificationLevel, type NotificationPrefs, Notifications } from './notifications.ts';
import type { PagedOptions } from './paged.ts';
import { type PresenceOptions, PresenceSwitch } from './present.ts';
import { Room } from './room.ts';
import type { RoomList, RoomListOptions } from './room-list.ts';
import type { CaptchaParams, ProofSnapshot } from './proof.ts';
import { type SessionKeeper, Sessions, type SessionSnapshot } from './session.ts';
import { Connection, type ConnectionSnapshot, type SocketOptions, type WebSocketConstructor } from './socket.ts';
import type { SearchList, SearchOptions, SearchPage, SearchQuery } from './search.ts';
import { defaultStorage, loadSeed, type SeedStorage } from './storage.ts';
import type { Activity, Store } from './store.ts';
import type { TimelineOptions } from './timeline.ts';
import type { Mention, RoomCount } from './types.ts';
import { type TypingOptions, TypingSwitch } from './typing.ts';
import { Outbox, type OutboxStorage } from './unsent.ts';
import { type ListsOptions, Remembered } from './remembered.ts';
import { baseURL, checkRoom } from './util.ts';

/** What {@link createFlux} takes. */
export interface FluxOptions {
	/** Where the message server is, such as `https://flux.example.com`. */
	url: string;
	/** The id of the board. */
	board: string;
	/**
	 * What makes an anonymous visitor who they are; whoever holds it is them.
	 * Without it the SDK makes one at random and keeps it in `storage`. Null asks
	 * for no identity at all, which gives a reader on most boards. As a function it is
	 * called whenever a session is opened for an anonymous visitor; give the same each time.
	 */
	seed?: string | null | (() => string | null | Promise<string | null>);
	/**
	 * A JWT signed by the site's backend that says who the visitor is. As a
	 * function it is called whenever a session is opened or renewed, about once an
	 * hour. While it gives nothing, the visitor is anonymous and `seed` applies.
	 */
	userToken?: string | (() => string | null | undefined | Promise<string | null | undefined>);
	/** A display name to suggest for the participant. */
	name?: string;
	/** Where the made seed is kept: `localStorage` when there is one, memory otherwise. */
	storage?: SeedStorage;
	/**
	 * Where messages are kept, as plain text, until the server has them, so that a reload does not lose
	 * them: in `storage` by default. False keeps them in memory alone.
	 */
	outbox?: OutboxStorage | false;
	/**
	 * Set it when the board has public reads. Reading then takes no session, so a
	 * page of comments needs one cacheable request; the answer may be a few
	 * seconds old. When the server refuses, the SDK opens a session after all.
	 */
	publicRead?: boolean;
	/** Used in place of the global `fetch`. */
	fetch?: typeof fetch;
	/** Used in place of the global `WebSocket`. */
	WebSocket?: WebSocketConstructor;
	/**
	 * Says when the app is in the background or the device offline, for where the
	 * browser's events do not: there is no socket and lists do not `poll` meanwhile, and
	 * both catch up when that is over. Without it, the `window` is listened to.
	 */
	activity?: Store<Activity>;
	/** Keeps the session of an anonymous visitor for the next start of the app. Nothing does by default. */
	sessionKeeper?: SessionKeeper;
	/**
	 * Gets the token of a captcha, where the board asks anonymous visitors for one before they write: it
	 * shows the widget of `provider` with `siteKey`, and resolves to what the widget gives. It is called at
	 * most once at a time. Without it those visitors cannot write there. Proof of work needs nothing of the site.
	 */
	captcha?: (params: CaptchaParams) => string | Promise<string>;
	/**
	 * Where the script is that does proof of work, for a page whose Content-Security-Policy allows no worker
	 * of `blob:`. It must be of the page's own origin. False has no worker: the page then does it in pieces
	 * between other things, as it does wherever a worker cannot be had.
	 */
	proofWorker?: string | false;
	/**
	 * Whether others are told that the visitor is typing, and the visitor who else is: `{ send: false }` for
	 * who wants to keep it to themselves, `{ receive: false }` where nothing shows it. Both are on by default,
	 * and {@link Flux.typing} changes them later.
	 */
	typing?: TypingOptions;
	/**
	 * Whether the visitor is among who is here, and is told who else is, on boards that list them:
	 * `{ show: false }` asks to stay out of it, which a board may not allow, and `{ receive: false }` is for where
	 * nothing shows it. Both are on by default, and {@link Flux.presence} changes them later.
	 */
	presence?: PresenceOptions;
	/** How the socket is kept. */
	socket?: SocketOptions;
	/** How lists are kept: `{ remember: false }` has each read anew when it is shown again. */
	lists?: ListsOptions;
	/** How timelines are kept. */
	timeline?: TimelineOptions;
	/** How many times to try a write before it fails. 5 by default, which is some 5 to 15 seconds when nothing answers at once. */
	sendAttempts?: number;
	/** The first delay between tries of a request, in ms; it doubles after that. 500 by default. */
	retryDelay?: number;
}

/** A client of one board. Make one per page and share it. */
export class Flux {
	/** The board this client is for. */
	readonly board: string;
	/** Who this client is. Filled when something first needs a session, or by {@link Flux.open}. */
	readonly session: Store<SessionSnapshot>;
	/**
	 * What the board asks an anonymous visitor to prove before they write, and how far that is. A write
	 * begins it by itself and waits for it; {@link Flux.prove} does it ahead.
	 */
	readonly proof: Store<ProofSnapshot>;
	/** How the socket is doing. */
	readonly connection: Store<ConnectionSnapshot>;

	/** The board's own emoji, for `:name:` in texts and reactions. Nothing is read before its `load()`. */
	readonly emoji: EmojiList;
	/** Whom the visitor blocks. */
	readonly blocks: Blocks;
	/** The messages that are kept until the server has them. */
	readonly outbox: Outbox;
	/** Whether typing is told of, in all rooms: `flux.typing.send = false`. */
	readonly typing: TypingSwitch;
	/** Whether the visitor is among who is here, in all rooms: `flux.presence.show = false`. */
	readonly presence: PresenceSwitch;

	readonly #api: Api;
	readonly #path: string;
	readonly #belongs = new Set<(m: Membership) => void>();
	readonly #sessions: Sessions;
	readonly #socket: Connection;
	readonly #reads: BoardReads;
	readonly #http: Http;
	readonly #notifications: Notifications;
	readonly #rooms = new Map<string, Room>();
	readonly #make: (name: string) => Room;
	readonly #lists: Remembered;

	/** @internal */
	constructor(options: FluxOptions) {
		const { userToken, seed, storage } = options;
		const base = baseURL(options.url);

		const http = new Http(base, options.fetch ?? ((...args) => globalThis.fetch(...args)));
		let kept: string | undefined;
		let place: SeedStorage | undefined;
		const stored = () => (place ??= storage ?? defaultStorage());
		const sessions = new Sessions(http, options.board, {
			seed: () =>
				typeof seed === 'function' ? seed() : seed === undefined ? (kept ??= loadSeed(stored())) : seed,
			userToken: typeof userToken === 'string' ? () => userToken : userToken,
			name: options.name,
			keeper: options.sessionKeeper,
			captcha: options.captcha,
			proofWorker: options.proofWorker,
		});
		const retryDelay = options.retryDelay ?? 500;
		const api = new Api(http, sessions, { retryDelay, bare: options.publicRead ?? false });
		const path = `/v1/boards/${encodeURIComponent(options.board)}`;
		const blocks = new Blocks(api, path);
		const reads = new BoardReads(api, options.board, blocks, options.activity);
		const notifications = new Notifications(api, options.board);
		const outbox = new Outbox(options.board, () => (options.outbox === false ? null : (options.outbox ?? stored())));
		const socket = new Connection(
			`${base.replace(/^http/, 'ws')}/v1/ws`,
			options.board,
			sessions,
			{
				onRead: (room, seq) => {
					this.#rooms.get(room)?.readTo(seq);
					reads.read(room, seq);
				},
				onMention: (room, event) => reads.heard(room, event),
				onStanding: (room) => {
					for (const r of room === null ? this.#rooms.values() : [this.#rooms.get(room)]) r?.standingChanged();
					reads.reconnected();
					// Somebody blocks somebody of a conversation, and it may be this visitor in another tab.
					if (room !== null) blocks.stale();
				},
				onMembership: (m) => this.#membership(m),
			},
			options.WebSocket ?? (globalThis.WebSocket as WebSocketConstructor | undefined),
			options.socket ?? {},
			options.activity,
		);

		this.board = options.board;
		this.#http = http;
		this.#api = api;
		this.#path = path;
		this.blocks = blocks;
		this.outbox = outbox;
		this.typing = new TypingSwitch(options.typing ?? {}, () => {
			for (const room of this.#rooms.values()) room.wishesChanged();
		});
		this.presence = new PresenceSwitch(options.presence ?? {}, () => {
			for (const room of this.#rooms.values()) room.wishesChanged();
		});
		this.emoji = new EmojiList(api, options.board);
		this.session = sessions.state;
		this.proof = sessions.proof;
		this.connection = socket.state;
		this.#sessions = sessions;
		this.#socket = socket;
		this.#reads = reads;
		this.#notifications = notifications;

		const lists = (this.#lists = new Remembered(options.lists));
		this.#make = (name) =>
			new Room(name, {
				board: options.board,
				api,
				sessions,
				socket,
				timeline: options.timeline ?? {},
				sendAttempts: options.sendAttempts ?? 5,
				retryDelay,
				heard: (room, event) => reads.heard(room, event),
				read: (room, seq) => reads.read(room, seq),
				changed: (room, change) => reads.changed(room, change),
				replaced: (room) => reads.replaced(room),
				search: (room, q, query) => reads.search(q, room, query),
				joined: (room, seq) => reads.counter.joined(room, seq),
				counted: (count) => reads.counter.prime(count),
				notifications,
				blocks,
				unsent: outbox,
				typing: this.typing,
				presence: this.presence,
				membership: (room, role) => reads.membership(room, role),
				membersChanged: (room) => reads.membersChanged(room),
				memberList: (room, options) => reads.memberList(room, options),
				pagedHost: (read) => reads.pagedHost(read),
				lists,
			});
		blocks.subscribe(() => {
			for (const room of this.#rooms.values()) room.blocksChanged();
		});

		let me = sessions.participant?.id;
		let token = sessions.current?.token;
		sessions.state.subscribe(() => {
			for (const room of this.#rooms.values()) room.sessionChanged();
			const another = me !== sessions.participant?.id;
			me = sessions.participant?.id;
			if (another) {
				blocks.viewerChanged();
				for (const room of this.#rooms.values()) room.viewerChanged();
				reads.viewerChanged();
			}
			if (token === (token = sessions.current?.token)) return;
			for (const room of this.#rooms.values()) room.renewed();
		});
		let opened = false;
		let up = false;
		socket.state.subscribe(() => {
			const now = socket.state.getSnapshot().status === 'open';
			if (now && !up) {
				if (opened) reads.reconnected();
				opened = true;
			}
			up = now;
		});
	}

	/**
	 * The room of this name: 1 to 200 bytes, and not `.` or `..`. It need not
	 * exist: the first write makes it.
	 */
	room(name: string): Room {
		const wrong = checkRoom(name);
		if (wrong) throw wrong;
		let room = this.#rooms.get(name);
		if (!room) this.#rooms.set(name, (room = this.#make(name)));
		return room;
	}

	// Rooms for members.

	/**
	 * Makes a room for members, which the visitor owns: where the board has `memberRooms`. It is not tried
	 * again when no answer comes, since there may be a room then.
	 */
	async createRoom({ people = [], ...draft }: RoomDraft = {}): Promise<Room> {
		const { room } = await call<{ room: string }>(this.#api, 'POST', `${this.#path}/rooms`, { ...draft, people: people.map(nameOf) }, true);
		this.#membership({ room, role: 'owner', direct: false });
		return this.room(room);
	}

	/**
	 * Finds the conversation of the visitor with some people, or begins it: where the board has `direct`.
	 * The same people have the same one. `forbidden` when one of them blocks another.
	 */
	async openDirect(people: readonly PersonRef[]): Promise<{ room: Room; created: boolean; people: readonly Member[] }> {
		const w = await call<{ room: string; created: boolean; people: WireMember[] }>(this.#api, 'POST', `${this.#path}/direct`, { people: people.map(nameOf) });
		this.#membership({ room: w.room, role: 'member', direct: true });
		return { room: this.room(w.room), created: w.created, people: w.people.map(memberOf) };
	}

	/**
	 * Hears that the visitor was made a member of a room, was given another role in it or was taken out,
	 * by itself, an owner or the site. It keeps the socket open, and may come twice. What came while the
	 * socket was away is not told: `rooms({ mine: true })` has it.
	 */
	onMembership(listener: (m: Membership) => void): () => void {
		const entry = (m: Membership) => listener(m);
		this.#belongs.add(entry);
		const release = this.connect();
		return () => {
			this.#belongs.delete(entry);
			release();
		};
	}

	#membership(m: Membership): void {
		this.#rooms.get(m.room)?.membership(m.role);
		this.#reads.membership(m.room, m.role);
		for (const fn of [...this.#belongs]) fn(m);
	}

	// About the board.

	/**
	 * How many messages each of the rooms has, in the order asked; a room need not
	 * exist. Everything that is asked for in one go, by any part of the page, is one
	 * request for up to 100 rooms, with the names sorted so that a cache can answer.
	 */
	counts(names: readonly string[]): Promise<RoomCount[]> {
		return Promise.all(names.map((n) => this.#reads.counter.count(n)));
	}

	/** The same as a store, which follows the writes this page hears of. Nothing is read before its `refresh()`. */
	countList(names: readonly string[]): CountList {
		return this.#reads.countList(names);
	}

	/**
	 * Has the counts begin with what a server read, where nothing is known. Returns whether
	 * that will do, or `refresh()` of a list should be called as if there were none.
	 */
	primeCounts(initial: InitialCounts): boolean {
		for (const c of initial.counts) this.#reads.counter.prime(c);
		return isFresh(initial);
	}

	/**
	 * Reads one page of the board's rooms, all of them or `mine`. All of them only
	 * where the board has the feature `room_list`; `forbidden` elsewhere.
	 */
	async rooms(query: RoomsQuery = {}): Promise<RoomPage> {
		const { items, next } = await this.#reads.rooms(query.mine ? 'mine' : 'all', query);
		return { rooms: items, next };
	}

	/**
	 * The same as a self-paging store. Nothing is read before its `load()`. It is read again only when `poll`
	 * says so; with `mine` and `direct`, the visitor's conversations, that is every 30 seconds while
	 * somebody listens, since of one that is not live nobody tells what is said in it.
	 */
	roomList(options: RoomListOptions = {}): RoomList {
		return this.#reads.roomList(options.mine ? 'mine' : 'all', options);
	}

	/** Reads one page of the rooms the visitor is in that have something new, the last active first. */
	async unread(query: UnreadQuery = {}): Promise<RoomPage> {
		const { items, next } = await this.#reads.rooms('unread', query);
		return { rooms: items, next };
	}

	/**
	 * The same as a self-paging store. Of a room that is not live only mentions are
	 * told, so while somebody listens it reads again every 30 seconds, or as `poll`
	 * says, and when the visitor comes back to the page.
	 */
	unreadList(options: PagedOptions & { direct?: boolean } = {}): RoomList {
		return this.#reads.roomList('unread', options);
	}

	/** Reads one page of the messages that mention the visitor, the newest first. */
	async mentions(query: PageQuery = {}): Promise<MentionPage> {
		const { items, next } = await this.#reads.mentions(query);
		return { mentions: items, next };
	}

	/** The same as a self-paging store. New ones come in while the socket is open: see {@link Flux.connect}. */
	mentionList(options: MentionListOptions = {}): MentionList {
		return this.#reads.mentionList(options);
	}

	/**
	 * Reads one page of the messages that have all of the words, or parts of words, in
	 * any order; those in `"double quotes"` follow each other. The newest come first.
	 * `forbidden` where the board does not have the feature `search`. A page may be
	 * empty and still have a `next`.
	 */
	search(q: string, { room, ...query }: SearchQuery & { room?: string } = {}): Promise<SearchPage> {
		return this.#reads.search(q, room, query);
	}

	/** The same as a store for a search box, which waits for a pause in the typing and pages itself. */
	searchList(options: SearchOptions = {}): SearchList {
		return this.#reads.searchList(options);
	}

	/**
	 * Hears of each message that mentions the visitor, in whatever room of the
	 * board, once. It keeps the socket open. One that came while the socket was away
	 * is not told, unless its room is live; {@link Flux.mentions} has it.
	 */
	onMention(listener: (mention: Mention) => void): () => void {
		const stop = this.#reads.onMention(listener);
		const release = this.connect();
		return () => {
			stop();
			release();
		};
	}

	/**
	 * Keeps the socket open though no room is subscribed, so that mentions and read
	 * positions are heard of. Returns the function that lets go of it.
	 */
	connect(): () => void {
		return this.#socket.hold();
	}

	/**
	 * What the visitor is told of while they are not looking. `forbidden` where the
	 * board does not have the feature `notifications`, and for a reader.
	 */
	notificationPrefs(): Promise<NotificationPrefs> {
		return this.#notifications.prefs();
	}

	/** Changes it, on this board. Null goes back to what the board says. */
	setNotificationLevel(level: NotificationLevel | null): Promise<NotificationPrefs> {
		return this.#notifications.setLevel(level);
	}

	/** Reads one page of the rooms that the visitor follows. */
	follows(query: PageQuery = {}): Promise<FollowPage> {
		return this.#notifications.follows(query);
	}

	/**
	 * Has push messages for the visitor go to a browser: what its
	 * `PushSubscription.toJSON()` gives. `@lesomnus/flux-push` does all of it.
	 */
	addPushSubscription(subscription: PushSubscriptionJSON): Promise<void> {
		return this.#notifications.addPush(subscription);
	}

	/** Stops that, for whoever it was. */
	removePushSubscription(endpoint: string): Promise<void> {
		return this.#notifications.removePush(endpoint);
	}

	/** Opens a session now rather than when something needs it. */
	async open(): Promise<SessionSnapshot> {
		await this.#sessions.get();
		return this.session.getSnapshot();
	}

	/**
	 * Opens a new session in place of the current one. Call it when the visitor
	 * signs in or out, so that `userToken` is asked again.
	 */
	async renew(): Promise<SessionSnapshot> {
		await this.#sessions.renew();
		return this.session.getSnapshot();
	}

	/**
	 * Proves now what the board asks for, rather than at the first write: when the visitor begins to type,
	 * say. It does nothing where nothing is asked, and all that need it wait for the same one. When the
	 * signals of all who wait have fired, it stops.
	 */
	prove(options: { signal?: AbortSignal } = {}): Promise<void> {
		return this.#sessions.prove(options.signal);
	}

	/**
	 * Closes the socket and stops every timer. The client cannot be used after: what was being read or
	 * waited to be tried again fails with `closed`. A write that is on its way gets there, or not, as it was;
	 * messages that did not are still in the {@link Flux.outbox}, for the next client.
	 */
	close(): void {
		this.#http.close();
		this.#sessions.close();
		this.#socket.dispose();
		this.#lists.close();
		for (const room of this.#rooms.values()) room.dispose();
		this.#reads.dispose();
	}
}

/**
 * Makes a client of one board. It calls nobody until something is read, written
 * or subscribed.
 *
 * ```ts
 * const flux = createFlux({ url: 'https://flux.example.com', board: 'blog' });
 * const room = flux.room('post-42');
 * const { messages } = await room.messages({ order: 'top' });
 * await room.send('First!');
 * ```
 */
export function createFlux(options: FluxOptions): Flux {
	return new Flux(options);
}
