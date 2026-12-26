import { randomBytes } from './uuid.ts';

/** Where the SDK keeps the seed it makes, and messages not sent yet unless `outbox` says otherwise. `localStorage` fits. */
export interface SeedStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
}

/** @internal */
export const SEED_KEY = 'flux.seed';

/** @internal `localStorage` when it is there and may be used, memory otherwise. */
export function defaultStorage(): SeedStorage {
	try {
		// Reading the property throws where storage is blocked, as in some embeds.
		const s = globalThis.localStorage;
		if (s) {
			s.getItem(SEED_KEY);
			return s;
		}
	} catch {
		// fall through
	}
	const m = new Map<string, string>();
	return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
}

/** @internal */
export function loadSeed(storage: SeedStorage): string {
	try {
		const kept = storage.getItem(SEED_KEY);
		if (kept) return kept;
	} catch {
		// Unreadable is the same as absent.
	}
	const seed = Array.from(randomBytes(32), (x) => x.toString(16).padStart(2, '0')).join('');
	try {
		storage.setItem(SEED_KEY, seed);
	} catch {
		// It lasts as long as the page then.
	}
	return seed;
}
