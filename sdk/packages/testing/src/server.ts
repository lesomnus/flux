import { createECDH, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type WebSocket, WebSocketServer } from 'ws';

// An in-memory flux server for tests, written against docs/protocol.md. It has
// one tenant, forgets everything when it stops, and can be told to misbehave.
// Only HS256 is accepted for a user token.

type Policy = 'anyone' | 'users' | 'writers';

type Moderation = 'none' | 'hold_anonymous' | 'hold_all' | 'hold_links';

export interface FakeBoard {
	id: string;
	preset?: 'comments' | 'chat';
	write?: Policy;
	react?: Policy;
	/** Who pins, of those who may write: `writers` by default, moderators included. */
	pin?: 'writers' | 'moderators';
	anonymity?: 'tenant' | 'board' | 'session' | 'off';
	publicRead?: boolean;
	/** Whether readers get the site's own ids of its users. */
	userIds?: boolean;
	typing?: boolean;
	presence?: boolean;
	/** Whether rooms tell who is in them; `off` by default. Otherwise there is the count as well. */
	presenceList?: 'off' | 'optional' | 'required';
	/** Whether all of its rooms may be listed. */
	roomList?: boolean;
	/** Whether it may be searched. */
	search?: boolean;
	/** Whether participants may follow rooms and register browsers. The fake sends no notifications. */
	notifications?: boolean | { level?: 'off' | 'mentions' | 'all'; autoFollow?: boolean };
	moderation?: {
		mode?: Moderation;
		reports?: 'anyone' | 'users' | 'off';
		/** So many reports hide a message. */
		hideAfter?: number;
		maxLinks?: number;
		/** How often one participant may send the same text. */
		repeat?: number;
	};
	/** What messages may carry; nothing without it. */
	files?: { maxBytes?: number; maxCount?: number; types?: string[]; /** `users` by default. */ upload?: Policy };
	/** How messages are drawn and what they may have in them; markdown and nothing else without it. `create` and `vote` are who may, and there are no polls without. */
	render?: {
		format?: 'plain' | 'markdown';
		images?: boolean;
		previews?: number;
		polls?: { create: Policy; vote: Policy };
		reactions?: string[];
	};
	/** Who sees rooms that do not say; `open` by default. */
	access?: 'open' | 'members';
	/** Who may make rooms for members; nobody without it. */
	memberRooms?: { create: Policy; max?: number };
	/** Who may begin conversations; nobody without it. */
	direct?: { from: 'users' | 'shared' | 'staff'; anonymous?: boolean; maxPeople?: number; staff?: 'reported' | 'all' };
	/** The blocklist: parts of words, without `*`. */
	filters?: { pattern: string; action: 'reject' | 'hold' | 'mask' }[];
	/** Against abuse. Shadow bans are not among it: a client is never told of one. */
	guard?: FakeGuard;
}

export interface FakeGuard {
	/** Seconds. */
	slowMode?: number;
	dailyMessages?: number;
	/** With `anonymous` all who did not sign in are new, and whoever did not write yet otherwise. */
	newcomers?: { anonymous?: boolean; links?: 'reject' | 'hold' | 'allow'; messages?: 'hold' | 'allow' };
	/** Holds a text of 10 letters or more once so many sent it. */
	flood?: number;
	/** A captcha takes the token `good` once, for as often as it is given; `down` has the service away. */
	challenge?: { kind: 'pow'; difficulty: number; ttl?: number } | { kind: 'captcha'; provider: string; siteKey: string; good?: string; down?: boolean } | undefined;
	hook?: (body: string) => { action: 'allow' | 'hold' } | { action: 'reject'; reason: string } | { action: 'replace'; body: string };
}

export interface FakeOptions {
	boards: FakeBoard[];
	/** `kid` -> HS256 secret. With `boards` it signs users in to those alone: ids, or how they begin and a `*`. */
	keys?: Record<string, string | { secret: string; boards?: string[] }>;
	/** How long a session lives, in ms. */
	sessionTtl?: number;
	port?: number;
	host?: string;
}

interface Participant {
	id: string;
	kind: 'anon' | 'user' | 'staff' | 'system';
	name: string;
	/** The site's own id of a user. It leaves by `named` alone, which knows whether the board shows it. */
	user?: string;
	avatar?: string;
	roles: string[];
}

interface Session {
	board: FakeBoard;
	participant: Participant | null;
	expires: number;
	/** What the site's token let it in to. */
	rooms?: string[];
	/** It did what the board asks of anonymous participants. */
	proven?: boolean;
}

interface Event {
	id: string;
	seq: number;
	type: string;
	ts: string;
	sender: { id: string; kind: string; name: string; user?: string; avatar?: string };
	body: string | null;
	content: unknown;
	target: string | null;
	thread: string | null;
	reply_to: string | null;
	key: string | null;
	relates_to: string | null;
	mentions: string[];
	edited_seq: number | null;
	redacted: boolean;
	held?: true;
	files?: Stored[];
	reactions: Record<string, number>;
	reply_count: number;
	score: number;
	/** Only for the server: `#show` makes of it what a reader gets. */
	poll?: Ballot;
	options?: number[];
	previews?: object[];
	silent?: true;
	expires_at?: string;
}

/** A poll and all its votes. */
interface Ballot {
	options: string[];
	multiple: boolean;
	named: boolean;
	results: 'always' | 'voted' | 'closed';
	closes_at: string | null;
	closed: boolean;
	/** By participant, the last one last. */
	votes: Record<string, { id: string; options: number[]; at: string; participant: { id: string; kind: string; name: string; user?: string } }>;
}

export interface FakeEmoji {
	id: string;
	name: string;
	type: string;
	bytes: Buffer;
	shared: boolean;
}

/** One file. How it is told has a link that is good now. */
class Stored {
	readonly id = randomUUID();
	bytes: Buffer | null = null;
	event: string | null = null;
	gone = false;
	readonly server: FakeServer;
	readonly board: FakeBoard;
	readonly room: string;
	readonly sender: string;
	readonly info: { name: string; size: number; type: string; width?: number; height?: number };
	constructor(server: FakeServer, board: FakeBoard, room: string, sender: string, info: Stored['info']) {
		this.server = server;
		this.board = board;
		this.room = room;
		this.sender = sender;
		this.info = info;
	}
	toJSON(): object {
		const at = `${this.server.url}/v1/boards/${this.board.id}/files/${this.id}/${encodeURIComponent(this.info.name)}`;
		const open = this.board.publicRead && !this.server.isPrivate(this.board, this.room) && !this.server.hides(this);
		return { id: this.id, ...this.info, url: open ? at : `${at}?for=get&sig=${this.server.links}` };
	}
}

interface Overrides {
	write?: Policy | null;
	react?: Policy | null;
	closed?: boolean;
	slow_mode?: number | null;
	moderation?: Moderation | null;
	access?: 'open' | 'members' | null;
	history?: 'all' | 'since_join';
	title?: string;
	/** Of a conversation, how many people it began with. */
	direct?: number;
}

/** Somebody in a room, who joined where its log was at `at`. */
interface Joined {
	role: 'member' | 'owner';
	at: number;
	since: string;
}

/** What waits for staff, or was rejected. */
interface Held {
	cause: string;
	session: Session;
	draft: Record<string, unknown>;
	event: Event;
}

interface Sanction {
	code: 'muted' | 'banned';
	/** Without it, on the whole board. */
	room?: string;
	until?: string;
}

interface Room {
	board: string;
	name: string;
	/** Which life of the room this is. */
	generation: string;
	head: number;
	floor: number;
	log: Event[];
	byId: Map<string, Event>;
	read: Map<string, number>;
	/** The last pinned last. */
	pins: string[];
	/** When it was made or last written to, in an order. */
	updated: number;
	/** event id -> who reported it */
	reports: Map<string, Set<string>>;
}

interface Client {
	ws: WebSocket;
	session: Session | null;
	subs: Set<string>;
	/** Of those, the ones that want no typing. */
	deaf: Set<string>;
	/** Those that ask not to be among who is here, and those that want no list of it. */
	hidden: Set<string>;
	blind: Set<string>;
	/** What it sent and was not taken yet. */
	waiting: { op: string; [key: string]: unknown }[];
	timer: NodeJS.Timeout | undefined;
}

class Refusal extends Error {
	readonly status: number;
	readonly code: string;
	/** `event_id`, `retry_after`, `until` */
	readonly more: Record<string, unknown>;
	constructor(status: number, code: string, message: string, more: Record<string, unknown> = {}) {
		super(message);
		this.status = status;
		this.code = code;
		this.more = more;
	}
}

const invalid = (m: string) => new Refusal(400, 'invalid', m);
const unauthenticated = (m: string) => new Refusal(401, 'unauthenticated', m);
const forbidden = (m: string) => new Refusal(403, 'forbidden', m);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_SUBS = 50;
/** So many are listed in a room, and again once there are so few. */
const MAX_LISTED = 200;
const LISTED_AGAIN = 180;
const relations = new Set(['m.reaction', 'm.edit', 'm.redaction', 'm.pin', 'm.unpin', 'm.hold', 'm.release', 'm.vote', 'm.poll_close', 'm.preview']);
const staff: Participant = { id: 'staff', kind: 'staff', name: 'staff', roles: ['moderator'] };

export class FakeServer {
	/** Where it listens, `http://127.0.0.1:port`. Set by `start()`. */
	url = '';
	/** Requests served, as `METHOD path?query`. */
	readonly requests: string[] = [];
	/** Frames received, by op. */
	readonly frames: { op: string; [key: string]: unknown }[] = [];
	sessionTtl: number;
	/** By how much its clock is ahead of the client's, in ms. `expires_at` and the ends of sanctions are by it. */
	clockAhead = 0;

	readonly #boards = new Map<string, FakeBoard>();
	readonly #keys: NonNullable<FakeOptions['keys']>;
	readonly #secret = randomBytes(32);
	readonly #sessions = new Map<string, Session>();
	readonly #rooms = new Map<string, Room>();
	#limitSubs = 0;
	/** Who is here, by room, as was told last. */
	readonly #listed = new Map<string, { all: Map<string, object>; over: boolean }>();
	readonly #clients = new Set<Client>();
	/** By room and participant. */
	readonly #members = new Map<string, Map<string, Joined>>();
	/** Who ever wrote or joined. */
	readonly #known = new Map<string, Participant>();
	/** By participant: whom they block, and since when. */
	readonly #blocks = new Map<string, Map<string, string>>();
	/** What staff set of a room, which need not have been written to. */
	readonly #overrides = new Map<string, Overrides>();
	/** By participant id. */
	/** The boards that take nothing, and why. */
	readonly #restricted = new Map<string, string>();
	readonly #sanctions = new Map<string, Sanction>();
	readonly #http: Server;
	readonly #wss: WebSocketServer;
	readonly #opts: FakeOptions;

	/** By room, the oldest first. */
	readonly #held = new Map<string, Held[]>();
	readonly #repeats = new Map<string, number>();
	/** By room and participant, when they may write again. */
	readonly #slow = new Map<string, number>();
	/** By board and participant, how many messages they wrote. */
	readonly #daily = new Map<string, number>();
	/** By room and text, who sent it. */
	readonly #texts = new Map<string, Set<string>>();
	/** Puzzles given out: whose they are, and until when. */
	readonly #puzzles = new Map<string, { participant: string; until: number }>();

	readonly #files = new Map<string, Stored>();
	/** By board. */
	readonly #emoji = new Map<string, FakeEmoji[]>();
	/** By board and participant. */
	readonly #levels = new Map<string, string>();
	/** By board and participant, then by room: since when, or null for one they stopped following. */
	readonly #follows = new Map<string, Map<string, string | null>>();
	/** The browsers registered: by board and endpoint, whose they are. */
	readonly pushes = new Map<string, { board: string; endpoint: string; participant: string }>();
	/** The key that browsers subscribe with. */
	pushKey = createECDH('prime256v1').generateKeys('base64url');
	/** Links with another number have expired. */
	links = 1;
	#failUploads = { left: 0, status: 503 };

	#lives = 0;
	#clock = 0;
	#losePeople = 0;
	#loseStanding = 0;
	#drop = 0;
	#hold = 0;
	#delayed: (() => void)[] = [];
	#lose = 0;
	#cross = { left: 0, behind: 0 };
	#fail = { left: 0, status: 503, code: 'unavailable', retryAfter: 0 };
	#limit = { left: 0, retryAfter: 0 };
	#down = false;

