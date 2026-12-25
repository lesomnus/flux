import type { Api } from './api.ts';
import type { PageQuery } from './board.ts';
import { asFluxError, type FluxError } from './errors.ts';
import { type Request, retrying } from './http.ts';
import { type Happening, Paged, type PagedHost, type PagedOptions, type PagedSnapshot } from './paged.ts';
import { type Store, Value } from './store.ts';
import type { Participant } from './types.ts';

/** What somebody is in a room for members. An owner says who else is in it. */
export type MemberRole = 'member' | 'owner';

/** Somebody who is in a room for members. */
export interface Member {
	readonly id: string;
	/** Null, as is `name`, for somebody who was never here. */
	readonly kind: Participant['kind'] | null;
	readonly name: string | null;
	/** The site's own id of a `user`, on boards with `user_ids`: see {@link Participant.user}. */
	readonly user?: string;
	readonly role: MemberRole;
	readonly joinedAt: string;
}

/**
 * Names somebody: with `user` by the site's own id of them, which takes anybody, or by a participant's id, for
 * somebody who wrote something or was in a room for members before.
 */
export type PersonRef = string | { readonly user: string } | { readonly id: string };

/** What the visitor is in a room from now on; `role` is null when it is not in it any more. */
export interface Membership {
	readonly room: string;
	readonly role: MemberRole | null;
	/** Whether the room is a conversation. */
	readonly direct: boolean;
}

/** One page of the members of a room. */
export interface MemberPage {
	/** By id. */
	readonly members: readonly Member[];
	/** Pass it as `cursor` to read on; null on the last page. */
	readonly next: string | null;
}

/** Who was added to a room and who was removed, by id. Those of whom it was so already are not named. */
export interface MemberChange {
	readonly added: readonly string[];
	readonly removed: readonly string[];
}

/** What a new room for members is made of. */
export interface RoomDraft {
	/** 200 bytes at most. */
	title?: string;
	/** With `since_join` members read from where they joined. `all` by default. */
	history?: 'all' | 'since_join';
	/** Who else is in it, 50 at most. Nobody is asked before. */
	people?: readonly PersonRef[];
}

/** @internal */
export interface WireMember {
	id: string;
	kind: Member['kind'];
	name: string | null;
	user?: string;
	role: MemberRole;
	joined_at: string;
}

/** @internal */
export const memberOf = ({ joined_at, ...m }: WireMember): Member => ({ ...m, joinedAt: joined_at });

/** @internal */
export function nameOf(who: PersonRef): string {
	if (typeof who === 'string') return who;
	return 'user' in who ? `user:${who.user}` : who.id;
}

/** What a {@link MemberList} holds. */
export interface MemberListSnapshot extends PagedSnapshot {
	/** By id. */
	readonly members: readonly Member[];
}

/** Who is in a room. It is read again after what this page changes; nobody tells of what others do. */
export class MemberList extends Paged<Member, MemberListSnapshot> {
	readonly #room: string;

	/** @internal */
	constructor(room: string, host: PagedHost<Member>, options: PagedOptions) {
		super(host, options);
		this.#room = room;
	}

	/** @internal */
	protected compute(base: PagedSnapshot): MemberListSnapshot {
		return { ...base, members: this.items };
	}

	/** @internal */
	protected key(m: Member): string {
		return m.id;
	}

	/** @internal */
	protected apply(h: Happening, live: boolean): void {
		if (h.room !== this.#room || !live || !('members' in h || 'role' in h)) return;
		if ('role' in h && h.role === null) this.items = [];
		else void this.refresh();
	}
}

/** Somebody whom the visitor blocks. */
export interface Blocked {
	readonly id: string;
	/** Null for somebody who was never here. */
	readonly name: string | null;
	readonly at: string;
}

/** What `flux.blocks` holds. */
export interface BlocksSnapshot {
	readonly blocks: readonly Blocked[];
	readonly status: 'idle' | 'loading' | 'ready' | 'error';
	readonly error: FluxError | null;
}

/**
 * Whom the visitor blocks, on all boards of the site. It is read when a room is live, on a
 * board where participants make rooms or conversations; elsewhere after `load()`.
 *
 * Between two people of whom one blocks the other there is no conversation. In rooms they
 * share the server changes nothing: the SDK empties the messages of who is blocked, see
 * `blocked` of a message.
 */
export class Blocks implements Store<BlocksSnapshot> {
	readonly #api: Api;
	readonly #path: string;
	readonly #state = new Value<BlocksSnapshot>({ blocks: [], status: 'idle', error: null });
	#ids: ReadonlySet<string> = new Set();
	#reading: Promise<void> | null = null;
	/** Bumped when what is being read is out of date. */
	#gen = 0;

