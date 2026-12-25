import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type WebSocket, WebSocketServer } from 'ws';

// An in-memory flux server for tests, written against docs/protocol.md. It has
// one tenant, forgets everything when it stops, and can be told to misbehave.
// Only HS256 is accepted for a user token.

type Policy = 'anyone' | 'users' | 'writers';

export interface FakeBoard {
	id: string;
	preset?: 'comments' | 'chat';
	write?: Policy;
	react?: Policy;
	anonymity?: 'tenant' | 'board' | 'session' | 'off';
	publicRead?: boolean;
	typing?: boolean;
	presence?: boolean;
}

export interface FakeOptions {
	boards: FakeBoard[];
	/** `kid` -> HS256 secret */
	keys?: Record<string, string>;
	/** How long a session lives, in ms. */
	sessionTtl?: number;
	port?: number;
	host?: string;
}

interface Participant {
	id: string;
	kind: 'anon' | 'user' | 'staff';
	name: string;
	roles: string[];
}

interface Session {
	board: FakeBoard;
	participant: Participant | null;
	expires: number;
}

interface Event {
	id: string;
	seq: number;
	type: string;
	ts: string;
	sender: { id: string; kind: string; name: string };
	body: string;
	content: unknown;
	target: string | null;
	thread: string | null;
	reply_to: string | null;
	key: string | null;
	relates_to: string | null;
	edited_seq: number | null;
	redacted: boolean;
	reactions: Record<string, number>;
	reply_count: number;
	score: number;
}

interface Overrides {
	write?: Policy | null;
	react?: Policy | null;
	closed?: boolean;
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
}

interface Client {
	ws: WebSocket;
	session: Session | null;
	subs: Set<string>;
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
const relations = new Set(['m.reaction', 'm.edit', 'm.redaction']);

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
	readonly #keys: Record<string, string>;
	readonly #secret = randomBytes(32);
	readonly #sessions = new Map<string, Session>();
	readonly #rooms = new Map<string, Room>();
	readonly #clients = new Set<Client>();
	/** What staff set of a room, which need not have been written to. */
	readonly #overrides = new Map<string, Overrides>();
	/** By participant id. */
	readonly #sanctions = new Map<string, Sanction>();
	readonly #http: Server;
	readonly #wss: WebSocketServer;
	readonly #opts: FakeOptions;

	#lives = 0;
	#drop = 0;
	#hold = 0;
	#held: (() => void)[] = [];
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

	/** Loses the next `n` event deliveries, counted per receiving socket. */
	dropDeliveries(n: number): void {
		this.#drop = n;
	}

	/** Holds the next `n` event deliveries and then makes them in reverse. */
	reorderDeliveries(n: number): void {
		this.#hold = n;
	}