	constructor(opts: FakeOptions) {
		this.#opts = opts;
		this.#keys = opts.keys ?? {};
		this.sessionTtl = opts.sessionTtl ?? 3_600_000;
		for (const b of opts.boards) this.#boards.set(b.id, b);
		this.#http = createServer((req, res) => void this.#serve(req, res));
		this.#wss = new WebSocketServer({ noServer: true });
		this.#http.on('upgrade', (req, socket, head) => {
			if (this.#down || new URL(req.url ?? '/', 'http://x').pathname !== '/v1/ws') {
				socket.destroy();
				return;
			}
			this.#wss.handleUpgrade(req, socket, head, (ws) => this.#accept(ws));
		});
	}

	async start(): Promise<this> {
		const host = this.#opts.host ?? '127.0.0.1';
		await new Promise<void>((ok) => this.#http.listen(this.#opts.port ?? 0, host, ok));
		this.url = `http://${host}:${(this.#http.address() as AddressInfo).port}`;
		return this;
	}

	async stop(): Promise<void> {
		for (const c of this.#clients) c.ws.terminate();
		this.#http.closeAllConnections();
		await new Promise<void>((ok) => this.#http.close(() => ok()));
	}

	// Misbehaviour.

	/** How long a frame of a socket takes, in ms, as when the database is slow. Those after it wait, a `ping` too. */
	slow: ((frame: { op: string; [key: string]: unknown }) => number) | null = null;

	/** Loses the next `n` event deliveries, counted per receiving socket. */
	dropDeliveries(n: number): void {
		this.#drop = n;
	}

	/** Loses the next `n` `read` and `mention` frames, counted per receiving socket. */
	dropPeople(n: number): void {
		this.#losePeople = n;
	}

	/** Holds the next `n` event deliveries and then makes them in reverse. */
	reorderDeliveries(n: number): void {
		this.#hold = n;
	}

	/** Makes the deliveries held so far, in reverse. */
	releaseDeliveries(): void {
		this.#hold = 0;
		for (const f of this.#delayed.splice(0).reverse()) f();
	}

	/**
	 * Says unasked to every socket subscribed to a room where its head is, as a
	 * server does that may have missed events. `head` makes it say another one.
	 */
	tellHead(board: string, room: string, head?: number): void {
		const key = keyOf(board, room);
		for (const c of this.#clients) if (c.subs.has(key)) say(c, this.#subFrame(board, room, head));
	}

	/**
	 * Has the next `n` `sub`s overtaken by an unasked one. The answers were read
	 * `behind` events earlier.
	 */
	crossSubs(n: number, behind = 0): void {
		this.#cross = { left: n, behind };
	}

	/** Refuses the next `n` `sub`s for how often they come. */
	limitSubs(n: number): void {
		this.#limitSubs = n;
	}

	/** Stores what the next `n` POSTs of events say and cuts the connection instead of answering. */
	loseAnswers(n: number): void {
		this.#lose = n;
	}

	/** Answers the next `n` uploads of bytes with an error; the status 0 cuts the connection. */
	failUploads(n: number, status = 503): void {
		this.#failUploads = { left: n, status };
	}

	/** Has every link to a file expire that was given out, but those of boards with public reads. */
	expireLinks(): void {
		this.links++;
	}

	/** Forgets the bytes of all files. */
	loseFiles(): void {
		for (const f of this.#files.values()) f.bytes = null;
	}

	/** The files that are there. */
	get files(): { id: string; name: string; bytes: Buffer | null; event: string | null }[] {
		return [...this.#files.values()]
			.filter((f) => !f.gone)
			.map((f) => ({ id: f.id, name: f.info.name, bytes: f.bytes, event: f.event }));
	}

	/** @internal */
	hides(f: Stored): boolean {
		const e = f.event === null ? undefined : this.#rooms.get(keyOf(f.board.id, f.room))?.byId.get(f.event);
		return !e || e.held === true;
	}

	#removeFiles(which: (f: Stored) => boolean): void {
		for (const f of this.#files.values()) if (which(f)) f.gone = true;
	}

	/** Refuses the next `n` HTTP requests; `retryAfter` is in seconds. */
	failRequests(n: number, status = 503, code = 'unavailable', retryAfter = 0): void {
		this.#fail = { left: n, status, code, retryAfter };
	}

	/** Finds the next `n` writes, over HTTP or a socket, too many. */
	limitWrites(n: number, retryAfter: number): void {
		this.#limit = { left: n, retryAfter };
	}

	/** Cuts every socket, and until called with false refuses all connections. */
	outage(on: boolean): void {
		this.#down = on;
		if (on) this.cutSockets();
	}

	cutSockets(): void {
		for (const c of this.#clients) c.ws.terminate();
	}

	bye(code: 'expired' | 'slow' | 'banned' | 'shutdown'): void {
		for (const c of this.#clients) this.#bye(c, code);
	}

	/** Forgets every session token. */
	expireSessions(): void {
		this.#sessions.clear();
	}

	get sockets(): number {
		return this.#clients.size;
	}

	/** What retention does: keeps the newest `keep` events of a room. */
	retain(board: string, room: string, keep: number): void {
		const r = this.#rooms.get(keyOf(board, room));
		if (!r) return;
		r.floor = Math.max(r.floor, r.head - keep + 1);
		const gone = new Set(r.log.filter((e) => e.seq < r.floor).map((e) => e.id));
		this.#removeFiles((f) => f.event !== null && gone.has(f.event));
		r.log = r.log.filter(
			(e) =>
				!gone.has(e.id) &&
				!(e.target && gone.has(e.target) && (e.type === 'm.reaction' || e.type === 'm.edit')),
		);
		r.byId = new Map(r.log.map((e) => [e.id, e]));
	}

	/** What staff do. With `tell` false the frame about it is lost. */
	setRoom(board: string, room: string, change: Overrides, tell = true): void {
		const key = keyOf(board, room);
		this.#make(board, room);
		this.#overrides.set(key, { ...this.#overrides.get(key), ...change });
		if (tell) this.tellRoom(board, room, false);
		for (const c of this.#clients) this.#recheck(c);
	}

	/** Adds people to a room or takes them out, as staff do; the names are ids, or `user:` and the site's own. */
	setMembers(board: string, room: string, { add = [], remove = [], role }: { add?: string[]; remove?: string[]; role?: 'member' | 'owner' }): { added: string[]; removed: string[] } {
		this.#make(board, room);
		return this.#change(board, room, add.map((n) => this.#named(n)), remove.map((n) => this.#named(n)), role);
	}

	/** Finds or begins a conversation, as staff do, and gives the name of its room. */
	openDirect(board: string, people: string[]): string {
		return this.#converse(this.#boards.get(board)!, people.map((n) => this.#named(n)), null).room;
	}

	#named(name: string): string {
		if (name.startsWith('user:') && name.length > 5) return this.#pid('user', name.slice(5));
		if (!/^p_[a-z2-7]{26}$/.test(name)) throw invalid('a participant is named with its id, or with user: and the site\'s own id');
		return name;
	}

	/** People as a participant names them: those that are named by their ids have to be known. */
	#invited(names: unknown, usersOnly = false): string[] {
		const all = Array.isArray(names) ? (names as string[]) : [];
		if (all.length > 50) throw new Refusal(413, 'too_large', 'a call adds 50 people at most');
		return [...new Set(all.map((n) => {
			const id = this.#named(n);
			if (n === id && !this.#known.has(id)) throw new Refusal(404, 'not_found', `nobody here is ${id}`);
			if (usersOnly && n === id && this.#known.get(id)!.kind !== 'user') throw forbidden('no conversations with anonymous participants');
			return id;
		}))];
	}

	#in(key: string): Map<string, Joined> {
		let m = this.#members.get(key);
		if (!m) this.#members.set(key, (m = new Map()));
		return m;
	}

	#change(board: string, name: string, add: string[], remove: string[], role?: 'member' | 'owner'): { added: string[]; removed: string[] } {
		const room = this.#rooms.get(keyOf(board, name))!;
		const members = this.#in(keyOf(board, name));
		const [added, removed]: [string[], string[]] = [[], []];
		for (const id of add) {
			const was = members.get(id);
			if (!was) {
				added.push(id);
				room.read.set(id, Math.max(room.read.get(id) ?? 0, room.head));
			}
			members.set(id, { at: room.head + 1, since: new Date().toISOString(), ...was, role: role ?? was?.role ?? 'member' });
		}
		for (const id of remove) {
			if (!members.delete(id)) continue;
			removed.push(id);
			room.read.delete(id);
		}
		const direct = !!this.#overrides.get(keyOf(board, name))?.direct;
		for (const c of this.#clients) this.#recheck(c);
		for (const id of role ? add : added) this.#tellPerson(board, id, { op: 'membership', board, room: name, role: members.get(id)?.role ?? 'member', direct });
		for (const id of removed) this.#tellPerson(board, id, { op: 'membership', board, room: name, role: null, direct });
		return { added, removed };
	}

	/** Ends the subscriptions of a socket to rooms that are not for it any more. */
	#recheck(c: Client): void {
		for (const key of c.subs) {
			const [board, room] = JSON.parse(key) as [string, string];
			try {
				this.#enter(c.session!, this.#boards.get(board)!, room);
			} catch {
				c.subs.delete(key);
				say(c, { op: 'unsub', board, room, code: 'not_member' });
				this.#presence(key);
			} finally {
				// It may be somebody else since.
				this.#presence(key, c, true);
			}
		}
	}

	isPrivate(board: FakeBoard, name: string): boolean {
		const key = keyOf(board.id, name);
		if (name.startsWith('~') && !this.#rooms.has(key)) return true;
		return (this.#overrides.get(key)?.access ?? board.access ?? 'open') === 'members';
	}

	/** What a session is in a room, or null for an open one; it throws where it may not be. */
	#enter(session: Session | null, board: FakeBoard, name: string): { role: 'member' | 'owner'; floor: number } | null {
		if (!this.isPrivate(board, name)) return null;
		if (!session) throw unauthenticated('a session is needed');
		const key = keyOf(board.id, name);
		const o = this.#overrides.get(key);
		const m = session.participant && this.#members.get(key)?.get(session.participant.id);
		if (session.participant && session.rooms?.includes(name) && !o?.direct) return { role: m?.role ?? 'member', floor: 1 };
		if (!m) throw new Refusal(403, 'not_member', 'the room is for its members');
		return { role: m.role, floor: o?.history === 'since_join' ? m.at : 1 };
	}

	/** The first seq that a session reads of a room; null when that is nothing. */
	#floor(session: Session | null, board: FakeBoard, name: string): number | null {
		try {
			return this.#enter(session, board, name)?.floor ?? 1;
		} catch {
			return null;
		}
	}

	#peopleOf(board: FakeBoard, key: string): object[] {
		return [...(this.#members.get(key) ?? [])]
			.sort(([x], [y]) => (x < y ? -1 : 1))
			.map(([id, m]) => {
				const { kind = null, name = null, user } = this.#known.get(id) ?? {};
				return named(board, { id, kind, name, ...(user === undefined ? {} : { user }), role: m.role, joined_at: m.since });
			});
	}

	/** What a room says about who is in it. */
	#facts(session: Session | null, board: FakeBoard, name: string): object {
		const key = keyOf(board.id, name);
		const { history = 'all', title = '', direct } = this.#overrides.get(key) ?? {};
		const inside = this.isPrivate(board, name);
		return {
			access: inside ? 'members' : 'open', history, title,
			role: inside ? this.#enter(session, board, name)!.role : null,
			direct: direct ? { people: this.#peopleOf(board, key) } : null,
		};
	}

	#blocking(a: string, b: string): boolean {
		return !!this.#blocks.get(a)?.has(b) || !!this.#blocks.get(b)?.has(a);
	}

	/** Whether it is a conversation of two of whom one blocks the other. */
	#isBlocked(key: string, me: string): boolean {
		if (!this.#overrides.get(key)?.direct) return false;
		const people = [...(this.#members.get(key)?.keys() ?? [])];
		return people.length === 2 && people.some((p) => p !== me && this.#blocking(p, me));
	}

	#converse(board: FakeBoard, people: string[], by: Participant | null): { room: string; created: boolean; people: object[] } {
		if (people.length < 2) throw invalid('a conversation takes somebody else');
		if (people.length > (board.direct?.maxPeople ?? 8)) throw new Refusal(413, 'too_large', 'the board has no conversations of so many');
		const name = `~dm-${createHmac('sha256', board.id).update([...people].sort().join('\0')).digest('hex').slice(0, 32)}`;
		const key = keyOf(board.id, name);
		const created = !this.#rooms.has(key);
		if (created) {
			if (by && board.direct?.from === 'staff') throw forbidden('staff begins the conversations of the board');
			if (people.some((a) => people.some((b) => this.#blocking(a, b)))) throw forbidden('one of the people blocks another');
			const shares = (a: string, b: string) =>
				[...this.#members].some(([k, m]) => m.has(a) && m.has(b) && !this.#overrides.get(k)?.direct && (JSON.parse(k) as string[])[0] === board.id);
			if (by && board.direct?.from === 'shared' && people.some((p) => p !== by.id && !shares(by.id, p))) throw forbidden('you are in no room with one of the people');
			this.#make(board.id, name);
			this.#overrides.set(key, { access: 'members', history: 'since_join', direct: people.length });
		}
		this.#change(board.id, name, created || people.length === 2 || !by ? people : [by.id], []);
		return { room: name, created, people: this.#peopleOf(board, key) };
	}

	/** Rooms that participants make, conversations and blocks. */
	#social(method: string, what: string, session: Session | null, whom: string | undefined, body: Record<string, unknown>, q: URLSearchParams): unknown {
		if (!session) throw unauthenticated('a session is needed');
		const { board, participant: me } = session;
		if (!me) throw forbidden('the session has no participant');
		switch (`${method} ${what}`) {
			case 'POST rooms': {
				this.#mayChange(session, null);
				if (!board.memberRooms || !allowed(board.memberRooms.create, me)) throw forbidden('the board does not let you make rooms');
				const title = String(body['title'] ?? '');
				if (Buffer.byteLength(title) > 200) throw invalid('title');
				const people = this.#invited(body['people']).filter((p) => p !== me.id);
				if (people.some((p) => this.#blocking(p, me.id))) throw forbidden('one of the people blocks another');
				const owned = [...this.#members].filter(([k, m]) => m.get(me.id)?.role === 'owner' && (JSON.parse(k) as string[])[0] === board.id);
				if (owned.length >= (board.memberRooms.max ?? 20)) throw new Refusal(413, 'too_large', 'you own too many rooms');
				const room = `~${randomBytes(13).toString('hex')}`;
				this.#known.set(me.id, me);
				this.#make(board.id, room);
				this.#overrides.set(keyOf(board.id, room), { access: 'members', history: body['history'] === 'since_join' ? 'since_join' : 'all', title });
				this.#change(board.id, room, [me.id], [], 'owner');
				this.#change(board.id, room, people, []);
				return { room };
			}
			case 'POST direct': {
				this.#mayChange(session, null);
				if (!board.direct || (me.kind !== 'user' && !board.direct.anonymous)) throw forbidden('the board has no conversations for you');
				this.#known.set(me.id, me);
				return this.#converse(board, [...new Set([...this.#invited(body['people'], !board.direct.anonymous), me.id])], me);
			}
			case 'GET blocks': {
				const all = [...(this.#blocks.get(me.id) ?? [])].sort(([x], [y]) => (x < y ? -1 : 1));
				const { page, next } = cut(all, q, ([id]) => id);
				return { blocks: page.map(([id, at]) => ({ id, name: this.#known.get(id)?.name ?? null, at })), next };
			}
			case 'PUT blocks':
			case 'DELETE blocks': {
				const id = this.#named(whom ?? '');
				if (id === me.id) throw invalid('that is you');
				const mine = this.#blocks.get(me.id) ?? new Map<string, string>();
				this.#blocks.set(me.id, mine);
				if (method === 'DELETE') mine.delete(id);
				else if (!mine.has(id)) mine.set(id, new Date().toISOString());
				for (const [key, m] of this.#members) {
					const [of, room] = JSON.parse(key) as [string, string];
					if (of !== board.id || !this.#overrides.get(key)?.direct || m.size !== 2 || !m.has(id) || !m.has(me.id)) continue;
					for (const c of this.#clients) if ([id, me.id].includes(c.session?.participant?.id ?? '') && c.session!.board === board) this.#standing(c, room);
				}
				return undefined;
			}
		}
		throw new Refusal(404, 'not_found', 'no such path');
	}

	/** Refuses who is banned or muted, and everybody on a board that is restricted. */
	#mayChange({ board, participant }: Session, room: string | null): void {
		this.#refuseRestricted(board);
		this.#admit(participant, room, true);
	}

	#manage(method: string, session: Session, name: string, whom: string | undefined, body: Record<string, unknown>, q: URLSearchParams): unknown {
		const { board, participant: me } = session;
		if (!me) throw forbidden('the session has no participant');
		const role = this.#enter(session, board, name)?.role;
		const key = keyOf(board.id, name);
		const owns = () => {
			if (!board.memberRooms || role !== 'owner') throw forbidden('only owners change the room');
			this.#mayChange(session, name);
		};
		if (method === 'PATCH') {
			if (typeof body['title'] !== 'string' || Buffer.byteLength(body['title']) > 200) throw invalid('title');
			owns();
			this.#overrides.set(key, { ...this.#overrides.get(key), title: body['title'] });
			this.tellRoom(board.id, name, false);
			return undefined;
		}
		if (!role) throw forbidden('the room is not one of members');
		if (method === 'GET') {
			const { page, next } = cut(this.#peopleOf(board, key) as { id: string }[], q, (m) => m.id);
			return { members: page, next };
		}
		const direct = this.#overrides.get(key)?.direct;
		if (method === 'POST') {
			owns();
			const people = this.#invited(body['people']);
			if (people.length === 0) throw invalid('people are 1 to 50');
			if (direct) throw forbidden('the people of a conversation do not change');
			if (people.some((p) => this.#blocking(p, me.id))) throw forbidden('one of the people blocks another');
			return this.#change(board.id, name, people, [], body['role'] as 'member' | undefined);
		}
		const id = whom === 'me' ? me.id : this.#named(whom ?? '');
		if (id !== me.id) owns();
		if (direct === 2) throw forbidden('the people of a conversation do not change');
		return this.#change(board.id, name, [], [id]);
	}

	/** Has the board take nothing from anybody but redactions, and with null as before. As the server, it tells nobody. */
	restrictBoard(board: string, reason: string | null = 'billing'): void {
		if (reason === null) this.#restricted.delete(board);
		else this.#restricted.set(board, reason);
	}

	deleteRoom(board: string, room: string, tell = true): void {
		this.#rooms.delete(keyOf(board, room));
		this.#held.delete(keyOf(board, room));
		this.#removeFiles((f) => f.board.id === board && f.room === room);
		this.#overrides.delete(keyOf(board, room));
		this.#members.delete(keyOf(board, room));
		if (tell) this.tellRoom(board, room, true);
	}

	#make(board: string, name: string): Room {
		const key = keyOf(board, name);
		let r = this.#rooms.get(key);
		if (!r) {
			r = { board, name, generation: `g${++this.#lives}`, head: 0, floor: 1, log: [], byId: new Map(), read: new Map(), pins: [], updated: ++this.#clock, reports: new Map() };
			this.#rooms.set(key, r);
		}
		return r;
	}

	/** Bans or mutes a participant, or with null lets them be again. */
	restrict(participant: string, sanction: Sanction | null): void {
		const of = (sanction ?? this.#sanctions.get(participant))?.room ?? null;
		if (sanction) this.#sanctions.set(participant, sanction);
		else this.#sanctions.delete(participant);
		for (const c of this.#clients) {
			const who = c.session;
			if (who?.participant?.id !== participant) continue;
			if (sanction?.code === 'banned' && (of === null || c.subs.has(keyOf(who.board.id, of)))) {
				this.#bye(c, 'banned', { room: of, until: sanction.until ?? null });
			} else {
				this.#standing(c, of);
			}
		}
	}

	/** Gives a participant roles on the board, as staff do, or takes them. */
	setRoles(participant: string, roles: string[]): void {
		for (const s of this.#sessions.values()) if (s.participant?.id === participant) s.participant.roles = roles;
		for (const c of this.#clients) if (c.session?.participant?.id === participant) this.#standing(c, null);
	}

	#standing(c: Client, room: string | null): void {
		if (this.#loseStanding > 0) this.#loseStanding--;
		else say(c, { op: 'standing', board: c.session!.board.id, room });
	}

	/** Loses the next `n` `standing` frames. */
	dropStanding(n: number): void {
		this.#loseStanding = n;
	}

	/** Erases what a participant wrote, as staff do for who asks for it. */
	erase(participant: string): void {
		for (const r of this.#rooms.values()) {
			const theirs = r.log.filter((e) => e.sender.id === participant);
			for (const e of theirs) {
				if (!e.redacted && (!relations.has(e.type) || e.type === 'm.reaction')) {
					this.#byStaff(r.board, r.name, 'm.redaction', e.id, { reason: 'erased' });
				}
				const { user: _, ...sender } = e.sender;
				e.sender = { ...sender, id: 'erased', name: 'erased' };
			}
		}
	}

	/** Has people write messages, without the way over the network. Whoever is there hears them. */
	say(board: string, room: string, messages: { name: string; body: string }[]): void {
		for (const { name, body } of messages) {
			const participant: Participant = { id: this.#pid('user', name), kind: 'user', name, user: name, roles: [] };
			const session = { board: this.#boards.get(board)!, participant, expires: Infinity };
			this.#write(session, room, { id: randomUUID(), type: 'm.message', body }, true);
		}
	}

	/** Has the site write a message, as `POST …/messages` of the administration does. */
	sayAs(board: string, room: string, as: { id?: string; name: string; avatar?: string }, body: string, more: object = {}): void {
		const participant: Participant = { id: as.id ? `system:${as.id}` : 'system', kind: 'system', name: as.name, roles: [], ...(as.avatar ? { avatar: as.avatar } : {}) };
		this.#write({ board: this.#boards.get(board)!, participant, expires: Infinity }, room, { id: randomUUID(), type: 'm.message', body, ...more }, true);
	}

	/** Says what is behind the links of a message, as the server does a moment after it. The fake looks at none itself. */
	preview(board: string, room: string, target: string, previews: object[]): void {
		this.#byStaff(board, room, 'm.preview', target, { previews });
	}

	closePoll(board: string, room: string, target: string): void {
		this.#byStaff(board, room, 'm.poll_close', target);
	}

	/** Redacts the messages whose time is over, which the server does some time after. */
	sweep(): void {
		for (const r of this.#rooms.values()) {
			for (const e of [...r.log]) {
				if (!e.redacted && e.expires_at && Date.parse(e.expires_at) <= Date.now() + this.clockAhead) {
					this.#byStaff(r.board, r.name, 'm.redaction', e.id, { reason: 'expired' });
				}
			}
		}
	}

	/** Gives a board an emoji. */
	addEmoji(board: string, name: string, bytes: Buffer, type = 'image/png'): void {
		const all = (this.#emoji.get(board) ?? []).filter((e) => e.name !== name);
		this.#emoji.set(board, [...all, { id: randomUUID(), name, bytes, type, shared: false }].sort((x, y) => (x.name < y.name ? -1 : 1)));
	}

	#renderOf(board: FakeBoard, who: Participant | null, reader: boolean): object {
		const { format = 'markdown', images = false, previews = 0, polls, reactions } = board.render ?? {};
		const may = (p: Policy) => (who || !reader ? allowed(p, who) : p === 'anyone');
		const render = { format, images, previews, reactions: reactions?.length ? reactions : null, polls: polls ? { create: may(polls.create), vote: may(polls.vote) } : null };
		return { render, content: render }; // The old name, until v0.2.0.
	}

	#isClosed(p: Ballot): boolean {
		return p.closed || (p.closes_at !== null && Date.parse(p.closes_at) <= Date.now() + this.clockAhead);
	}

	/** An event as a reader gets it, with `whole` what they voted as well. */
	#show(room: string, e: Event, viewer: string | undefined, whole = false): object {
		const { poll, options, ...found } = e;
		const rest = { ...found, sender: named(this.#boards.get(JSON.parse(room)[0])!, e.sender) };
		if (poll && !e.redacted) {
			const { votes, ...rules } = poll;
			const mine = viewer === undefined ? undefined : votes[viewer];
			const closed = this.#isClosed(poll);
			const shown = closed || poll.results === 'always' || (whole && poll.results === 'voted' && mine);
			const all = Object.values(votes);
			return {
				...rest,
				poll: { ...rules, closed, votes: shown ? poll.options.map((_, i) => all.filter((v) => v.options.includes(i)).length) : null, voters: all.length },
				...(whole && mine ? { my_vote: { id: mine.id, options: mine.options } } : {}),
			};
		}
		if (!options) return rest;
		const of = this.#rooms.get(room)?.byId.get(e.type === 'm.vote' ? e.target! : e.relates_to!)?.poll;
		if (!of || e.sender.id === viewer) return { ...rest, options };
		return { ...rest, ...(of.named ? {} : { sender: { id: 'voter', kind: 'anon', name: 'voter' } }), ...(of.results === 'always' ? { options } : {}) };
	}

	redactByStaff(board: string, room: string, target: string): void {
		this.#byStaff(board, room, 'm.redaction', target);
	}

	#byStaff(board: string, room: string, type: string, target: string, content?: unknown): void {
		const session = { board: this.#boards.get(board)!, participant: staff, expires: Infinity };
		this.#write(session, room, { id: randomUUID(), type, target, content }, true);
	}

	/** Why something waits, as staff are told. */
	causeOf(board: string, room: string, id: string): string | undefined {
		return this.#held.get(keyOf(board, room))?.find((h) => h.event.id === id)?.cause;
	}

	/** Changes what a board does against abuse. Sessions that are open are asked for a new challenge as well. */
	setGuard(board: string, guard: FakeGuard): void {
		const b = this.#boards.get(board)!;
		b.guard = { ...b.guard, ...guard };
	}

	/** Has every puzzle given out expire. */
	expirePuzzles(): void {
		this.#puzzles.clear();
	}

	/** The ids of what waits in a room, the oldest first. */
	waiting(board: string, room: string): string[] {
		return (this.#held.get(keyOf(board, room)) ?? []).filter((h) => !h.event.redacted).map((h) => h.event.id);
	}

	/** Lets something through that waits. */
	approve(board: string, room: string, id: string): void {
		const h = this.#takeHeld(board, room, id);
		this.#write(h.session, room, h.draft, true);
	}

	/** Erases something that waits; its sender sees that it was. */
	reject(board: string, room: string, id: string): void {
		const h = this.#takeHeld(board, room, id);
		Object.assign(h.event, { redacted: true, body: null, content: null, files: undefined });
		this.#removeFiles((f) => f.event === id);
		this.#held.get(keyOf(board, room))!.push(h);
	}

	#takeHeld(board: string, room: string, id: string): Held {
		const all = this.#held.get(keyOf(board, room)) ?? [];
		const i = all.findIndex((h) => h.event.id === id && !h.event.redacted);
		if (i < 0) throw new Error('nothing with this id waits');
		return all.splice(i, 1)[0]!;
	}

	/** Has reports of a message count no more, and shows it again. */
	dismiss(board: string, room: string, id: string): void {
		const r = this.#rooms.get(keyOf(board, room))!;
		r.reports.delete(id);
		if (r.byId.get(id)?.held) this.#byStaff(board, room, 'm.release', id);
	}

	/** Tells the sockets on a room what became of it. */
	tellRoom(board: string, room: string, deleted: boolean): void {
		const { write, react, closed, slow_mode } = this.#policy(this.#boards.get(board)!, room);
		for (const c of this.#clients) {
			if (c.subs.has(keyOf(board, room))) say(c, { op: 'room', board, room, write, react, closed, slow_mode, deleted });
		}
	}

	#policy(board: FakeBoard, room: string): { write: Policy; react: Policy; closed: boolean; moderation: Moderation; slow_mode: number } {
		const o = this.#overrides.get(keyOf(board.id, room)) ?? {};
		return {
			write: o.write ?? board.write ?? 'anyone',
			react: o.react ?? board.react ?? 'anyone',
			closed: o.closed ?? false,
			moderation: o.moderation ?? board.moderation?.mode ?? 'none',
			slow_mode: o.slow_mode ?? board.guard?.slowMode ?? 0,
		};
	}

	/** Refuses who is banned, or with `mutes` muted, from the room or, without one, the board. */
	#admit(who: Participant | null, room: string | null, mutes: boolean): void {
		const s = who && this.#sanctions.get(who.id);
		if (!s || (s.room !== undefined && s.room !== room) || (s.code === 'muted' && !mutes)) return;
		if (s.until && Date.parse(s.until) <= Date.now() + this.clockAhead) return;
		throw new Refusal(403, s.code, `you are ${s.code} here`, { until: s.until });
	}

	#refused(who: Participant | null, room: string): object | null {
		try {
			this.#admit(who, room, true);
			return null;
		} catch (e) {
			const { code, more } = e as Refusal;
			return { code, until: more['until'] ?? null };
		}
	}

	// HTTP.

	async #serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? '/', 'http://x');
		res.setHeader('Access-Control-Allow-Origin', '*');
		res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
		res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE');
		if (req.method === 'OPTIONS') return void res.writeHead(204).end();
		this.requests.push(`${req.method} ${url.pathname}${url.search}`);
		if (this.#down) return void req.socket.destroy();

		try {
			if (this.#fail.left > 0) {
				this.#fail.left--;
				throw new Refusal(this.#fail.status, this.#fail.code, 'told to fail', {
					retry_after: this.#fail.retryAfter || undefined,
				});
			}
			const bytes = await readBody(req);
			const file = /^\/v1\/boards\/([^/]+)\/files\/([^/]+)(\/[^/]+)?$/.exec(url.pathname);
			const emoji = /^\/v1\/boards\/([^/]+)\/emoji\/([^/]+)$/.exec(url.pathname);
			if (emoji) {
				const e = this.#emoji.get(emoji[1]!)?.find((x) => x.id === emoji[2]);
				if (!e) throw new Refusal(404, 'not_found', 'no such emoji');
				return void res.writeHead(200, { 'Content-Type': e.type }).end(e.bytes);
			}
			if (file) return this.#serveFile(req, res, this.#files.get(file[2]!), url.searchParams, bytes);
			const text = bytes.toString();
			let body: Record<string, unknown> = {};
			if (text) {
				try {
					body = JSON.parse(text);
				} catch {
					throw invalid('the body is not JSON');
				}
			}
			const answer = this.#route(req, url, body, res);
			if (req.method === 'POST' && url.pathname.endsWith('/events') && this.#lose > 0) {
				this.#lose--;
				return void req.socket.destroy();
			}
			if (answer === undefined) return void res.writeHead(204).end();
			res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer));
		} catch (e) {
			const r = e instanceof Refusal ? e : new Refusal(503, 'unavailable', String(e));
			res
				.writeHead(r.status, { 'Content-Type': 'application/json' })
				.end(JSON.stringify({ error: { code: r.code, message: r.message, ...r.more } }));
		}
	}

	#route(req: IncomingMessage, url: URL, body: Record<string, unknown>, res: ServerResponse): unknown {
		if (req.method === 'POST' && url.pathname === '/v1/session') return this.#openSession(body);
		if (req.method === 'POST' && (url.pathname === '/v1/session/challenge' || url.pathname === '/v1/session/proof')) {
			const token = req.headers.authorization?.slice(7) ?? '';
			const s = this.#session(token);
			return url.pathname.endsWith('proof') ? this.#prove(token, s, body) : { challenge: this.#challenge(s) };
		}

		const b = /^\/v1\/boards\/([^/]+)\/(counts|rooms|unread|mentions|search|notifications|follows|push|emoji|direct|blocks)(?:\/([^/]+))?$/.exec(url.pathname);
		const report = /^(.+\/events)\/([^/]+)\/report$/.exec(url.pathname);
		const poll = /^(.+\/events)\/([^/]+)\/(poll|votes)$/.exec(url.pathname);
		const related = /^(.+\/events)\/([^/]+)\/relations$/.exec(url.pathname);
		const m = /^\/v1\/boards\/([^/]+)\/rooms\/([^/]+)(\/events|\/members(?:\/[^/]+)?|\/follow|\/presence|\/read|\/held|\/search|\/files(?:\/[^/]+)?)?$/.exec(report?.[1] ?? poll?.[1] ?? related?.[1] ?? url.pathname);
		if (!m && !b) throw new Refusal(404, 'not_found', 'no such path');
		const board = this.#boards.get(decodeURIComponent((m ?? b)![1]!));
		if (!board) throw new Refusal(404, 'not_found', 'no such board');

		const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
		let session: Session | null = null;
		if (token !== undefined) session = this.#session(token);
		else if (!(board.publicRead && req.method === 'GET')) throw unauthenticated('no session');
		if (session && session.board.id !== board.id) throw forbidden('the session is for another board');
		if (req.method === 'GET') {
			const shared = board.publicRead && !session && !url.pathname.endsWith('/held');
			res.setHeader('Vary', 'Authorization');
			res.setHeader('Cache-Control', shared ? 'public, max-age=2' : 'private, no-store');
		}

		const q = url.searchParams;
		if (b && (b[2] === 'direct' || b[2] === 'blocks' || (b[2] === 'rooms' && req.method === 'POST'))) {
			return this.#social(req.method!, b[2]!, session, b[3] && decodeURIComponent(b[3]), body, q);
		}
		if (!m && ['notifications', 'follows', 'push'].includes(b![2]!)) return this.#notify(req.method!, b![2]!, session, null, body, q);
		if (!m) {
			if (req.method !== 'GET') throw new Refusal(404, 'not_found', 'no such path');
			if (!session && (b![2] === 'unread' || b![2] === 'mentions')) throw unauthenticated('no session');
			return this.#readBoard(board, b![2]!, session, q);
		}
		const name = decodeURIComponent(m[2]!);
		const floor = this.#enter(session, board, name)?.floor ?? 1;
		if (m[3]?.startsWith('/members') || (req.method === 'PATCH' && !m[3])) {
			if (!session) throw unauthenticated('a session is needed');
			return this.#manage(req.method!, session, name, m[3]?.slice(9) && decodeURIComponent(m[3].slice(9)), body, q);
		}
		if (m[3] === '/follow') return this.#notify(req.method!, 'follow', session, name, body, q);
		if (report) return this.#report(session!, name, decodeURIComponent(report[2]!));
		if (poll) return this.#readPoll(board, name, poll[2]!, poll[3]!, session?.participant?.id, q);
		if (related && req.method === 'GET') return this.#readRelations(board, name, decodeURIComponent(related[2]!), floor, session?.participant?.id, q);
		const file = /^\/files\/(.+)$/.exec(m[3] ?? '')?.[1];
		if (file && req.method === 'GET') {
			const f = this.#files.get(file);
			if (!f || f.gone || f.event === null || f.room !== name || (this.hides(f) && f.sender !== session?.participant?.id)) {
				throw new Refusal(404, 'not_found', 'no such file');
			}
			return { file: f };
		}
		switch (`${req.method} ${m[3] ?? ''}`) {
			case 'GET /search':
				q.set('room', name);
				return this.#readBoard(board, 'search', session, q);
			case 'POST /files':
				return this.#askFile(session!, name, body);
			case 'GET ': {
				const r = this.#rooms.get(keyOf(board.id, name));
				const { write, react, closed, moderation, slow_mode } = this.#policy(board, name);
				const who = session?.participant ?? null;
				const may = this.#may(board, name, who);
				return {
					head_seq: r?.head ?? 0,
					floor_seq: Math.max(r?.floor ?? 1, floor),
					generation: r?.generation ?? null,
					...this.#facts(session, board, name),
					write,
					react,
					moderation,
					closed,
					...this.#renderOf(board, who, true),
					...may,
					can_pin: may.can_write && allowed(board.pin ?? 'writers', who),
					messages: r ? countOf(r) : 0,
					last_activity: r?.log.at(-1)?.ts ?? null,
					pins: (r?.pins ?? [])
						.map((id) => r!.byId.get(id))
						.filter((e) => e && !e.held && e.seq >= floor)
						.map((e) => this.#show(keyOf(board.id, name), e!, who?.id, true))
						.reverse(),
					refused: this.#refused(who, name),
					slow_mode,
					slow_wait: session ? this.#slowWait(session, name) : 0,
					read_seq: session?.participant ? (r?.read.get(session.participant.id) ?? 0) : null,
				};
			}
			case 'GET /presence': {
				const here = this.#listed.get(keyOf(board.id, name));
				return {
					count: counts(board) ? [...this.#clients].filter((c) => c.subs.has(keyOf(board.id, name))).length : null,
					participants: (board.presenceList ?? 'off') === 'off' ? null : [...(here?.all.values() ?? [])],
					truncated: here?.over ?? false,
				};
			}
			case 'GET /events': {
				const limit = Math.min(200, intOf(q, 'limit') ?? 50);
				if (limit < 1) throw invalid('limit');
				const r = this.#rooms.get(keyOf(board.id, name));
				const log = (r?.log ?? []).filter((e) => e.seq >= floor);
				if ((q.get('view') ?? 'messages') === 'log') {
					return {
						events: conceal(readLog(log, q, limit).events, log, session?.participant?.id, (e, v) => this.#show(keyOf(board.id, name), e, v)),
						head_seq: r?.head ?? 0,
						floor_seq: Math.max(r?.floor ?? 1, floor),
						generation: r?.generation ?? null,
					};
				}
				const page = readMessages(log, q, limit, session?.participant?.id);
				const events = conceal(page.events, log, session?.participant?.id, (e, v) => this.#show(keyOf(board.id, name), e, v, true));
				return { ...page, events, head_seq: r?.head ?? 0, generation: r?.generation ?? null };
			}
			case 'POST /events':
				return this.#write(session!, name, body);
			case 'GET /held': {
				if (!session) throw unauthenticated('no session');
				const me = session.participant?.id;
				if (!me) throw forbidden('the session has no participant');
				const mine = (this.#held.get(keyOf(board.id, name)) ?? []).filter((h) => h.event.sender.id === me);
				return { events: mine.map((h) => this.#show(keyOf(board.id, name), h.event, me) as Event).sort((x, y) => (x.ts < y.ts ? 1 : -1)).slice(0, 50) };
			}
			case 'PUT /read': {
				return { read_seq: this.#markRead(session!, name, Number(body['seq'])) };
			}
		}
		throw new Refusal(404, 'not_found', 'no such path');
	}

	#notify(method: string, what: string, session: Session | null, room: string | null, body: Record<string, unknown>, q: URLSearchParams): unknown {
		if (!session) throw unauthenticated('a session is needed');
		const { board, participant } = session;
		if (method === 'DELETE' && what === 'push') {
			this.pushes.delete(`${board.id}\0${body['endpoint']}`);
			return { subscribed: false };
		}
		if (!participant) throw forbidden('the session has no participant');
		if (!board.notifications) throw forbidden('the board has no notifications');
		if (board.anonymity === 'session' && participant.kind === 'anon') throw forbidden('the board makes somebody new of a visitor every time');
		const own = typeof board.notifications === 'object' ? board.notifications : {};
		const key = keyOf(board.id, participant.id);
		if (method !== 'GET') this.#admit(participant, null, false);
		const follows = this.#follows.get(key) ?? new Map<string, string | null>();
		this.#follows.set(key, follows);
		switch (`${method} ${what}`) {
			case 'PUT notifications': {
				const level = body['level'];
				if (level === null) this.#levels.delete(key);
				else if (level === 'off' || level === 'mentions' || level === 'all') this.#levels.set(key, level);
				else throw invalid('level');
			}
			// falls through
			case 'GET notifications': {
				const usual = own.level ?? 'all';
				return { level: this.#levels.get(key) ?? usual, default: usual, auto_follow: own.autoFollow ?? false, push: { key: this.pushKey } };
			}
			case 'GET follows': {
				const all = [...follows].flatMap(([room, since]) => (since ? [{ room, since }] : []));
				const { page, next } = cut(all.sort((x, y) => (x.room < y.room ? -1 : 1)), q, (f) => f.room);
				return { follows: page, next };
			}
			case 'PUT follow':
				if (typeof body['following'] !== 'boolean') throw invalid('following');
				if (!body['following']) follows.set(room!, null);
				else if (!follows.get(room!)) follows.set(room!, new Date().toISOString());
			// falls through
			case 'GET follow':
				return { following: !!follows.get(room!) };
			case 'POST push': {
				const { endpoint, keys } = body as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
				if (!endpoint || !keys?.p256dh || !keys.auth) throw invalid('endpoint');
				this.pushes.set(`${board.id}\0${endpoint}`, { board: board.id, endpoint, participant: participant.id });
				return { subscribed: true };
			}
		}
		throw new Refusal(404, 'not_found', 'no such path');
	}

	#readPoll(board: FakeBoard, name: string, id: string, what: string, me: string | undefined, q: URLSearchParams): unknown {
		const e = this.#rooms.get(keyOf(board.id, name))?.byId.get(id);
		if (!e?.poll || e.redacted || e.held) throw new Refusal(404, 'not_found', 'no such poll in the room');
		const { poll, my_vote } = this.#show(keyOf(board.id, name), e, me, true) as { poll: { votes: number[] | null }; my_vote?: object };
		if (what === 'poll') return { poll, my_vote: my_vote ?? null };
		if (!e.poll.named || !poll.votes) throw forbidden('the poll does not say who voted, or not yet');
		const { page, next } = cut(Object.values(e.poll.votes).reverse(), q, (v) => v.id);
		return { votes: page.map(({ id: _, participant, ...v }) => ({ ...v, participant: named(board, participant) })), next };
	}

	/** Votes and what else flux writes about an event are not listed, as on the server. */
	#readRelations(board: FakeBoard, name: string, id: string, floor: number, me: string | undefined, q: URLSearchParams): unknown {
		const listed = (t: string) => t === 'm.reaction' || t === 'm.edit' || !t.startsWith('m.');
		const type = q.get('type') || null;
		const key = q.get('key') || null;
		if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw invalid('not an event id');
		if (type && !listed(type)) throw invalid(`${type} is not listed here`);
		if (key && type && type !== 'm.reaction') throw invalid('only m.reaction has a key');
		const room = this.#rooms.get(keyOf(board.id, name));
		const target = room?.byId.get(id);
		if (!room || !target || target.redacted || target.seq < floor) throw new Refusal(404, 'not_found', 'no such event in the room');
		const all = room.log.filter((e) => e.target === id && !e.redacted && e.seq >= floor && listed(e.type) && (!type || e.type === type) && (!key || e.key === key));
		// By seq, since what the page before ended with may be gone.
		const cursor = q.get('cursor') || null;
		if (cursor && !/^r\d+$/.test(cursor)) throw invalid('the cursor is not one of this list');
		const limit = Math.min(200, intOf(q, 'limit') ?? 50);
		if (limit < 1) throw invalid('limit');
		const rest = all.filter((e) => !cursor || e.seq < Number(cursor.slice(1))).reverse();
		const page = rest.slice(0, limit);
		return {
			events: conceal(page, room.log, me, (e, v) => this.#show(keyOf(board.id, name), e, v)),
			...(rest.length > limit ? { next: `r${page.at(-1)!.seq}` } : {}),
		};
	}

	#mayAttach(board: FakeBoard, who: Participant | null): boolean {
		return board.files !== undefined && allowed(board.files.upload ?? 'users', who);
	}

	#askFile(session: Session, name: string, d: Record<string, unknown>): unknown {
		const { board, participant } = session;
		if (!participant) throw forbidden('a reader cannot write');
		this.#unproven(session);
		this.#refuseRestricted(board);
		this.#admit(participant, name, true);
		if (!this.#may(board, name, participant).can_write) throw forbidden('the policy of the room does not allow it');
		if (!this.#mayAttach(board, participant)) throw forbidden('the board takes no files from you');
		const { name: called, size, type, width, height } = d as Stored['info'];
		const { maxBytes, types } = limitsOf(board);
		if (!called || Buffer.byteLength(called) > 255) throw invalid('name');
		if (!types.some((t) => t === '*/*' || t === type || t === `${type.split('/')[0]}/*`)) {
			throw new Refusal(400, 'invalid', 'the board takes no such files', { reason: 'file_type' });
		}
		if (!(size > 0)) throw invalid('size');
		if (size > maxBytes) throw new Refusal(413, 'too_large', 'the file is over what the board takes');
		const f = new Stored(this, board, name, participant.id, { name: called, size, type, ...(width && height ? { width, height } : {}) });
		this.#files.set(f.id, f);
		return {
			file: { id: f.id, ...f.info },
			upload: {
				method: 'PUT',
				url: `${this.url}/v1/boards/${board.id}/files/${f.id}?for=put&sig=${this.links}`,
				headers: { 'Content-Type': type },
				expires_at: new Date(Date.now() + this.clockAhead + 900_000).toISOString(),
				expires_in: 900,
			},
		};
	}

	/** The bytes, in and out, for whoever has the link. */
	#serveFile(req: IncomingMessage, res: ServerResponse, f: Stored | undefined, q: URLSearchParams, bytes: Buffer): void {
		if (!f || f.gone) throw new Refusal(404, 'not_found', 'no such file');
		const good = q.get('sig') === String(this.links);
		if (req.method === 'PUT') {
			if (this.#failUploads.left > 0) {
				this.#failUploads.left--;
				if (this.#failUploads.status === 0) return void req.socket.destroy();
				throw new Refusal(this.#failUploads.status, 'unavailable', 'told to fail');
			}
			if (req.headers.authorization) throw invalid('the token is not for here');
			if (!good || q.get('for') !== 'put') throw forbidden('the link is not for an upload, or has expired');
			if (req.headers['content-type'] !== f.info.type) throw forbidden('not the headers that were given');
			if (bytes.length !== f.info.size) throw invalid('not the size that was asked for');
			f.bytes = bytes;
			return void res.writeHead(204).end();
		}
		if (!(good && q.get('for') === 'get') && !(f.board.publicRead && !this.hides(f))) throw forbidden('the link has expired');
		if (f.event === null || !f.bytes) throw new Refusal(404, 'not_found', 'no such file');
		res.writeHead(200, { 'Content-Type': f.info.type, 'X-Content-Type-Options': 'nosniff' }).end(f.bytes);
	}

	/** Refuses while nobody may write to the board: see `restrictBoard`. */
	#refuseRestricted(board: FakeBoard): void {
		const reason = this.#restricted.get(board.id);
		if (reason) throw new Refusal(403, 'restricted', 'nothing can be written on this site for now', { reason });
	}

	#may(board: FakeBoard, name: string, who: Participant | null): { can_write: boolean; can_react: boolean } {
		const { write, react, closed } = this.#policy(board, name);
		let may = !closed && !this.#restricted.has(board.id);
		try {
			this.#admit(who, name, true);
		} catch {
			may = false;
		}
		if (who && this.#isBlocked(keyOf(board.id, name), who.id)) may = false;
		return { can_write: may && allowed(write, who), can_react: may && allowed(react, who) };
	}

	// The board as a whole.

	#readBoard(board: FakeBoard, what: string, session: Session | null, q: URLSearchParams): unknown {
		const me = session?.participant?.id;
		const direct = q.get('direct');
		const rooms = [...this.#rooms.values()]
			.filter((r) => r.board === board.id && this.#floor(session, board, r.name) !== null)
			.filter((r) => !direct || (direct === '1') === !!this.#overrides.get(keyOf(board.id, r.name))?.direct);
		if (what === 'counts') {
			const names = [...new Set(q.getAll('room'))];
			if (names.length === 0) throw invalid('name the rooms');
			if (q.getAll('room').length > 100) throw new Refusal(413, 'too_large', 'a call counts 100 rooms at most');
			return {
				rooms: names.map((name) => {
					const r = this.#floor(session, board, name) === null ? undefined : this.#rooms.get(keyOf(board.id, name));
					return { room: name, messages: r ? countOf(r) : 0, head_seq: r?.head ?? 0, last_activity: r?.log.at(-1)?.ts ?? null };
				}),
			};
		}
		if (what === 'emoji') {
			return {
				emoji: (this.#emoji.get(board.id) ?? []).map(({ id, bytes, ...e }) => ({
					...e, url: `${this.url}/v1/boards/${board.id}/emoji/${id}`, size: bytes.length, width: 64, height: 64, created_at: new Date().toISOString(),
				})),
			};
		}
		if (what === 'search') return this.#search(board, rooms, session, q);
		const mine = what === 'unread' || ['1', 'true'].includes(q.get('mine') ?? '');
		if (what === 'rooms' && !mine && !board.roomList) throw forbidden('the board does not list its rooms');
		if (!me && (mine || what === 'mentions')) {
			throw session ? forbidden('the session has no participant') : unauthenticated('a session is needed');
		}
		if (what === 'mentions') {
			const all = rooms
				.flatMap((r) => r.log.filter((e) => e.mentions.includes(me!) && e.seq >= this.#floor(session, board, r.name)!).map((event) => ({ r, event })))
				.sort((x, y) => (x.event.ts === y.event.ts ? y.event.seq - x.event.seq : x.event.ts < y.event.ts ? 1 : -1));
			const { page, next } = cut(all, q, (x) => x.event.id);
			return {
				mentions: page.map(({ r, event }) => ({
					room: r.name,
					read: (r.read.get(me!) ?? 0) >= event.seq,
					event: conceal([event], r.log, me, (e, v) => this.#show(keyOf(board.id, r.name), e, v))[0],
				})),
				next,
			};
		}
		const unread = (r: Room) => {
			const at = me === undefined ? undefined : r.read.get(me);
			return at === undefined ? null : Math.max(0, r.head - Math.max(at, r.floor - 1));
		};
		const all = rooms
			.filter((r) => !mine || r.read.has(me!))
			.filter((r) => what !== 'unread' || unread(r)! > 0)
			.sort(q.get('order') === 'name' ? (x, y) => (x.name < y.name ? -1 : 1) : (x, y) => y.updated - x.updated);
		const { page, next } = cut(all, q, (r) => r.name);
		return {
			rooms: page.map((r) => {
				const { write, react, closed } = this.#policy(board, r.name);
				return {
					room: r.name,
					messages: countOf(r),
					head_seq: r.head,
					last_activity: r.log.at(-1)?.ts ?? null,
					write,
					react,
					closed,
					...this.#may(board, r.name, session?.participant ?? null),
					read_seq: (me !== undefined && r.read.get(me)) ?? null,
					unread: unread(r),
					...this.#facts(session, board, r.name),
				};
			}),
			next,
		};
	}

	/** It looks at so many messages for one page, and then answers what it has. */
	searchScan = 1_000;
	/** What searches answer as `complete`. */
	searchComplete = true;

	#search(board: FakeBoard, rooms: Room[], session: Session | null, q: URLSearchParams): unknown {
		if (!board.search) throw forbidden('the board has no search');
		const text = q.get('q') ?? '';
		const plain = text.normalize('NFKC').replace(/\p{Cf}/gu, '').toLowerCase();
		if ([...plain].length > 100) throw new Refusal(413, 'too_large', 'a query has 100 characters at most');
		// Every other part is in quotes, of which phones type the curly ones. One that is not closed goes to the end.
		const parts = plain.split(/["“”„]/).map((p) => p.split(/\s+/).filter(Boolean));
		const words = [...new Set(parts.flatMap((p, i) => (i % 2 === 1 ? [p.join(' ')] : p)))].filter(Boolean);
		if (words.length === 0) throw invalid('there is nothing to look for');
		if (words.length > 10) throw new Refusal(413, 'too_large', 'a query has 10 words at most');
		const limit = Math.min(200, intOf(q, 'limit') ?? 50);
		const all = rooms
			.filter((r) => !q.has('room') || r.name === q.get('room'))
			.flatMap((r) => r.log.filter((e) => e.type === 'm.message' && e.seq >= this.#floor(session, board, r.name)!).map((event) => ({ r, event })))
			.sort((x, y) => (x.event.ts === y.event.ts ? y.event.seq - x.event.seq : x.event.ts < y.event.ts ? 1 : -1));
		const results: object[] = [];
		let at = q.has('before') ? all.findIndex((x) => x.event.id === q.get('before')) + 1 : 0;
		const end = at + this.searchScan;
		for (; at < all.length && at < end && results.length < limit; at++) {
			const { r, event } = all[at]!;
			if (event.redacted || event.held) continue;
			const body = (event.body ?? '').toLowerCase();
			const names = (event.files ?? []).map((f) => f.info.name.toLowerCase());
			if (!words.every((w) => body.includes(w) || names.some((n) => n.includes(w)))) continue;
			const matches: [number, number][] = [];
			for (const w of words) for (let i = body.indexOf(w); i >= 0; i = body.indexOf(w, i + w.length)) matches.push([i, i + w.length]);
			matches.sort((x, y) => x[0] - y[0]);
			results.push({ room: r.name, matches: matches.slice(0, 20), event: conceal([event], r.log, session?.participant?.id, (e, v) => this.#show(keyOf(board.id, r.name), e, v))[0] });
		}
		return { results, complete: this.searchComplete, ...(at < all.length ? { next: all[at - 1]!.event.id } : {}) };
	}

	#report(session: Session, name: string, id: string): unknown {
		const { board, participant } = session;
		const who = board.moderation?.reports ?? 'anyone';
		if (!participant || who === 'off' || (who === 'users' && participant.kind !== 'user')) {
			throw forbidden('the board does not take reports from you');
		}
		const room = this.#rooms.get(keyOf(board.id, name));
		const e = room?.byId.get(id);
		if (!room || !e) throw new Refusal(404, 'not_found', 'no such event');
		this.#unproven(session);
		if (relations.has(e.type) || e.redacted || e.sender.id === participant.id) throw invalid('it cannot be reported');
		const by = room.reports.get(id) ?? new Set();
		if (by.has(participant.id)) throw new Refusal(409, 'already', 'you reported it');
		room.reports.set(id, by.add(participant.id));
		const after = board.moderation?.hideAfter ?? 0;
		if (after > 0 && by.size >= after && !e.held) this.#byStaff(board.id, name, 'm.hold', id);
		return { reported: true };
	}

	/** Tells the sockets of a participant, whatever they are subscribed to. */
	#tellPerson(board: string, participant: string, frame: object): void {
		for (const c of this.#clients) {
			if (c.session?.board.id !== board || c.session.participant?.id !== participant) continue;
			if (this.#losePeople > 0) this.#losePeople--;
			else say(c, frame);
		}
	}

	// Sessions.

	/** What the session has to prove still. */
	#challenge({ board, participant, proven }: Session): object | null {
		const c = board.guard?.challenge;
		if (!c || proven || participant?.kind !== 'anon' || participant.roles.length > 0) return null;
		if (c.kind === 'captcha') return { kind: c.kind, provider: c.provider, site_key: c.siteKey };
		const ttl = c.ttl ?? 600;
		const puzzle = `v1.${Math.floor(Date.now() / 1000) + ttl}.${c.difficulty}.${randomBytes(16).toString('base64url')}`;
		this.#puzzles.set(puzzle, { participant: participant.id, until: Date.now() + ttl * 1_000 });
		return { kind: c.kind, puzzle, difficulty: c.difficulty, expires_in: ttl };
	}

	#unproven(session: Session): void {
		if (this.#challenge(session)) throw new Refusal(403, 'forbidden', 'prove that you are no robot first', { reason: 'challenge' });
	}

	#prove(token: string, session: Session, body: Record<string, unknown>): unknown {
		const c = session.board.guard?.challenge;
		if (!c || !this.#challenge(session)) return this.#sessionAnswer(token, session);
		const wrong = (m: string) => new Refusal(400, 'invalid', m, { reason: 'proof' });
		if (c.kind === 'captcha') {
			if (c.down) throw new Refusal(503, 'unavailable', 'the captcha service does not answer', { retry_after: 1 });
			if (body['captcha'] !== (c.good ?? 'good')) throw wrong('the captcha was not solved');
		} else {
			const { puzzle, solution } = body as { puzzle: string; solution: string };
			const p = this.#puzzles.get(puzzle);
			if (!p || p.until < Date.now() || p.participant !== session.participant!.id) throw wrong('no such puzzle');
			const sum = createHash('sha256').update(`${puzzle}.${solution}`).digest();
			if (Math.clz32(sum.readUInt32BE(0)) < c.difficulty) throw wrong('that is no solution');
		}
		const next = randomBytes(24).toString('base64url');
		const s = { ...session, proven: true };
		this.#sessions.set(next, s);
		return this.#sessionAnswer(next, s);
	}

	#openSession(body: Record<string, unknown>): unknown {
		const board = this.#boards.get(String(body['board']));
		if (!board) throw new Refusal(404, 'not_found', 'no such board');
		let participant: Participant | null = null;
		let rooms: string[] = [];
		const name = typeof body['name'] === 'string' ? body['name'] : '';
		const anonymity = board.anonymity ?? 'tenant';

		if (typeof body['user_token'] === 'string') {
			const c = this.#verify(body['user_token'], board.id);
			rooms = c.rooms ?? [];
			participant = {
				id: this.#pid('user', c.sub),
				kind: 'user',
				name: c.name ?? `user-${c.sub.slice(0, 4)}`,
				user: c.sub,
				roles: (c.roles ?? []).filter((r) => r === 'writer' || r === 'moderator'),
			};
		} else if (anonymity === 'session') {
			participant = { id: this.#pid('anon', randomBytes(16).toString('hex')), kind: 'anon', name, roles: [] };
		} else if (typeof body['seed'] === 'string' && anonymity !== 'off') {
			const scope = anonymity === 'board' ? board.id : '';
			const subject = createHmac('sha256', this.#secret).update(`${scope}\0${body['seed']}`).digest('hex');
			participant = { id: this.#pid('anon', subject), kind: 'anon', name, roles: [] };
		}

		this.#admit(participant, null, false);
		if (participant && !participant.name) participant.name = `anon-${participant.id.slice(2, 6)}`;

		const token = randomBytes(24).toString('base64url');
		const expires = Date.now() + this.sessionTtl;
		const before = this.#sessions.get(String(body['session']));
		const proven = !!before?.proven && before.expires > Date.now() && before.board === board && before.participant?.id === participant?.id;
		const session = { board, participant, expires, rooms, proven };
		this.#sessions.set(token, session);
		return this.#sessionAnswer(token, session);
	}

	#sessionAnswer(token: string, session: Session): unknown {
		const { board, participant, expires } = session;
		return {
			token,
			expires_at: new Date(expires + this.clockAhead).toISOString(),
			expires_in: secondsLeft(expires),
			participant: participant && named(board, participant),
			can_write: allowed(board.write ?? 'anyone', participant) && !this.#restricted.has(board.id),
			challenge: this.#challenge(session),
			board: {
				id: board.id,
				preset: board.preset ?? 'comments',
				write: board.write ?? 'anyone',
				react: board.react ?? 'anyone',
				pin: board.pin ?? 'writers',
				presence: { list: board.presenceList ?? 'off' },
				features: { typing: board.typing ?? true, presence: counts(board), room_list: board.roomList ?? false, files: board.files !== undefined, search: board.search ?? false, notifications: !!board.notifications },
				files: this.#mayAttach(board, participant)
					? { max_bytes: limitsOf(board).maxBytes, max_count: limitsOf(board).maxCount, types: limitsOf(board).types }
					: null,
				...this.#renderOf(board, participant, false),
				access: board.access ?? 'open',
				member_rooms: board.memberRooms && allowed(board.memberRooms.create, participant) ? { max: board.memberRooms.max ?? 20 } : null,
				direct: board.direct && board.direct.from !== 'staff' && participant && (participant.kind === 'user' || board.direct.anonymous)
					? { from: board.direct.from, max_people: board.direct.maxPeople ?? 8, staff: board.direct.staff ?? 'reported' }
					: null,
			},
		};
	}

	#pid(kind: string, subject: string): string {
		const d = createHmac('sha256', this.#secret).update(`${kind}\0${subject}`).digest();
		return `p_${Array.from(d.subarray(0, 26), (b) => 'abcdefghijklmnopqrstuvwxyz234567'[b % 32]).join('')}`;
	}

	#verify(jwt: string, board: string): { sub: string; name?: string; roles?: string[]; rooms?: string[] } {
		const [h, p, s] = jwt.split('.');
		if (!h || !p || !s) throw unauthenticated('user_token is not a JWT');
		const header = JSON.parse(Buffer.from(h, 'base64url').toString()) as { kid?: string; alg?: string };
		const key = this.#keys[header.kid ?? ''];
		const { secret, boards } = typeof key === 'string' ? { secret: key } : (key ?? {});
		if (!secret || header.alg !== 'HS256') throw unauthenticated('user_token has an unknown key');
		const want = createHmac('sha256', secret).update(`${h}.${p}`).digest();
		const got = Buffer.from(s, 'base64url');
		if (got.length !== want.length || !timingSafeEqual(got, want)) throw unauthenticated('user_token has a bad signature');
		const c = JSON.parse(Buffer.from(p, 'base64url').toString());
		if (!c.sub || !c.exp || c.exp * 1000 < Date.now()) throw unauthenticated('user_token has expired');
		if (boards?.length && !boards.some((b) => (b.endsWith('*') ? board.startsWith(b.slice(0, -1)) : b === board))) throw unauthenticated('the key of user_token is not for this board');
		if (c.board && c.board !== board) throw forbidden('user_token is for another board');
		return c;
	}

	#session(token: string): Session {
		const s = this.#sessions.get(token);
		if (!s || s.expires <= Date.now()) throw unauthenticated('the session has expired');
		return s;
	}

	// Writing.

	/** Seconds until the next message, for who has to wait. */
	#slowWait({ board, participant }: Session, name: string): number {
		if (!participant || participant.roles.length > 0 || !this.#policy(board, name).slow_mode) return 0;
		return Math.max(0, Math.ceil(((this.#slow.get(JSON.stringify([keyOf(board.id, name), participant.id])) ?? 0) - Date.now()) / 1_000));
	}

	/** What a filter, a rule or the room's mode does to a text. */
	#review(session: Session, name: string, d: Record<string, unknown>): { body: string; held: string | null } {
		const { board, participant } = session;
		let body = typeof d['body'] === 'string' ? d['body'] : '';
		const refuse = (reason: string) => new Refusal(400, 'invalid', 'the message is not welcome here', { reason });
		if (d['type'] === 'm.redaction' || participant!.roles.length > 0) return { body, held: null };
		const has = (text: unknown, p: string) => String(text ?? '').toLowerCase().includes(p.toLowerCase());
		const { mode: _, ...rules } = board.moderation ?? {};
		const filters = board.filters ?? [];
		if (relations.has(String(d['type'])) && d['type'] !== 'm.edit') {
			if (d['type'] === 'm.reaction' && filters.some((f) => has(d['key'], f.pattern))) throw refuse('blocked_word');
			return { body, held: null };
		}
		const links = body.match(/https?:\/\//g)?.length ?? 0;
		if (rules.maxLinks && links > rules.maxLinks) throw refuse('too_many_links');
		const found = filters.filter((f) => has(body, f.pattern));
		if (found.some((f) => f.action === 'reject')) throw refuse('blocked_word');
		if (rules.repeat && d['type'] === 'm.message') {
			const key = JSON.stringify([board.id, participant!.id, body]);
			const n = (this.#repeats.get(key) ?? 0) + 1;
			this.#repeats.set(key, n);
			if (n > rules.repeat) throw refuse('repeated');
		}
		for (const f of found) {
			if (f.action === 'mask') body = body.replaceAll(new RegExp(f.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), (w) => '*'.repeat(w.length));
		}
		const { moderation } = this.#policy(board, name);
		const { newcomers: n, flood = 0, hook } = board.guard ?? {};
		const isNew = n && (n.anonymous ? participant!.kind === 'anon' : !this.#known.has(participant!.id));
		const action = isNew ? (links > 0 && n.links !== 'allow' ? (n.links ?? 'reject') : (n.messages ?? 'allow')) : 'allow';
		if (action === 'reject') throw refuse('newcomer_link');
		const text = JSON.stringify([board.id, name, body]);
		const by = (this.#texts.get(text) ?? new Set()).add(participant!.id);
		if (body.length >= 10) this.#texts.set(text, by);
		let held = found.some((f) => f.action === 'hold')
			? 'filter'
			: moderation === 'hold_all' || (moderation === 'hold_anonymous' && participant!.kind === 'anon')
				? 'policy'
				: moderation === 'hold_links' && links > 0
					? 'links'
					: action === 'hold'
						? 'newcomer'
						: flood > 0 && by.size >= flood
							? 'flood'
							: null;
		const said = held ? undefined : hook?.(body);
		if (said?.action === 'reject') throw new Refusal(400, 'invalid', said.reason, { reason: 'rejected' });
		if (said?.action === 'replace') body = said.body;
		if (said?.action === 'hold') held = 'hook';
		return { body, held };
	}

	/** Writes an event; with `decided` staff do it or let it through, and nothing is looked at again. */
	#write(
		session: Session,
		name: string,
		d: Record<string, unknown>,
		decided = false,
	): { event: object; duplicate: boolean } {
		const { board, participant } = session;
		if (!participant) throw forbidden('a reader cannot write');
		if (Buffer.byteLength(name) > 200 || ['', '.', '..'].includes(name)) throw invalid('room');
		if (!decided) this.#enter(session, board, name);
		const id = d['id'];
		const type = d['type'];
		if (typeof id !== 'string' || !UUID.test(id)) throw invalid('id must be a lowercase UUID');
		if (typeof type !== 'string' || !type.includes('.')) throw invalid('type');

		const key = keyOf(board.id, name);
		const answer = (e: Event, duplicate = false) => ({ event: clone(this.#show(key, e, participant.id)), duplicate });
		if (!decided && (type === 'm.hold' || type === 'm.release' || type === 'm.preview')) throw invalid('only the server writes this');

		if (!decided && type !== 'm.redaction') this.#refuseRestricted(board);
		if (this.#limit.left > 0) {
			this.#limit.left--;
			throw new Refusal(429, 'rate_limited', 'too fast', { retry_after: this.#limit.retryAfter });
		}
		if (!decided) this.#admit(participant, name, true);
		const policy = this.#policy(board, name);
		if (!decided && type !== 'm.redaction' && this.#isBlocked(key, participant.id)) throw forbidden('the conversation takes no messages');
		if (!decided && policy.closed && type !== 'm.redaction') throw forbidden('the room is closed');
		const write = allowed(policy.write, participant);
		const react = allowed(policy.react, participant);
		const pins = type === 'm.pin' || type === 'm.unpin';
		if (pins && !allowed(board.pin ?? 'writers', participant)) throw forbidden(`only ${board.pin ?? 'writers'} pin`);
		if (!decided && !(type === 'm.redaction' ? write || react : type === 'm.reaction' || type === 'm.vote' ? react : write)) {
			throw forbidden('the policy does not allow it');
		}

		if (!decided && type !== 'm.redaction') this.#unproven(session);

		// As in msg/api/send.go: whoever may not write now is refused also what they wrote before.
		const old = this.#rooms.get(key)?.byId.get(id);
		if (old) {
			if (old.sender.id !== participant.id) throw new Refusal(409, 'already', 'the id is taken');
			return answer(old, true);
		}

		// Whether or not it would be held now, and before anything of it is looked at again.
		const waits = this.#held.get(key)?.find((h) => h.event.id === id);
		if (waits && !decided) {
			if (waits.event.sender.id !== participant.id) throw new Refusal(409, 'already', 'the id is taken');
			return answer(waits.event, true);
		}

		const paced = !decided && type === 'm.message' && participant.roles.length === 0;
		const { dailyMessages = 0 } = board.guard ?? {};
		const slowKey = JSON.stringify([key, participant.id]);
		const dayKey = JSON.stringify([board.id, participant.id]);
		if (paced) {
			const wait = this.#slowWait(session, name);
			if (wait > 0) throw new Refusal(429, 'rate_limited', 'the room is in slow mode', { reason: 'slow_mode', retry_after: wait });
			if (dailyMessages > 0 && (this.#daily.get(dayKey) ?? 0) >= dailyMessages) {
				throw new Refusal(429, 'rate_limited', 'you sent as many messages as you may today', { reason: 'daily', retry_after: 86_400 - (Math.floor(Date.now() / 1000) % 86_400) });
			}
		}

		const str = (k: string): string | null => (typeof d[k] === 'string' ? (d[k] as string) : null);
		const { body, held } = decided ? { body: str('body') ?? '', held: null } : this.#review(session, name, d);
		if (Buffer.byteLength(body) > 16 * 1024) throw new Refusal(413, 'too_large', 'body');
		if (d['content'] !== undefined && Buffer.byteLength(JSON.stringify(d['content'])) > 64 * 1024) {
			throw new Refusal(413, 'too_large', 'content');
		}

		const strings = (k: string) => (Array.isArray(d[k]) ? (d[k] as string[]) : []);
		const named = [...strings('mentions'), ...strings('mention_users').map((sub) => this.#pid('user', sub))];
		if (named.length > 20) throw new Refusal(413, 'too_large', 'a message mentions 20 at most');
		const mentions = type === 'm.message' ? [...new Set(named)].filter((p) => p !== participant.id) : [];

		const files = (type === 'm.message' && Array.isArray(d['files']) ? (d['files'] as { id: string }[]) : []).map((x) => {
			const f = this.#files.get(x.id);
			if (!f || f.gone || f.room !== name || f.board !== board || f.sender !== participant.id) {
				throw new Refusal(404, 'not_found', 'no such file of yours');
			}
			if (f.event !== null && f.event !== id) throw new Refusal(409, 'already', 'another message has the file');
			if (!f.bytes) throw new Refusal(400, 'invalid', 'the file was not uploaded', { reason: 'not_uploaded' });
			return f;
		});
		if (files.length > 0 && !decided && !this.#mayAttach(board, participant)) throw forbidden('the board takes no files from you');
		if (files.length > limitsOf(board).maxCount) throw new Refusal(413, 'too_large', 'the message has too many files');

		let room = this.#rooms.get(key);
		const target = str('target') ? room?.byId.get(str('target')!) : undefined;
		const thread = str('thread') ? room?.byId.get(str('thread')!) : undefined;
		const e: Event = {
			id,
			seq: 0,
			type,
			ts: new Date().toISOString(),
			sender: { id: participant.id, kind: participant.kind, name: participant.name, ...(participant.user === undefined ? {} : { user: participant.user }), ...(participant.avatar ? { avatar: participant.avatar } : {}) },
			body,
			content: d['content'] ?? null,
			target: str('target'),
			thread: str('thread'),
			reply_to: str('reply_to'),
			key: str('key'),
			relates_to: null,
			mentions,
			...(files.length > 0 ? { files } : {}),
			edited_seq: null,
			redacted: false,
			reactions: {},
			reply_count: 0,
			score: 0,
		};

		const moderator = participant.roles.includes('moderator');
		switch (type) {
			case 'm.message':
				this.#fill(e, d, session, decided);
				if (e.thread && (thread?.type !== 'm.message' || thread.thread)) throw invalid('thread is not a top-level message');
				break;
			case 'm.reaction':
				if (!target) throw new Refusal(404, 'not_found', 'target');
				if (relations.has(target.type) || target.redacted) throw invalid('target');
				if (!e.key || Buffer.byteLength(e.key) > 64) throw invalid('key');
				{
					const taken = board.render?.reactions;
					const own = taken?.includes(':*:') && this.#emoji.get(board.id)?.some((x) => `:${x.name}:` === e.key);
					if (taken?.length && !taken.includes(e.key) && !own) {
						throw new Refusal(400, 'invalid', 'the board does not take this reaction', { reason: 'reaction_not_allowed' });
					}
				}
				{
					const mine = mineOn(room!.log, e.target!, participant.id)[e.key];
					if (mine) throw new Refusal(409, 'already', 'this reaction is there already', { event_id: mine });
				}
				break;
			case 'm.edit':
				if (!target) throw new Refusal(404, 'not_found', 'target');
				if (target.type !== 'm.message' || target.redacted) throw invalid('target');
				if (target.held) throw forbidden('it is hidden');
				if (target.poll) throw invalid('a poll cannot be edited');
				if (target.sender.id !== participant.id) throw forbidden('only the sender edits a message');
				break;
			case 'm.vote':
			case 'm.poll_close': {
				if (!target) throw new Refusal(404, 'not_found', 'target');
				if (!target.poll || target.redacted) throw invalid('the target is not a poll');
				const over = this.#isClosed(target.poll);
				if (type === 'm.poll_close') {
					if (target.sender.id !== participant.id && !participant.roles.includes('moderator')) throw forbidden('the poll is somebody else\'s');
					if (over) throw new Refusal(409, 'already', 'the poll is closed');
					break;
				}
				if (!allowed(board.render?.polls?.vote ?? 'users', participant)) throw forbidden('the board takes no votes from you');
				const options = d['options'] as number[];
				if (!options?.length || new Set(options).size !== options.length) throw invalid('options');
				if (over) throw forbidden('the poll is closed');
				if (options.length > 1 && !target.poll.multiple) throw invalid('the poll takes one option');
				if (options.some((o) => !(o in target.poll!.options))) throw invalid('the poll has no such option');
				const standing = target.poll.votes[participant.id];
				if (standing) throw new Refusal(409, 'already', 'already voted; take that back first', { event_id: standing.id });
				e.options = [...options].sort((x, y) => x - y);
				break;
			}
			case 'm.preview':
				break;
			case 'm.pin':
				if (!target) throw new Refusal(404, 'not_found', 'target');
				if (target.type !== 'm.message' || target.redacted || target.held) throw invalid('target');
				if (room!.pins.includes(target.id)) throw new Refusal(409, 'already', 'it is pinned');
				if (room!.pins.length >= 10) throw new Refusal(413, 'too_large', 'the room has 10 pins');
				break;
			case 'm.unpin':
				if (!target) throw new Refusal(404, 'not_found', 'target');
				if (!room!.pins.includes(target.id)) throw new Refusal(409, 'already', 'it is not pinned');
				break;
			case 'm.redaction':
				if (!target) {
					const queue = this.#held.get(key) ?? [];
					const i = queue.findIndex((h) => h.event.id === e.target && h.event.sender.id === participant.id && !h.event.redacted);
					if (i < 0) throw new Refusal(404, 'not_found', 'target');
					queue.splice(i, 1);
					this.#removeFiles((f) => f.event === e.target);
					return { event: e, duplicate: false };
				}
				if (['m.edit', 'm.redaction', 'm.pin', 'm.unpin', 'm.hold', 'm.release', 'm.poll_close', 'm.preview'].includes(target.type)) throw invalid('target cannot be redacted');
				if (target.sender.id !== participant.id && !moderator) throw forbidden('not yours');
				if (target.redacted) throw new Refusal(409, 'already', 'it is redacted already');
				if (target.type === 'm.vote' && participant.kind !== 'staff') {
					const of = room!.byId.get(target.target!)?.poll;
					if (of && this.#isClosed(of)) throw forbidden('the poll is closed');
				}
				break;
		}

		if (paced) {
			if (policy.slow_mode) this.#slow.set(slowKey, Date.now() + policy.slow_mode * 1_000);
			this.#daily.set(dayKey, (this.#daily.get(dayKey) ?? 0) + 1);
		}
		for (const f of files) f.event = id;
		if (held) {
			e.held = true;
			const queue = this.#held.get(key) ?? [];
			this.#held.set(key, queue);
			queue.push({ cause: held, session, draft: { ...d, body }, event: e });
			return answer(e);
		}

		if (participant.kind === 'user' || participant.kind === 'anon') this.#known.set(participant.id, participant);
		if (!room) {
			room = this.#make(board.id, name);
		}
		e.seq = ++room.head;
		room.updated = ++this.#clock;

		if (type === 'm.pin') room.pins.push(e.target!);
		if (type === 'm.unpin' || type === 'm.redaction') room.pins = room.pins.filter((p) => p !== e.target);
		if (type === 'm.hold') target!.held = true;
		if (type === 'm.release') delete target!.held;
		if (type === 'm.message' && !room.read.has(participant.id)) room.read.set(participant.id, e.seq);

		if (type === 'm.message' && thread) thread.reply_count++;
		if (type === 'm.vote') target!.poll!.votes[participant.id] = { id, options: e.options!, at: e.ts, participant: e.sender };
		if (type === 'm.poll_close') target!.poll!.closed = true;
		if (type === 'm.preview') {
			for (const x of room.log) if (x.type === 'm.preview' && x.target === e.target) x.content = null;
			target!.previews = (e.content as { previews: object[] }).previews;
			if (target!.previews.length === 0) delete target!.previews;
		}
		if (type === 'm.reaction') {
			target!.reactions[e.key!] = (target!.reactions[e.key!] ?? 0) + 1;
			target!.score++;
		}
		if (type === 'm.edit') {
			target!.body = e.body;
			target!.content = e.content;
			target!.edited_seq = e.seq;
		}
		if (type === 'm.redaction') {
			const t = target!;
			t.redacted = true;
			if (t.type === 'm.vote') {
				e.relates_to = t.target;
				e.options = t.options!;
				delete room.byId.get(t.target!)?.poll?.votes[t.sender.id];
			} else if (t.type === 'm.reaction') {
				e.relates_to = t.target;
				e.key = t.key;
				const on = room.byId.get(t.target!);
				if (on && !on.redacted) {
					on.reactions[t.key!]!--;
					if (on.reactions[t.key!] === 0) delete on.reactions[t.key!];
					on.score--;
				}
			} else {
				t.body = null;
				delete t.poll;
				delete t.previews;
				t.mentions = [];
				delete t.files;
				this.#removeFiles((f) => f.event === t.id);
				delete t.held;
				room.reports.delete(t.id);
				t.content = null;
				t.reactions = {};
				t.score = 0;
				for (const x of room.log) {
					if (x.type === 'm.edit' && x.target === t.id) Object.assign(x, { body: null, content: null });
				}
			}
		}

		room.log.push(e);
		if (type === 'm.message' && typeof board.notifications === 'object' && board.notifications.autoFollow) {
			const at = keyOf(board.id, participant.id);
			const follows = this.#follows.get(at) ?? new Map<string, string | null>();
			this.#follows.set(at, follows);
			if (!follows.has(name)) follows.set(name, e.ts);
		}
		room.byId.set(id, e);
		const sent = clone(this.#show(key, e, undefined));
		this.#publish(room, { op: 'event', board: board.id, room: name, event: sent });
		const hears = (p: string) => !this.isPrivate(board, name) || this.#members.get(key)?.has(p);
		if (!e.silent) for (const p of mentions.filter(hears)) this.#tellPerson(board.id, p, { op: 'mention', board: board.id, room: name, event: sent });
		return answer(e);
	}

	/** What a message may have besides its text. */
	#fill(e: Event, d: Record<string, unknown>, { board, participant }: Session, decided: boolean): void {
		const from = (seconds: unknown) => {
			if (typeof seconds !== 'number' || seconds < 10) throw invalid('10 seconds at least');
			return new Date(Date.now() + this.clockAhead + seconds * 1_000).toISOString();
		};
		if (d['silent']) e.silent = true;
		if (d['expires_in']) e.expires_at = from(d['expires_in']);
		const p = d['poll'] as (Partial<Ballot> & { closes_in?: number }) | undefined;
		if (!p) return;
		if (!decided && !(board.render?.polls && allowed(board.render.polls.create, participant))) throw forbidden('the board takes no polls from you');
		if (!e.body?.trim()) throw invalid('the body of a poll is its question');
		const options = (p.options ?? []).map((o) => o.trim());
		if (options.length < 2 || options.length > 20 || new Set(options).size !== options.length || options.includes('')) throw invalid('options');
		e.poll = {
			options, multiple: p.multiple ?? false, named: p.named ?? false, results: p.results ?? 'always',
			closes_at: p.closes_in ? from(p.closes_in) : null, closed: false, votes: {},
		};
	}

	#markRead(session: Session, name: string, seq: number): number {
		if (!session.participant) throw forbidden('a reader has no read position');
		if (!Number.isInteger(seq) || seq < 0) throw invalid('seq');
		const r = this.#rooms.get(keyOf(session.board.id, name));
		if (!r) return 0;
		const id = session.participant.id;
		const was = r.read.get(id);
		const at = Math.max(was ?? 0, Math.min(seq, r.head));
		r.read.set(id, at);
		if (at !== was) {
			this.#tellPerson(session.board.id, id, { op: 'read', board: session.board.id, room: name, read_seq: at });
		}
		return at;
	}

	// The socket.

	#publish(room: Room, frame: { op: 'event'; [key: string]: unknown }): void {
		const text = JSON.stringify(frame);
		for (const c of this.#clients) {
			if (!c.subs.has(keyOf(room.board, room.name))) continue;
			if (this.#drop > 0) {
				this.#drop--;
				continue;
			}
			if (this.#hold > 0) {
				this.#delayed.push(() => c.ws.send(text));
				if (--this.#hold === 0) this.releaseDeliveries();
				continue;
			}
			c.ws.send(text);
		}
	}

	#accept(ws: WebSocket): void {
		const c: Client = { ws, session: null, subs: new Set(), deaf: new Set(), hidden: new Set(), blind: new Set(), waiting: [], timer: undefined };
		this.#clients.add(c);
		ws.on('error', () => {});
		ws.on('close', () => {
			clearTimeout(c.timer);
			this.#clients.delete(c);
			for (const key of c.subs) this.#presence(key);
		});
		ws.on('message', (data) => {
			let f: { op: string; [key: string]: unknown };
			try {
				f = JSON.parse(String(data));
			} catch {
				return say(c, { op: 'err', code: 'invalid', message: 'not JSON' });
			}
			this.frames.push(f);
			c.waiting.push(f);
			if (c.waiting.length === 1) this.#next(c);
		});
	}

	/** Takes what a socket sent, one after another as the real server does, so that a slow one holds up those after it. */
	#next(c: Client): void {
		for (let f = c.waiting[0]; f; f = c.waiting[0]) {
			const ms = this.slow?.(f) ?? 0;
			if (ms > 0) {
				setTimeout(() => {
					this.#take(c);
					this.#next(c);
				}, ms);
				return;
			}
			this.#take(c);
		}
	}

	#take(c: Client): void {
		const f = c.waiting.shift()!;
		// What was sent before the socket closed is stored all the same.
		if (!this.#clients.has(c) && f.op !== 'send') return;
		try {
			this.#frame(c, f);
		} catch (e) {
			const r = e instanceof Refusal ? e : new Refusal(503, 'unavailable', String(e));
			say(c, { op: 'err', ref: f['ref'], code: r.code, message: r.message, ...r.more });
			if (!c.session) c.ws.close();
		}
	}

	#frame(c: Client, f: { op: string; [key: string]: unknown }): void {
		if (f.op === 'hello') {
			const s = this.#session(String(f['token']));
			if (c.session && c.session.board !== s.board) throw forbidden('the connection is for another board');
			c.session = s;
			this.#recheck(c);
			clearTimeout(c.timer);
			c.timer = setTimeout(() => this.#bye(c, 'expired'), s.expires - Date.now());
			return say(c, {
				op: 'ready',
				participant: s.participant && named(s.board, s.participant),
				expires_at: new Date(s.expires + this.clockAhead).toISOString(),
				expires_in: secondsLeft(s.expires),
			});
		}
		if (!c.session) throw unauthenticated('hello comes first');
		if (f.op === 'ping') return say(c, { op: 'pong' });

		const { board, participant } = c.session;
		if (f['board'] !== board.id) throw forbidden('the session is for another board');
		const name = String(f['room']);
		const key = keyOf(board.id, name);
		switch (f.op) {
			case 'sub': {
				const floor = this.#enter(c.session, board, name)?.floor ?? 1;
				this.#admit(participant, name, false);
				if (this.#limitSubs > 0) {
					this.#limitSubs--;
					throw new Refusal(429, 'rate_limited', 'too many subscriptions', { retry_after: 1 });
				}
				if (!c.subs.has(key) && c.subs.size >= MAX_SUBS) throw new Refusal(413, 'too_large', 'a connection holds 50 subscriptions');
				c.subs.add(key);
				if (f['typing'] === false) c.deaf.add(key);
				else c.deaf.delete(key);
				const wish = f['presence'] ?? {};
				if (typeof wish !== 'object' || Array.isArray(wish)) throw invalid('presence');
				const { show, receive } = wish as { show?: boolean; receive?: boolean };
				if (show === false) c.hidden.add(key);
				else c.hidden.delete(key);
				if (receive === false) c.blind.add(key);
				else c.blind.delete(key);
				// The others are told, and this one has it in the answer.
				this.#presence(key, c);
				const here = this.#listed.get(key);
				const list = here && !c.blind.has(key) ? { present: [...here.all.values()], ...(here.over ? { present_truncated: true } : {}) } : {};
				const frame = this.#subFrame(board.id, name);
				frame.floor_seq = Math.max(frame.floor_seq, floor);
				if (this.#cross.left > 0) {
					this.#cross.left--;
					say(c, frame);
					frame.head_seq = Math.max(0, frame.head_seq - this.#cross.behind);
				}
				say(c, { ...frame, ref: f['ref'], ...list });
				this.#count(key, [c]);
				return;
			}
			case 'unsub':
				if (c.subs.delete(key)) this.#presence(key);
				return;
			case 'send': {
				const answer = this.#write(c.session, name, f['event'] as Record<string, unknown>);
				return say(c, { op: 'ack', ref: f['ref'], ...answer });
			}
			case 'typing': {
				if (!participant || this.#challenge(c.session) || board.typing === false || !c.subs.has(key)) return;
				if (!allowed(this.#policy(board, name).write, participant)) return;
				const { roles: _, ...who } = participant;
				for (const o of this.#clients) {
					if (o.session?.participant?.id !== participant.id && o.subs.has(key) && !o.deaf.has(key)) {
						say(o, { op: 'typing', board: board.id, room: name, participant: named(board, who), on: f['on'] === true });
					}
				}
				return;
			}
			case 'read':
				this.#enter(c.session, board, name);
				this.#markRead(c.session, name, Number(f['seq']));
				return;
			default:
				throw invalid(`unknown op ${f.op}`);
		}
	}

	#subFrame(board: string, room: string, head?: number) {
		const r = this.#rooms.get(keyOf(board, room));
		return { op: 'sub', board, room, head_seq: head ?? r?.head ?? 0, floor_seq: r?.floor ?? 1, generation: r?.generation ?? null };
	}

	/** Tells a room how many are in it, and who came and went. `but` hears of it another way; with `quiet` nobody does when nobody came or went. */
	#presence(key: string, but?: Client, quiet = false): void {
		const [id] = JSON.parse(key) as [string, string];
		const board = this.#boards.get(id);
		if (!board || !counts(board)) return;
		const on = [...this.#clients].filter((c) => c.subs.has(key));
		const change = this.#settle(board, key, on);
		if (quiet && !change) return;
		this.#count(key, quiet ? on : on.filter((c) => c !== but), change ?? {});
	}

	#count(key: string, to: Client[], change: object = {}): void {
		const [board, room] = JSON.parse(key) as [string, string];
		const b = this.#boards.get(board);
		if (!b || !counts(b)) return;
		const count = [...this.#clients].filter((c) => c.subs.has(key)).length;
		for (const c of to) say(c, { op: 'presence', board, room, count, ...(c.blind.has(key) ? {} : change) });
	}

	/** Finds who is here now, and what of it is new; null when nothing is. */
	#settle(board: FakeBoard, key: string, on: Client[]): object | null {
		const list = board.presenceList ?? 'off';
		if (list === 'off') return null;
		const all = new Map<string, object>();
		for (const c of on) {
			const p = c.session?.participant;
			if (!p || p.kind === 'anon' || (list === 'optional' && c.hidden.has(key))) continue;
			all.set(p.id, named(board, { id: p.id, kind: p.kind, name: p.name, ...(p.user === undefined ? {} : { user: p.user }) }));
		}
		const was = this.#listed.get(key);
		if (on.length === 0) this.#listed.delete(key);
		else if (all.size > (was?.over ? LISTED_AGAIN : MAX_LISTED)) {
			this.#listed.set(key, { all: new Map(), over: true });
			return was?.over ? null : { truncated: true };
		} else {
			this.#listed.set(key, { all, over: false });
			if (was?.over) return { present: [...all.values()] };
		}
		const joined = [...all].filter(([id, p]) => JSON.stringify(was?.all.get(id)) !== JSON.stringify(p)).map(([, p]) => p);
		const left = [...(was?.all.keys() ?? [])].filter((id) => !all.has(id));
		if (joined.length + left.length === 0) return null;
		return { ...(joined.length > 0 ? { joined } : {}), ...(left.length > 0 ? { left } : {}) };
	}

	#bye(c: Client, code: string, more: object = {}): void {
		say(c, { op: 'bye', code, ...more });
		c.ws.close();
	}
}

function say(c: Client, frame: unknown): void {
	if (c.ws.readyState === 1) c.ws.send(JSON.stringify(frame));
}

const counts = (board: FakeBoard): boolean => board.presence !== false || (board.presenceList ?? 'off') !== 'off';

/** Somebody as readers of the board are told of them. */
function named<T extends { user?: string }>(board: FakeBoard, who: T): T {
	const { user, ...rest } = who;
	return board.userIds && user !== undefined ? who : (rest as T);
}

function keyOf(board: string, room: string): string {
	return JSON.stringify([board, room]);
}

function secondsLeft(at: number): number {
	return Math.max(0, Math.floor((at - Date.now()) / 1000));
}

function clone<T>(v: T): T {
	return JSON.parse(JSON.stringify(v)) as T;
}

function allowed(p: Policy | 'moderators', who: Participant | null): boolean {
	if (!who) return false;
	if (p === 'anyone') return true;
	if (p === 'users') return who.kind === 'user';
	if (p === 'moderators') return who.roles.includes('moderator');
	return who.roles.length > 0;
}

function intOf(q: URLSearchParams, k: string): number | undefined {
	const v = q.get(k);
	if (v === null) return undefined;
	const n = Number(v);
	if (!Number.isInteger(n)) throw invalid(k);
	return n;
}

/** key -> id of the reactions `who` has on `target` */
function mineOn(log: Event[], target: string, who: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const e of log) {
		if (e.type === 'm.reaction' && !e.redacted && e.target === target && e.sender.id === who) out[e.key!] = e.id;
	}
	return out;
}

function readLog(log: Event[], q: URLSearchParams, limit: number): { events: Event[] } {
	const after = intOf(q, 'after');
	const before = intOf(q, 'before');
	if (after !== undefined && before !== undefined) throw invalid('after or before, not both');
	if (before === undefined) return { events: log.filter((e) => e.seq > (after ?? 0)).slice(0, limit) };
	return {
		events: log
			.filter((e) => e.seq < before)
			.slice(-limit)
			.reverse(),
	};
}

function limitsOf(b: FakeBoard): { maxBytes: number; maxCount: number; types: string[] } {
	const { maxBytes = 10 << 20, maxCount = 10, types = ['image/*', 'audio/*', 'video/*', 'application/pdf', 'text/plain'] } = b.files ?? {};
	return { maxBytes, maxCount, types };
}

function countOf(r: Room): number {
	return r.log.filter((e) => e.type === 'm.message' && !e.redacted && !e.held).length;
}

/** A page of a list whose items have a name; the cursor is the last one's. */
function cut<T>(all: T[], q: URLSearchParams, name: (x: T) => string): { page: T[]; next: string | undefined } {
	const limit = Math.min(200, intOf(q, 'limit') ?? 50);
	if (limit < 1) throw invalid('limit');
	const cursor = q.get('cursor');
	const from = cursor === null ? 0 : all.findIndex((x) => name(x) === cursor) + 1;
	const page = all.slice(from, from + limit);
	return { page, next: from + limit < all.length ? name(page.at(-1)!) : undefined };
}

/** Hides what only staff and the sender may read. */
function conceal(events: Event[], log: Event[], viewer: string | undefined, show: (e: Event, viewer: string | undefined) => object): unknown[] {
	return events.map((e) => {
		const held = e.held || (e.type === 'm.edit' && log.some((x) => x.id === e.target && x.held));
		const shown = show(e, viewer);
		if (!held) return shown;
		return { ...shown, held: true, ...(e.sender.id === viewer ? {} : { body: null, content: null, files: undefined, poll: undefined, my_vote: undefined, previews: undefined }) };
	});
}

function readMessages(log: Event[], q: URLSearchParams, limit: number, me: string | undefined): { events: Event[]; next?: string } {
	const thread = q.get('thread') || null;
	const order = q.get('order') ?? 'new';
	const by: Record<string, (a: Event, b: Event) => number> = {
		new: (a, b) => b.seq - a.seq,
		old: (a, b) => a.seq - b.seq,
		top: (a, b) => b.score - a.score || b.seq - a.seq,
	};
	const cmp = by[order];
	if (!cmp) throw invalid('order');
	let all = log.filter((e) => e.type === 'm.message' && e.thread === thread).sort(cmp);
	const cursor = q.get('cursor');
	if (cursor) {
		const [score, seq] = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as [number, number];
		all = all.filter((e) => cmp({ score, seq } as Event, e) < 0);
	}
	const events = all.slice(0, limit).map((e) => {
		const mine = me ? mineOn(log, e.id, me) : {};
		return Object.keys(mine).length > 0 ? { ...e, my_reactions: mine } : e;
	});
	const last = events.at(-1);
	return {
		events,
		...(all.length > limit && last
			? { next: Buffer.from(JSON.stringify([last.score, last.seq])).toString('base64url') }
			: {}),
	};
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
	const parts: Buffer[] = [];
	for await (const p of req) parts.push(p as Buffer);
	return Buffer.concat(parts);
}
