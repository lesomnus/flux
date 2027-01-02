import { asFluxError, FluxError, type WireError, wireError } from './errors.ts';
import type { Membership } from './people.ts';
import type { PresenceFrame, PresenceOptions } from './present.ts';
import type { Sessions } from './session.ts';
import { type Activity, isActive, type Store, Value } from './store.ts';
import { decodeEvent, type FluxEvent, type Participant, type RoomChange, type WireDraft, type WireEvent } from './types.ts';
import { backoff } from './util.ts';

/** The part of the `WebSocket` interface the SDK uses. */
export interface WebSocketLike {
	readonly readyState: number;
	onopen: ((ev: any) => unknown) | null;
	onmessage: ((ev: any) => unknown) | null;
	onclose: ((ev: any) => unknown) | null;
	onerror: ((ev: any) => unknown) | null;
	send(data: string): void;
	close(code?: number, reason?: string): void;
}

/** A constructor of {@link WebSocketLike}: the global `WebSocket`, or that of the `ws` package. */
export type WebSocketConstructor = new (url: string) => WebSocketLike;

/** What `flux.connection` holds. */
export interface ConnectionSnapshot {
	/**
	 * `idle`: nothing needs a socket. `waiting`: it dropped and is tried again
	 * after a delay, or when the app is in front and online again: see `activity`. `closed`: it will not be tried again, `error` says why;
	 * subscribing a room again starts over.
	 */
	readonly status: 'idle' | 'connecting' | 'open' | 'waiting' | 'closed';
	/** Why the last connection ended, or null when it ended normally or is up. */
	readonly error: FluxError | null;
}

/** How the socket is kept. */
export interface SocketOptions {
	/** The first delay before reconnecting, in ms; it doubles after that. 500 by default. */
	minDelay?: number;
	/** The longest delay before reconnecting, in ms. 30000 by default. */
	maxDelay?: number;
	/**
	 * How often to ask the server whether it is there, in ms. 25000 by default. A socket on which nothing at all
	 * came for two of these is given up, by the third at the latest.
	 */
	pingInterval?: number;
	/** How long to keep a socket no room uses, in ms. 5000 by default. */
	linger?: number;
}

/** @internal */
export interface Wishes {
	typing?: false;
	presence?: PresenceOptions;
}

/** @internal What a subscribed room hears. */
export interface RoomSink {
	/** What a `sub` that is being sent now says besides the room. The server takes what it lacks for the default. */
	wishes(): Wishes;
	/** The subscription is being asked for. */
	onAsk(): void;
	/** It was granted; the room's head was at `head`. */
	onSub(head: number, floor: number, generation: string | null | undefined): void;
	/** The server says unasked where the room is now. It may come before `onSub`. */
	onHead(head: number, floor: number, generation: string | null | undefined): void;
	onEvent(event: FluxEvent): void;
	onTyping(participant: Participant, on: boolean): void;
	onPresence(change: PresenceFrame): void;
	/** Who is there, from the answer to a `sub`; null when it has no list. */
	onPresent(all: Participant[] | null, truncated: boolean): void;
	/** Staff changed or deleted the room. */
	onRoom(change: RoomChange): void;
	/** The socket is gone; `onSub` comes again when it is back. */
	onDown(): void;
	/** The room will not be subscribed, and is let go of. */
	onError(error: FluxError): void;
}

/** @internal What comes for the participant, whatever rooms are subscribed. */
export interface PersonSink {
	onRead(room: string, seq: number): void;
	onMention(room: string, event: FluxEvent): void;
	/** Staff changed what the participant may do in a room, or with null on the board. */
	onStanding(room: string | null): void;
	/** Somebody made it a member of a room or took it out, or gave it another role. */
	onMembership(m: Membership): void;
}

type Frame = { op: string; [key: string]: unknown };

interface Pending {
	room: string;
	/**
	 * Of a send, which goes over HTTP then. A `sub` has none: it is answered or the socket is
	 * gone, since the server takes frames one after another, and asking again would only add to them.
	 */
	timer?: ReturnType<typeof setTimeout>;
	/** For a `sub` of a room that is subscribed, to say other wishes. */
	again?: boolean;
	/** Set for a send; a pending without it is a `sub`. */
	resolve?: (e: FluxEvent) => void;
	reject?: (e: FluxError) => void;
}