	/** @internal */
	constructor(api: Api, path: string) {
		this.#api = api;
		this.#path = `${path}/blocks`;
	}

	readonly getSnapshot = (): BlocksSnapshot => this.#state.getSnapshot();
	readonly subscribe = (listener: () => void): (() => void) => this.#state.subscribe(listener);

	/** Whether the visitor blocks them, as far as it was read. */
	readonly has = (id: string | undefined): boolean => id !== undefined && this.#ids.has(id);

	/** Reads them unless that was done. Never rejects: see `error` in the snapshot. */
	load(): Promise<void> {
		return this.getSnapshot().status === 'ready' ? Promise.resolve() : (this.#reading ?? this.refresh());
	}

	/** Reads them again, all of them. Never rejects. */
	refresh(): Promise<void> {
		const gen = ++this.#gen;
		this.#state.set({ ...this.getSnapshot(), status: 'loading' });
		const read = async () => {
			const blocks: Blocked[] = [];
			let cursor: string | undefined;
			do {
				const { answer } = await this.#api.get<{ blocks: Blocked[]; next?: string | null }>(
					this.#path, { limit: 200, cursor }, undefined, { session: true },
				);
				blocks.push(...answer.blocks);
				cursor = answer.next || undefined;
			} while (cursor && gen === this.#gen);
			return blocks;
		};
		const p = read()
			.then(
				(blocks) => {
					if (gen === this.#gen) this.#set(blocks, 'ready');
				},
				(e: unknown) => {
					if (gen === this.#gen) this.#state.set({ ...this.getSnapshot(), status: 'error', error: asFluxError(e) });
				},
			)
			.then(() => {
				if (gen === this.#gen) this.#reading = null;
				// A later read knows more: whoever waits for this one waits for that.
				return this.#reading ?? undefined;
			});
		this.#reading = p;
		return p;
	}

	/** Blocks somebody. They can tell where they have a conversation with the visitor. */
	async block(who: PersonRef): Promise<void> {
		await this.#write('PUT', who);
		const id = nameOf(who);
		if (!id.startsWith('user:') && !this.has(id)) {
			this.#set([...this.getSnapshot().blocks, { id, name: null, at: new Date().toISOString() }], 'loading');
		}
		await this.refresh();
	}

	async unblock(who: PersonRef): Promise<void> {
		await this.#write('DELETE', who);
		this.#set(this.getSnapshot().blocks.filter((b) => b.id !== nameOf(who)), 'loading');
		await this.refresh();
	}

	/** @internal The visitor is somebody else. */
	viewerChanged(): void {
		const { status } = this.getSnapshot();
		if (status === 'idle') return;
		this.#gen++;
		this.#reading = null;
		this.#ids = new Set();
		this.#state.set({ blocks: [], status: 'idle', error: null });
	}

	/** @internal Something of it may be another now. */
	stale(): void {
		if (this.getSnapshot().status !== 'idle') void this.refresh();
	}

	#write(method: Request['method'], who: PersonRef): Promise<unknown> {
		return call(this.#api, method, `${this.#path}/${encodeURIComponent(nameOf(who))}`);
	}

	#set(blocks: readonly Blocked[], status: BlocksSnapshot['status']): void {
		this.#ids = new Set(blocks.map((b) => b.id));
		this.#state.set({ blocks, status, error: null });
	}
}

/** @internal A change that can be made twice, so that it is tried again. With `once` it is not. */
export function call<T>(api: Api, method: Request['method'], path: string, body?: unknown, once = false): Promise<T> {
	return retrying(once ? 1 : 3, api.retryDelay, undefined, api.http.closing, () =>
		api.authed((token) => api.http.once<T>({ method, path, body, token })),
	);
}

/** @internal What a page of members is read with. */
export async function readMembers(api: Api, path: string, { cursor, limit, signal }: PageQuery) {
	const { answer, as } = await api.get<{ members: WireMember[]; next?: string | null }>(
		`${path}/members`, { cursor, limit }, signal, { session: true },
	);
	return { items: answer.members.map(memberOf), next: answer.next || null, as };
}