	/** Makes the deliveries held so far, in reverse. */
	releaseDeliveries(): void {
		this.#hold = 0;
		for (const f of this.#held.splice(0).reverse()) f();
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

	/** Stores what the next `n` POSTs of events say and cuts the connection instead of answering. */
	loseAnswers(n: number): void {
		this.#lose = n;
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
	}

	deleteRoom(board: string, room: string, tell = true): void {
		this.#rooms.delete(keyOf(board, room));
		this.#overrides.delete(keyOf(board, room));
		if (tell) this.tellRoom(board, room, true);
	}

	#make(board: string, name: string): Room {
		const key = keyOf(board, name);
		let r = this.#rooms.get(key);
		if (!r) {
			r = { board, name, generation: `g${++this.#lives}`, head: 0, floor: 1, log: [], byId: new Map(), read: new Map() };
			this.#rooms.set(key, r);
		}
		return r;
	}

	/** Bans or mutes a participant, or with null lets them be again. */
	restrict(participant: string, sanction: Sanction | null): void {
		if (!sanction) return void this.#sanctions.delete(participant);
		this.#sanctions.set(participant, sanction);
		if (sanction.code !== 'banned') return;
		for (const c of this.#clients) {
			const who = c.session;
			if (who?.participant?.id !== participant) continue;
			if (!sanction.room || c.subs.has(keyOf(who.board.id, sanction.room))) this.#bye(c, 'banned');
		}
	}

	redactByStaff(board: string, room: string, target: string): void {
		const staff: Participant = { id: 'staff', kind: 'staff', name: 'staff', roles: ['moderator'] };
		const session = { board: this.#boards.get(board)!, participant: staff, expires: Infinity };
		this.#write(session, room, { id: randomUUID(), type: 'm.redaction', target });
	}

	/** Tells the sockets on a room what became of it. */
	tellRoom(board: string, room: string, deleted: boolean): void {
		const { write, react, closed } = this.#policy(this.#boards.get(board)!, room);
		for (const c of this.#clients) {
			if (c.subs.has(keyOf(board, room))) say(c, { op: 'room', board, room, write, react, closed, deleted });
		}
	}

	#policy(board: FakeBoard, room: string): { write: Policy; react: Policy; closed: boolean } {
		const o = this.#overrides.get(keyOf(board.id, room)) ?? {};
		return {
			write: o.write ?? board.write ?? 'anyone',
			react: o.react ?? board.react ?? 'anyone',
			closed: o.closed ?? false,
		};
	}

	/** Refuses who is banned, or with `mutes` muted, from the room or, without one, the board. */
	#admit(who: Participant | null, room: string | null, mutes: boolean): void {
		const s = who && this.#sanctions.get(who.id);
		if (!s || (s.room !== undefined && s.room !== room) || (s.code === 'muted' && !mutes)) return;
		if (s.until && Date.parse(s.until) <= Date.now() + this.clockAhead) return;
		throw new Refusal(403, s.code, `you are ${s.code} here`, { until: s.until });
	}

	// HTTP.

	async #serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? '/', 'http://x');
		res.setHeader('Access-Control-Allow-Origin', '*');
		res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
		res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT');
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
			const text = await readBody(req);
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

		const m = /^\/v1\/boards\/([^/]+)\/rooms\/([^/]+)(\/events|\/read)?$/.exec(url.pathname);
		if (!m) throw new Refusal(404, 'not_found', 'no such path');
		const board = this.#boards.get(decodeURIComponent(m[1]!));
		const name = decodeURIComponent(m[2]!);
		if (!board) throw new Refusal(404, 'not_found', 'no such board');

		const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
		let session: Session | null = null;
		if (token !== undefined) session = this.#session(token);
		else if (!(board.publicRead && req.method === 'GET')) throw unauthenticated('no session');
		if (session && session.board.id !== board.id) throw forbidden('the session is for another board');
		if (board.publicRead && req.method === 'GET' && !session) {
			res.setHeader('Cache-Control', 'public, max-age=2');
		}

		const q = url.searchParams;
		switch (`${req.method} ${m[3] ?? ''}`) {
			case 'GET ': {
				const r = this.#rooms.get(keyOf(board.id, name));
				const { write, react, closed } = this.#policy(board, name);
				const who = session?.participant ?? null;
				let may = !closed;
				try {
					this.#admit(who, name, true);
				} catch {
					may = false;
				}
				return {
					head_seq: r?.head ?? 0,
					floor_seq: r?.floor ?? 1,
					generation: r?.generation ?? null,
					write,
					react,
					closed,
					can_write: may && allowed(write, who),
					can_react: may && allowed(react, who),
					read_seq: session?.participant ? (r?.read.get(session.participant.id) ?? 0) : null,
				};
			}
			case 'GET /events': {
				const limit = Math.min(200, intOf(q, 'limit') ?? 50);
				if (limit < 1) throw invalid('limit');
				const r = this.#rooms.get(keyOf(board.id, name));
				const log = r?.log ?? [];
				if ((q.get('view') ?? 'messages') === 'log') {
					return {
						...readLog(log, q, limit),
						head_seq: r?.head ?? 0,
						floor_seq: r?.floor ?? 1,
						generation: r?.generation ?? null,
					};
				}
				return { ...readMessages(log, q, limit, session?.participant?.id), head_seq: r?.head ?? 0 };
			}
			case 'POST /events':
				return this.#write(session!, name, body);
			case 'PUT /read': {
				return { read_seq: this.#markRead(session!, name, Number(body['seq'])) };
			}
		}
		throw new Refusal(404, 'not_found', 'no such path');
	}

