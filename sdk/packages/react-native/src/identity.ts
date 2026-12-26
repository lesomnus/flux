import { FluxError, type OutboxStorage, type SessionKeeper } from '@lesomnus/flux';

/** `@react-native-async-storage/async-storage`, and whatever has these three. */
export interface AsyncStorageLike {
	getItem(key: string): Promise<string | null>;
	setItem(key: string, value: string): Promise<unknown>;
	removeItem(key: string): Promise<unknown>;
}

/** The module `expo-secure-store`. */
export interface SecureStoreLike {
	getItemAsync(key: string): Promise<string | null>;
	setItemAsync(key: string, value: string): Promise<unknown>;
	deleteItemAsync(key: string): Promise<unknown>;
}

const SEED = 'flux.seed';
const AGAIN_MS = 250;

export type StorageErrorListener = (error: unknown, doing: 'read' | 'write') => void;

interface Seed {
	value: string;
	/** Whether it was there before, so that a kept session can be of it. */
	known: boolean;
	/** False for one that is only for this run of the app. */
	stored: boolean;
}

/** One for each storage, so that clients of two boards that start together are the same visitor. */
const seeds = new WeakMap<object, Promise<Seed>>();

const plain = (s: AsyncStorageLike | SecureStoreLike): AsyncStorageLike =>
	'getItemAsync' in s
		? {
				getItem: (k) => s.getItemAsync(k),
				setItem: (k, v) => s.setItemAsync(k, v),
				removeItem: (k) => s.deleteItemAsync(k),
			}
		: s;

/** Who the anonymous visitor is, from one start of the app to the next. */
export class Identity {
	readonly #storage: AsyncStorageLike | null;
	readonly #secrets: AsyncStorageLike | null;
	readonly #owner: object;
	readonly #random: (bytes: Uint8Array<ArrayBuffer>) => unknown;
	readonly #failed: StorageErrorListener;
	readonly #key: string;
	/** What a kept session has to be of. */
	readonly #of: string;

	constructor(o: {
		storage: AsyncStorageLike | SecureStoreLike | null;
		secureStorage?: AsyncStorageLike | SecureStoreLike | undefined;
		random: (bytes: Uint8Array<ArrayBuffer>) => unknown;
		onError?: StorageErrorListener | undefined;
		url: string;
		board: string;
		name?: string | undefined;
	}) {
		this.#storage = o.storage && plain(o.storage);
		this.#secrets = o.secureStorage ? plain(o.secureStorage) : this.#storage;
		this.#owner = o.secureStorage ?? o.storage ?? this;
		this.#random = o.random;
		this.#failed = (e, doing) => o.onError?.(e, doing);
		this.#key = `flux.session.${o.board}`;
		this.#of = JSON.stringify([o.url, o.name ?? null]);
	}

	readonly seed = async (): Promise<string> => (await this.#seed()).value;

	#seed(): Promise<Seed> {
		let seed = seeds.get(this.#owner);
		if (!seed) seeds.set(this.#owner, (seed = this.#load()));
		return seed;
	}

	async #load(): Promise<Seed> {
		const s = this.#secrets;
		if (s) {
			for (let tries = 1; ; tries++) {
				try {
					const value = await s.getItem(SEED);
					if (value) return { value, known: true, stored: true };
					break;
				} catch (e) {
					if (tries < 2) {
						await new Promise((r) => setTimeout(r, AGAIN_MS));
						continue;
					}
					// There may well be one, as in a keychain that is locked: writing another
					// over it would make a stranger of the visitor for good.
					this.#failed(e, 'read');
					return { value: this.#make(), known: false, stored: false };
				}
			}
		}
		const value = this.#make();
		try {
			await s?.setItem(SEED, value);
			return { value, known: false, stored: s !== null };
		} catch (e) {
			this.#failed(e, 'write');
			return { value, known: false, stored: false };
		}
	}

	#make(): string {
		const b = new Uint8Array(32);
		this.#random(b);
		// A native module that does nothing would make everybody the same visitor.
		if (b.every((x) => x === 0)) throw new FluxError('invalid', 'the random source gave nothing');
		return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
	}

	readonly keeper: SessionKeeper = {
		load: async () => {
			const s = this.#storage;
			if (!s || !(await this.#seed()).known) return null;
			try {
				const kept = JSON.parse((await s.getItem(this.#key)) ?? 'null') as { of: string; session: string } | null;
				return kept?.of === this.#of ? kept.session : null;
			} catch (e) {
				this.#failed(e, 'read');
				return null;
			}
		},
		save: async (session) => {
			const s = this.#storage;
			if (!s) return;
			try {
				if (session && (await this.#seed()).stored) await s.setItem(this.#key, JSON.stringify({ of: this.#of, session }));
				else await s.removeItem(this.#key);
			} catch (e) {
				this.#failed(e, 'write');
			}
		},
	};

	/** `storage` for the messages that are not sent yet. */
	get outbox(): OutboxStorage | false {
		const s = this.#storage;
		if (!s) return false;
		const told = <T>(p: Promise<T>, doing: 'read' | 'write') =>
			p.catch((e: unknown) => {
				this.#failed(e, doing);
				throw e;
			});
		return {
			getItem: async (k) => told(s.getItem(k), 'read'),
			setItem: async (k, v) => told(s.setItem(k, v), 'write'),
			removeItem: async (k) => told(s.removeItem(k), 'write'),
		};
	}

	/** Removes both from the device. The next session is of somebody new. */
	async forget(): Promise<void> {
		// One that is being made would be written after it was removed.
		await seeds.get(this.#owner)?.catch(() => {});
		await this.#secrets?.removeItem(SEED);
		seeds.delete(this.#owner);
		await this.#storage?.removeItem(this.#key);
	}
}
