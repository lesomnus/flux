import { FluxError } from './errors.ts';
import { Http } from './http.ts';
import { Room } from './room.ts';
import { Sessions, type SessionSnapshot } from './session.ts';
import { Connection, type ConnectionSnapshot, type SocketOptions, type WebSocketConstructor } from './socket.ts';
import { defaultStorage, loadSeed, type SeedStorage } from './storage.ts';
import type { Store } from './store.ts';
import type { TimelineOptions } from './timeline.ts';

/** What {@link createFlux} takes. */
export interface FluxOptions {
	/** Where the message server is, such as `https://flux.example.com`. */
	url: string;
	/** The id of the board. */
	board: string;
	/**
	 * What makes an anonymous visitor who they are; whoever holds it is them.
	 * Without it the SDK makes one at random and keeps it in `storage`. Null asks
	 * for no identity at all, which gives a reader on most boards.
	 */
	seed?: string | null;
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
	 * Set it when the board has public reads. Reading then takes no session, so a
	 * page of comments needs one cacheable request; the answer may be a few
	 * seconds old. When the server refuses, the SDK opens a session after all.
	 */
	publicRead?: boolean;
	/** Used in place of the global `fetch`. */
	fetch?: typeof fetch;
	/** Used in place of the global `WebSocket`. */
	WebSocket?: WebSocketConstructor;
	/** How the socket is kept. */
	socket?: SocketOptions;
	/** How timelines are kept. */
	timeline?: TimelineOptions;
	/** How many times to try a write before it fails. 5 by default, which is about 5 to 10 seconds when nothing answers at once. */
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
	/** How the socket is doing. */
	readonly connection: Store<ConnectionSnapshot>;

	readonly #sessions: Sessions;
	readonly #socket: Connection;
	readonly #rooms = new Map<string, Room>();
	readonly #make: (name: string) => Room;

	/** @internal */
	constructor(options: FluxOptions) {
		const { userToken, seed, storage } = options;
		const base = options.url.replace(/\/+$/, '');
		if (!/^https?:\/\//.test(base)) throw new FluxError('invalid', 'url must begin with http:// or https://');

		const http = new Http(base, options.fetch ?? ((...args) => globalThis.fetch(...args)));
		let kept: string | undefined;
		const sessions = new Sessions(http, options.board, {
			seed: () => (seed === undefined ? (kept ??= loadSeed(storage ?? defaultStorage())) : seed),
			userToken: typeof userToken === 'string' ? () => userToken : userToken,
			name: options.name,
		});
		const socket = new Connection(
			`${base.replace(/^http/, 'ws')}/v1/ws`,
			options.board,
			sessions,
			options.WebSocket ?? (globalThis.WebSocket as WebSocketConstructor | undefined),
			options.socket ?? {},
		);

		this.board = options.board;
		this.session = sessions.state;
		this.connection = socket.state;
		this.#sessions = sessions;
		this.#socket = socket;

		let bare = options.publicRead ?? false;
		this.#make = (name) =>
			new Room(name, {
				board: options.board,
				http,
				sessions,
				socket,
				timeline: options.timeline ?? {},
				sendAttempts: options.sendAttempts ?? 5,
				retryDelay: options.retryDelay ?? 500,
				bare: () => bare,
				refuseBare: () => {
					bare = false;
				},
			});

		let me = sessions.participant?.id;
		sessions.state.subscribe(() => {
			for (const room of this.#rooms.values()) room.sessionChanged();
			if (me === sessions.participant?.id) return;
			me = sessions.participant?.id;
			for (const room of this.#rooms.values()) room.viewerChanged();
		});
	}

	/**
	 * The room of this name: 1 to 200 bytes, and not `.` or `..`. It need not
	 * exist: the first write makes it.
	 */
	room(name: string): Room {
		// These would name another path once in a URL.
		if (name === '' || name === '.' || name === '..') {
			throw new FluxError('invalid', `${JSON.stringify(name)} cannot be the name of a room`);
		}
		let room = this.#rooms.get(name);
		if (!room) this.#rooms.set(name, (room = this.#make(name)));
		return room;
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

	/** Closes the socket and stops every timer. The client cannot be used after. */
	close(): void {
		this.#sessions.close();
		this.#socket.dispose();
		for (const room of this.#rooms.values()) room.dispose();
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