	// Sessions.

	#openSession(body: Record<string, unknown>): unknown {
		const board = this.#boards.get(String(body['board']));
		if (!board) throw new Refusal(404, 'not_found', 'no such board');
		let participant: Participant | null = null;
		const name = typeof body['name'] === 'string' ? body['name'] : '';
		const anonymity = board.anonymity ?? 'tenant';

		if (typeof body['user_token'] === 'string') {
			const c = this.#verify(body['user_token'], board.id);
			participant = {
				id: this.#pid('user', c.sub),
				kind: 'user',
				name: c.name ?? `user-${c.sub.slice(0, 4)}`,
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
		this.#sessions.set(token, { board, participant, expires });
		return {
			token,
			expires_at: new Date(expires + this.clockAhead).toISOString(),
			expires_in: secondsLeft(expires),
			participant,
			can_write: allowed(board.write ?? 'anyone', participant),
			board: {
				id: board.id,
				preset: board.preset ?? 'comments',
				write: board.write ?? 'anyone',
				react: board.react ?? 'anyone',
				features: { typing: board.typing ?? true, presence: board.presence ?? true },
			},
		};
	}

	#pid(kind: string, subject: string): string {
		const d = createHmac('sha256', this.#secret).update(`${kind}\0${subject}`).digest();
		return `p_${Array.from(d.subarray(0, 26), (b) => 'abcdefghijklmnopqrstuvwxyz234567'[b % 32]).join('')}`;
	}

	#verify(jwt: string, board: string): { sub: string; name?: string; roles?: string[] } {
		const [h, p, s] = jwt.split('.');
		if (!h || !p || !s) throw unauthenticated('user_token is not a JWT');
		const header = JSON.parse(Buffer.from(h, 'base64url').toString()) as { kid?: string; alg?: string };
		const secret = this.#keys[header.kid ?? ''];
		if (!secret || header.alg !== 'HS256') throw unauthenticated('user_token has an unknown key');
		const want = createHmac('sha256', secret).update(`${h}.${p}`).digest();
		const got = Buffer.from(s, 'base64url');
		if (got.length !== want.length || !timingSafeEqual(got, want)) throw unauthenticated('user_token has a bad signature');
		const c = JSON.parse(Buffer.from(p, 'base64url').toString());
		if (!c.sub || !c.exp || c.exp * 1000 < Date.now()) throw unauthenticated('user_token has expired');
		if (c.board && c.board !== board) throw forbidden('user_token is for another board');
		return c;
	}

