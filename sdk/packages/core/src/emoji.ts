import type { Api } from './api.ts';
import { asFluxError, type FluxError } from './errors.ts';
import { type Store, Value } from './store.ts';

/** A picture that staff gave a name. As a reaction its key is `:name:`, as in a text. */
export interface Emoji {
	readonly name: string;
	/** For a `src` as it is. Another image has another one. */
	readonly url: string;
	readonly type: string;
	readonly width: number;
	readonly height: number;
	/** Whether all boards of the site have it. */
	readonly shared: boolean;
}

/** What `flux.emoji` holds. */
export interface EmojiSnapshot {
	/** By name; empty until they are read. */
	readonly emoji: readonly Emoji[];
	readonly status: 'idle' | 'loading' | 'ready' | 'error';
	readonly error: FluxError | null;
}

/** The board's own emoji. They are read once: nobody tells of a new one before `refresh()`. */
export class EmojiList implements Store<EmojiSnapshot> {
	readonly #api: Api;
	readonly #path: string;
	readonly #state = new Value<EmojiSnapshot>({ emoji: [], status: 'idle', error: null });
	#urls: ReadonlyMap<string, string> = new Map();
	#reading: Promise<void> | null = null;

	/** @internal */
	constructor(api: Api, board: string) {
		this.#api = api;
		this.#path = `/v1/boards/${encodeURIComponent(board)}/emoji`;
	}

	readonly getSnapshot = (): EmojiSnapshot => this.#state.getSnapshot();
	readonly subscribe = (listener: () => void): (() => void) => this.#state.subscribe(listener);

	/** The image of `:name:`, given with or without the colons; undefined when it is none that is known. */
	readonly url = (name: string): string | undefined => this.#urls.get(name.replace(/^:(.+):$/, '$1'));

	/** Reads them unless that was done. Never rejects: see `error` in the snapshot. */
	load(): Promise<void> {
		return this.getSnapshot().status === 'ready' ? Promise.resolve() : this.refresh();
	}

	/** Reads them again. Never rejects. */
	refresh(): Promise<void> {
		if (this.#reading) return this.#reading;
		this.#state.set({ ...this.getSnapshot(), status: 'loading' });
		return (this.#reading = this.#api
			.get<{ emoji: Emoji[] | null }>(this.#path, {}, undefined)
			.then(
				({ answer }) => {
					const emoji = answer.emoji ?? [];
					this.#urls = new Map(emoji.map((e) => [e.name, e.url]));
					this.#state.set({ emoji, status: 'ready', error: null });
				},
				(e: unknown) => this.#state.set({ ...this.getSnapshot(), status: 'error', error: asFluxError(e) }),
			)
			.finally(() => (this.#reading = null)));
	}
}