/** How long the answer to a `hello` or a send may take. */
const ANSWER_MS = 10_000;
/** A connection that was heard from this long after it opened was a good one: start the backoff over. */
const STABLE_MS = 5_000;

/**
 * @internal The client's one socket: keeps it up while a room is subscribed. A
 * connection is for one board, as a client is.
 */
export class Connection {
	readonly state = new Value<ConnectionSnapshot>({ status: 'idle', error: null });

	readonly #url: string;
	readonly #board: string;
	readonly #sessions: Sessions;
	readonly #person: PersonSink;
	/** How many want the socket open though no room is subscribed. */
	#holds = 0;
	readonly #WebSocket: WebSocketConstructor | undefined;
	readonly #opts: Required<SocketOptions>;

	readonly #rooms = new Map<string, RoomSink>();
	readonly #pending = new Map<string, Pending>();
	#ws: WebSocketLike | null = null;
	/** The token the server was last told. */
	#told = '';
	#ready = false;
	#attempt = 0;
	#refs = 0;
	#readyAt = 0;
	#heardAt = 0;
	/** Bumped to make a connection attempt that is under way give up. */
	#gen = 0;
	#retry: ReturnType<typeof setTimeout> | undefined;
	#pinger: ReturnType<typeof setInterval> | undefined;
	#answer: ReturnType<typeof setTimeout> | undefined;
	#renewal: ReturnType<typeof setTimeout> | undefined;
	#lingering: ReturnType<typeof setTimeout> | undefined;
	/** Rooms that are subscribed again after a while. */
	readonly #later = new Set<ReturnType<typeof setTimeout>>();
	#disposed = false;
	readonly #activity: Store<Activity> | undefined;
	readonly #deaf: (() => void) | undefined;