	#session(token: string): Session {
		const s = this.#sessions.get(token);
		if (!s || s.expires <= Date.now()) throw unauthenticated('the session has expired');
		return s;
	}

	// Writing.

	#write(session: Session, name: string, d: Record<string, unknown>): { event: Event; duplicate: boolean } {
		const { board, participant } = session;
		if (!participant) throw forbidden('a reader cannot write');
		if (Buffer.byteLength(name) > 200 || ['', '.', '..'].includes(name)) throw invalid('room');
		const id = d['id'];
		const type = d['type'];
		if (typeof id !== 'string' || !UUID.test(id)) throw invalid('id must be a lowercase UUID');
		if (typeof type !== 'string' || !type.includes('.')) throw invalid('type');

		const key = keyOf(board.id, name);
		const old = this.#rooms.get(key)?.byId.get(id);
		if (old) {
			if (old.sender.id !== participant.id) throw new Refusal(409, 'already', 'the id is taken');
			return { event: clone(old), duplicate: true };
		}

		if (this.#limit.left > 0) {
			this.#limit.left--;
			throw new Refusal(429, 'rate_limited', 'too fast', { retry_after: this.#limit.retryAfter });
		}
		this.#admit(participant, name, true);
		const policy = this.#policy(board, name);
		if (policy.closed && type !== 'm.redaction') throw forbidden('the room is closed');
		const write = allowed(policy.write, participant);
		const react = allowed(policy.react, participant);
		if (!(type === 'm.redaction' ? write || react : type === 'm.reaction' ? react : write)) {
			throw forbidden('the policy does not allow it');
		}

		const str = (k: string): string | null => (typeof d[k] === 'string' ? (d[k] as string) : null);
		const body = str('body') ?? '';
		if (Buffer.byteLength(body) > 16 * 1024) throw new Refusal(413, 'too_large', 'body');
		if (d['content'] !== undefined && Buffer.byteLength(JSON.stringify(d['content'])) > 64 * 1024) {
			throw new Refusal(413, 'too_large', 'content');
		}

		let room = this.#rooms.get(key);
		const target = str('target') ? room?.byId.get(str('target')!) : undefined;
		const thread = str('thread') ? room?.byId.get(str('thread')!) : undefined;
		const e: Event = {
			id,
			seq: 0,
			type,
			ts: new Date().toISOString(),
			sender: { id: participant.id, kind: participant.kind, name: participant.name },
			body,
			content: d['content'] ?? null,
			target: str('target'),
			thread: str('thread'),
			reply_to: str('reply_to'),
			key: str('key'),
			relates_to: null,
			edited_seq: null,
			redacted: false,
			reactions: {},
			reply_count: 0,
			score: 0,
		};

		const moderator = participant.roles.includes('moderator');
		switch (type) {
			case 'm.message':
				if (e.thread && (thread?.type !== 'm.message' || thread.thread)) throw invalid('thread is not a top-level message');
				break;
			case 'm.reaction':
				if (!target) throw new Refusal(404, 'not_found', 'target');
				if (relations.has(target.type) || target.redacted) throw invalid('target');
				if (!e.key || Buffer.byteLength(e.key) > 64) throw invalid('key');
				{
					const mine = mineOn(room!.log, e.target!, participant.id)[e.key];
					if (mine) throw new Refusal(409, 'already', 'this reaction is there already', { event_id: mine });
				}
				break;
			case 'm.edit':
				if (!target) throw new Refusal(404, 'not_found', 'target');
				if (target.type !== 'm.message' || target.redacted) throw invalid('target');
				if (target.sender.id !== participant.id) throw forbidden('only the sender edits a message');
				break;
			case 'm.redaction':
				if (!target) throw new Refusal(404, 'not_found', 'target');
				if (target.type === 'm.edit' || target.type === 'm.redaction') throw invalid('target cannot be redacted');
				if (target.sender.id !== participant.id && !moderator) throw forbidden('not yours');
				if (target.redacted) throw new Refusal(409, 'already', 'it is redacted already');
				break;
		}

		if (!room) {
			room = this.#make(board.id, name);
		}
		e.seq = ++room.head;

		if (type === 'm.message' && thread) thread.reply_count++;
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
			if (t.type === 'm.reaction') {
				e.relates_to = t.target;
				e.key = t.key;
				const on = room.byId.get(t.target!);
				if (on && !on.redacted) {
					on.reactions[t.key!]!--;
					if (on.reactions[t.key!] === 0) delete on.reactions[t.key!];
					on.score--;
				}
			} else {
				t.body = '';
				t.content = null;
				t.reactions = {};
				t.score = 0;
				for (const x of room.log) {
					if (x.type === 'm.edit' && x.target === t.id) Object.assign(x, { body: '', content: null });
				}
			}
		}

		room.log.push(e);
		room.byId.set(id, e);
		const sent = clone(e);
		this.#publish(room, { op: 'event', board: board.id, room: name, event: sent });
		return { event: sent, duplicate: false };
	}

	#markRead(session: Session, name: string, seq: number): number {
		if (!session.participant) throw forbidden('a reader has no read position');
		if (!Number.isInteger(seq) || seq < 0) throw invalid('seq');
		const r = this.#rooms.get(keyOf(session.board.id, name));
		if (!r) return 0;
		const id = session.participant.id;
		const at = Math.max(r.read.get(id) ?? 0, Math.min(seq, r.head));
		r.read.set(id, at);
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
				this.#held.push(() => c.ws.send(text));
				if (--this.#hold === 0) this.releaseDeliveries();
				continue;
			}
			c.ws.send(text);
		}
	}

	#accept(ws: WebSocket): void {
		const c: Client = { ws, session: null, subs: new Set(), timer: undefined };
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
			try {
				this.#frame(c, f);
			} catch (e) {
				const r = e instanceof Refusal ? e : new Refusal(503, 'unavailable', String(e));
				say(c, { op: 'err', ref: f['ref'], code: r.code, message: r.message, ...r.more });
				if (!c.session) ws.close();
			}
		});
	}

	#frame(c: Client, f: { op: string; [key: string]: unknown }): void {
		if (f.op === 'hello') {
			const s = this.#session(String(f['token']));
			if (c.session && c.session.board !== s.board) throw forbidden('the connection is for another board');
			c.session = s;
			clearTimeout(c.timer);
			c.timer = setTimeout(() => this.#bye(c, 'expired'), s.expires - Date.now());
			return say(c, {
				op: 'ready',
				participant: s.participant,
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
				this.#admit(participant, name, false);
				if (!c.subs.has(key) && c.subs.size >= MAX_SUBS) throw new Refusal(413, 'too_large', 'a connection holds 50 subscriptions');
				c.subs.add(key);
				const frame = this.#subFrame(board.id, name);
				if (this.#cross.left > 0) {
					this.#cross.left--;
					say(c, frame);
					frame.head_seq = Math.max(0, frame.head_seq - this.#cross.behind);
				}
				say(c, { ...frame, ref: f['ref'] });
				this.#presence(key);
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
				if (!participant || board.typing === false || !c.subs.has(key)) return;
				if (!allowed(this.#policy(board, name).write, participant)) return;
				const { roles: _, ...who } = participant;
				for (const o of this.#clients) {
					if (o.session?.participant?.id !== participant.id && o.subs.has(key)) {
						say(o, { op: 'typing', board: board.id, room: name, participant: who, on: f['on'] === true });
					}
				}
				return;
			}
			case 'read':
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

	#presence(key: string): void {
		const [board, room] = JSON.parse(key) as [string, string];
		if (this.#boards.get(board)?.presence === false) return;
		const on = [...this.#clients].filter((c) => c.subs.has(key));
		for (const c of on) say(c, { op: 'presence', board, room, count: on.length });
	}

	#bye(c: Client, code: string): void {
		say(c, { op: 'bye', code });
		c.ws.close();
	}
}

function say(c: Client, frame: unknown): void {
	if (c.ws.readyState === 1) c.ws.send(JSON.stringify(frame));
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

function allowed(p: Policy, who: Participant | null): boolean {
	if (!who) return false;
	if (p === 'anyone') return true;
	if (p === 'users') return who.kind === 'user';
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

function readMessages(log: Event[], q: URLSearchParams, limit: number, me: string | undefined): object {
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

async function readBody(req: IncomingMessage): Promise<string> {
	const parts: Buffer[] = [];
	for await (const p of req) parts.push(p as Buffer);
	return Buffer.concat(parts).toString();
}
