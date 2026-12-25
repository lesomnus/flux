import type { Api } from './api.ts';
import type { PageQuery } from './board.ts';
import { type Request, retrying } from './http.ts';

/** What a participant is told of: nothing, mentions and replies, or also the rooms they follow. */
export type NotificationLevel = 'off' | 'mentions' | 'all';

/** What a participant is told of on the board, while they are not looking. */
export interface NotificationPrefs {
	readonly level: NotificationLevel;
	/** What it is for who never chose. */
	readonly default: NotificationLevel;
	/** Whether writing a message in a room follows it. */
	readonly autoFollow: boolean;
	/** The `applicationServerKey` of the tenant; null when the server sends no push messages. */
	readonly pushKey: string | null;
}

/** A room that the visitor follows. */
export interface Followed {
	readonly room: string;
	readonly since: string;
}

/** One page of the rooms that the visitor follows. */
export interface FollowPage {
	/** By name. */
	readonly follows: readonly Followed[];
	/** Pass it as `cursor` to read on; null on the last page. */
	readonly next: string | null;
}

interface WirePrefs {
	level: NotificationLevel;
	default: NotificationLevel;
	auto_follow: boolean;
	push: { key: string } | null;
}

/** @internal Every call here can be made twice, so each is tried again. */
export class Notifications {
	readonly #api: Api;
	readonly #path: string;

	constructor(api: Api, board: string) {
		this.#api = api;
		this.#path = `/v1/boards/${encodeURIComponent(board)}`;
	}

	#write<T>(method: Request['method'], path: string, body: unknown): Promise<T> {
		const api = this.#api;
		return retrying(3, api.retryDelay, undefined, api.http.closing, () =>
			api.authed((token) => api.http.once<T>({ method, path: this.#path + path, body, token })),
		);
	}

	async prefs(): Promise<NotificationPrefs> {
		const { answer } = await this.#api.get<WirePrefs>(`${this.#path}/notifications`, {}, undefined, { session: true });
		return decode(answer);
	}

	async setLevel(level: NotificationLevel | null): Promise<NotificationPrefs> {
		return decode(await this.#write<WirePrefs>('PUT', '/notifications', { level }));
	}

	async follows({ cursor, limit, signal }: PageQuery): Promise<FollowPage> {
		const { answer } = await this.#api.get<{ follows: Followed[]; next?: string | null }>(`${this.#path}/follows`, { cursor, limit }, signal, {
			session: true,
		});
		return { follows: answer.follows, next: answer.next ?? null };
	}

	async following(room: string): Promise<boolean> {
		const { answer } = await this.#api.get<{ following: boolean }>(`${this.#path}${pathOf(room)}`, {}, undefined, { session: true });
		return answer.following;
	}

	async follow(room: string, following: boolean): Promise<void> {
		await this.#write('PUT', pathOf(room), { following });
	}

	async addPush(subscription: object): Promise<void> {
		await this.#write('POST', '/push', subscription);
	}

	async removePush(endpoint: string): Promise<void> {
		await this.#write('DELETE', '/push', { endpoint });
	}
}

const pathOf = (room: string) => `/rooms/${encodeURIComponent(room)}/follow`;

function decode(w: WirePrefs): NotificationPrefs {
	return { level: w.level, default: w.default, autoFollow: w.auto_follow, pushKey: w.push?.key ?? null };
}