	constructor(
		url: string,
		board: string,
		sessions: Sessions,
		person: PersonSink,
		ctor: WebSocketConstructor | undefined,
		opts: SocketOptions,
		activity?: Store<Activity>,
	) {
		this.#url = url;
		this.#board = board;
		this.#sessions = sessions;
		this.#person = person;
		this.#WebSocket = ctor;
		this.#opts = { minDelay: 500, maxDelay: 30_000, pingInterval: 25_000, linger: 5_000, ...opts };
		// A session renewed for any reason is told to the open socket as well.
		sessions.state.subscribe(() => this.#hello());
		globalThis.addEventListener?.('online', this.#online);
		this.#activity = activity;
		this.#deaf = activity?.subscribe(this.#moved);
	}

	get ready(): boolean {
		return this.#ready;
	}

	acquire(room: string, sink: RoomSink): void {
		if (this.#disposed) {
			sink.onError(new FluxError('closed', 'the client is closed'));
			return;
		}
		clearTimeout(this.#lingering);
		this.#rooms.set(room, sink);
		if (this.#ready) this.#sub(room);
		else this.#start();
	}

	/** Keeps the socket open without a room. */
	hold(): () => void {
		if (this.#disposed) return () => {};
		clearTimeout(this.#lingering);
		this.#holds++;
		if (!this.#ready) this.#start();
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			this.#holds--;
			this.#linger();
		};
	}

	get #wanted(): boolean {
		return this.#rooms.size > 0 || this.#holds > 0;
	}

	#start(): void {
		if (!this.#ws && this.#retry === undefined && this.state.getSnapshot().status !== 'connecting') {
			this.#attempt = 0;
			if (isActive(this.#activity)) void this.#connect();
			else this.state.set({ status: 'waiting', error: null });
		}
	}

	release(room: string): void {
		if (!this.#rooms.delete(room)) return;
		// An answer that is still to come is not for whoever subscribes the room next.
		for (const [ref, p] of [...this.#pending]) if (p.room === room && !p.reject) this.#take(ref);
		this.fire({ op: 'unsub', board: this.#board, room });
		this.#linger();
	}

	#linger(): void {
		if (this.#wanted || this.#disposed) return;
		clearTimeout(this.#lingering);
		this.#lingering = setTimeout(() => {
			if (!this.#wanted) this.#stop('idle', null);
		}, this.#opts.linger);
	}

	/** Sends an event. Rejects with `network` when the socket goes before the answer. */
	send(room: string, event: WireDraft): Promise<FluxEvent> {
		return new Promise((resolve, reject) => {
			if (!this.#ready) return reject(new FluxError('network', 'the socket is not open'));
			const ref = this.#ref();
			const timer = setTimeout(() => {
				this.#pending.delete(ref);
				reject(new FluxError('network', 'the server did not answer'));
			}, ANSWER_MS);
			this.#pending.set(ref, { room, timer, resolve, reject });
			this.fire({ op: 'send', ref, board: this.#board, room, event });
		});
	}

	/** Sends a frame nobody answers. False when there is no socket to send it on. */
	fire(frame: Frame): boolean {
		if (!this.#ready || !this.#ws) return false;
		this.#raw(frame);
		return true;
	}

	dispose(): void {
		this.#disposed = true;
		clearTimeout(this.#lingering);
		globalThis.removeEventListener?.('online', this.#online);
		this.#deaf?.();
		this.#stop('closed', new FluxError('closed', 'the client is closed'));
	}

	readonly #online = (): void => {
		if (this.#retry === undefined) return;
		clearTimeout(this.#retry);
		this.#retry = undefined;
		void this.#connect();
	};

	/** The app went to the background or offline, or came back. */
	readonly #moved = (): void => {
		const { status } = this.state.getSnapshot();
		if (status === 'idle' || status === 'closed') return;
		if (!isActive(this.#activity)) {
			this.#gen++;
			clearTimeout(this.#retry);
			this.#retry = undefined;
			this.#drop();
			this.state.set({ status: 'waiting', error: null });
		} else if (status === 'waiting') {
			clearTimeout(this.#retry);
			this.#retry = undefined;
			this.#attempt = 0;
			if (this.#wanted) void this.#connect();
			else this.#stop('idle', null);
		}
	};

	#ref(): string {
		return (++this.#refs).toString(36);
	}

	#raw(frame: Frame): void {
		try {
			this.#ws?.send(JSON.stringify(frame));
		} catch {
			// It is closing; onclose follows.
		}
	}

	async #connect(): Promise<void> {
		const gen = ++this.#gen;
		this.state.set({ status: 'connecting', error: this.state.getSnapshot().error });
		try {
			if (!this.#WebSocket) {
				throw new FluxError('invalid', 'there is no global WebSocket here: pass one to createFlux');
			}
			const session = await this.#sessions.get();
			if (gen !== this.#gen) return;

			const ws = new this.#WebSocket(this.#url);
			this.#ws = ws;
			this.#told = session.token;
			this.#answer = setTimeout(
				() => this.#lost(new FluxError('network', 'the server did not answer')),
				ANSWER_MS,
			);
			ws.onopen = () => {
				if (this.#ws === ws) this.#raw({ op: 'hello', token: this.#told });
			};
			ws.onmessage = (ev) => {
				if (this.#ws === ws) this.#receive(ev.data);
			};
			ws.onerror = () => {};
			ws.onclose = () => {
				if (this.#ws === ws) this.#lost(new FluxError('network', 'the socket closed'));
			};
		} catch (e) {
			if (gen === this.#gen) this.#lost(asFluxError(e));
		}
	}

	#receive(data: unknown): void {
		this.#heardAt = Date.now();
		let f: Frame;
		try {
			f = JSON.parse(String(data)) as Frame;
		} catch {
			return;
		}
		switch (f.op) {
			case 'ready':
				this.#sessions.left(this.#told, Number(f['expires_in']));
				if (!this.#ready) this.#opened();
				else this.#scheduleRenewal();
				return;
			case 'sub': {
				const at = [
					Number(f['head_seq']) || 0,
					Number(f['floor_seq']) || 0,
					f['generation'] as string | null | undefined,
				] as const;
				if (f['ref'] === undefined) {
					// Unasked, so it answers nothing that is pending.
					this.#sink(f)?.onHead(...at);
					return;
				}
				const p = this.#take(f['ref']);
				const sink = p && this.#rooms.get(p.room);
				if (!sink) return;
				if (p.again) sink.onHead(...at);
				else sink.onSub(...at);
				sink.onPresent((f['present'] as Participant[] | undefined) ?? null, f['present_truncated'] === true);
				return;
			}
			case 'ack':
				this.#take(f['ref'])?.resolve?.(decodeEvent(f['event'] as WireEvent));
				return;
			case 'event':
				this.#sink(f)?.onEvent(decodeEvent(f['event'] as WireEvent));
				return;
			case 'typing': {
				const who = f['participant'] as Participant | string | null;
				if (!who) return;
				const p: Participant = typeof who === 'string' ? { id: who, kind: 'anon', name: '' } : who;
				this.#sink(f)?.onTyping(p, f['on'] === true);
				return;
			}
			case 'presence':
				this.#sink(f)?.onPresence({
					count: Number(f['count']) || 0,
					joined: (f['joined'] as Participant[] | undefined) ?? [],
					left: (f['left'] as string[] | undefined) ?? [],
					present: (f['present'] as Participant[] | undefined) ?? null,
					truncated: f['truncated'] === true,
				});
				return;
			case 'room':
				this.#sink(f)?.onRoom({
					write: f['write'] as RoomChange['write'],
					react: f['react'] as RoomChange['react'],
					closed: f['closed'] === true,
					slowMode: Number(f['slow_mode']) || 0,
					deleted: f['deleted'] === true,
				});
				return;
			case 'read':
				if (f['board'] === this.#board) this.#person.onRead(String(f['room']), Number(f['read_seq']) || 0);
				return;
			case 'mention':
				if (f['board'] === this.#board) {
					this.#person.onMention(String(f['room']), decodeEvent(f['event'] as WireEvent));
				}
				return;
			case 'standing':
				if (f['board'] === this.#board) this.#person.onStanding((f['room'] as string | null | undefined) ?? null);
				return;
			case 'membership':
				if (f['board'] === this.#board) {
					const role = (f['role'] as Membership['role'] | undefined) ?? null;
					this.#person.onMembership({ room: String(f['room']), role, direct: f['direct'] === true });
				}
				return;
			case 'unsub': {
				// The room is for its members, and the visitor is none, or not any more.
				const sink = this.#sink(f);
				if (!sink) return;
				this.#rooms.delete(String(f['room']));
				sink.onError(wireError(f as WireError));
				this.#linger();
				return;
			}
			case 'err':
				this.#refused(f['ref'], wireError(f as WireError));
				return;
			case 'bye':
				this.#bye(f);
				return;
		}
	}

	#sink(f: Frame): RoomSink | undefined {
		return f['board'] === this.#board ? this.#rooms.get(String(f['room'])) : undefined;
	}

	#take(ref: unknown): Pending | undefined {
		if (typeof ref !== 'string') return undefined;
		const p = this.#pending.get(ref);
		if (!p) return undefined;
		this.#pending.delete(ref);
		clearTimeout(p.timer);
		return p;
	}

	#opened(): void {
		clearTimeout(this.#answer);
		this.#ready = true;
		this.#readyAt = Date.now();
		this.state.set({ status: 'open', error: null });
		this.#pinger = setInterval(() => {
			// Two silent intervals: the other end is gone and TCP has not noticed. Or one frame takes
			// the server that long, which looks the same from here.
			if (Date.now() - this.#heardAt > this.#opts.pingInterval * 2) {
				this.#lost(new FluxError('network', 'the server went silent'));
			} else {
				this.#raw({ op: 'ping' });
			}
		}, this.#opts.pingInterval);
		this.#hello();
		this.#scheduleRenewal();
		for (const room of this.#rooms.keys()) this.#sub(room);
	}

	/** Tells an open socket about a session newer than the one it was opened with. */
	#hello(): void {
		const s = this.#sessions.current;
		if (!this.#ready || !s || s.token === this.#told) return;
		this.#told = s.token;
		this.#raw({ op: 'hello', token: s.token });
		this.#scheduleRenewal();
	}

	#scheduleRenewal(): void {
		clearTimeout(this.#renewal);
		const s = this.#sessions.current;
		if (!s) return;
		const plan = (ms: number) => {
			this.#renewal = setTimeout(() => {
				// Success comes back through the session's store, to #hello.
				this.#sessions.renew(s.token).catch((e: unknown) => {
					if (this.#ready) plan(Math.max(5_000, asFluxError(e).retryAfter ?? 0));
				});
			}, ms);
		};
		plan(Math.max(0, s.renew - Date.now()));
	}

	/** Subscribes a room again that is, since its wishes changed. Without a socket the next one is told. */
	resub(room: string): void {
		this.#sub(room, true);
	}

	#sub(room: string, again = false): void {
		const sink = this.#rooms.get(room);
		if (!sink || !this.#ready) return;
		const ref = this.#ref();
		this.#pending.set(ref, { room, again });
		if (!again) sink.onAsk();
		this.#raw({ op: 'sub', ref, board: this.#board, room, ...sink.wishes() });
	}

	#refused(ref: unknown, error: FluxError): void {
		const p = this.#take(ref);
		if (error.code === 'unauthenticated' && (!p || !p.reject)) {
			// The hello or a sub was refused: come back with a new session.
			void this.#renewAndLose(error);
			return;
		}
		if (!p) {
			if (!this.#ready) this.#lost(error);
			return;
		}
		if (p.reject) {
			p.reject(error);
		} else if (error.retryable) {
			const timer = setTimeout(() => {
				this.#later.delete(timer);
				this.#sub(p.room, p.again);
			}, Math.max(error.retryAfter ?? 0, backoff(1, 1_000, 5_000)));
			this.#later.add(timer);
		} else {
			const sink = this.#rooms.get(p.room);
			this.release(p.room);
			sink?.onError(error);
		}
	}

	#bye({ code, room, until }: Frame): void {
		switch (code) {
			case 'banned': {
				const error = new FluxError('banned', 'the participant is banned', { until: (until as string | null) ?? undefined });
				if (typeof room !== 'string') {
					// From the board: the next session is a reader's.
					void this.#renewAndLose(error);
					return;
				}
				// From one room. The others go on with the same session.
				const sink = this.#rooms.get(room);
				this.#rooms.delete(room);
				this.#lost(new FluxError('unavailable', `the server closed the socket for a ban from ${room}`));
				sink?.onError(error);
				return;
			}
			case 'expired':
				void this.#renewAndLose(new FluxError('unauthenticated', 'the session expired'));
				return;
			default:
				this.#lost(new FluxError('unavailable', `the server said bye: ${code}`));
		}
	}

	/** Drops the connection and the token it was opened with. */
	async #renewAndLose(error: FluxError): Promise<void> {
		const told = this.#told;
		this.#drop();
		const gen = ++this.#gen;
		this.state.set({ status: 'waiting', error });
		try {
			await this.#sessions.renew(told);
			if (gen === this.#gen) this.#again(error);
		} catch (e) {
			if (gen === this.#gen) this.#lost(asFluxError(e));
		}
	}

	#lost(error: FluxError): void {
		this.#gen++;
		this.#drop();
		const refused = !error.retryable && error.code !== 'unauthenticated';
		if (refused) this.#stop('closed', error);
		else this.#again(error);
	}

	#again(error: FluxError): void {
		if (!this.#wanted) {
			this.#stop('idle', null);
			return;
		}
		this.state.set({ status: 'waiting', error });
		clearTimeout(this.#retry);
		if (!isActive(this.#activity)) return; // #moved goes on
		const delay = Math.max(
			error.retryAfter ?? 0,
			backoff(this.#attempt++, this.#opts.minDelay, this.#opts.maxDelay),
		);
		this.#retry = setTimeout(() => {
			this.#retry = undefined;
			void this.#connect();
		}, delay);
	}

	/** Ends for good, until a room is subscribed again. */
	#stop(status: 'idle' | 'closed', error: FluxError | null): void {
		this.#gen++;
		clearTimeout(this.#retry);
		this.#retry = undefined;
		this.#drop();
		this.state.set({ status, error });
		if (!error) return;
		const sinks = [...this.#rooms.values()];
		this.#rooms.clear();
		for (const sink of sinks) sink.onError(error);
	}

	/** Lets go of the socket and fails what waited on it. */
	#drop(): void {
		clearTimeout(this.#answer);
		clearTimeout(this.#renewal);
		clearInterval(this.#pinger);
		for (const t of this.#later) clearTimeout(t); // all rooms are, with the next socket
		this.#later.clear();
		const ws = this.#ws;
		const was = this.#ready;
		this.#ws = null;
		this.#ready = false;
		if (was && this.#heardAt - this.#readyAt >= STABLE_MS) this.#attempt = 0;
		if (ws) {
			ws.onopen = ws.onmessage = ws.onclose = null;
			try {
				ws.close();
			} catch {
				// Already closed.
			}
		}
		for (const ref of [...this.#pending.keys()]) {
			this.#take(ref)?.reject?.(new FluxError('network', 'the socket closed'));
		}
		if (was) for (const sink of [...this.#rooms.values()]) sink.onDown();
	}
}
