import { FluxError } from './errors.ts';

/** @internal */
export const closedError = (): FluxError => new FluxError('closed', 'the client is closed');

/** @internal Waits, or rejects: with `aborted` when the signal fires, and with `closed` when the client is closed. */
export function sleep(ms: number, signal?: AbortSignal, closing?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const aborted = () => over(new FluxError('aborted', 'aborted'));
		const closed = () => over(closedError());
		const over = (error?: FluxError) => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', aborted);
			closing?.removeEventListener('abort', closed);
			if (error) reject(error);
			else resolve();
		};
		const timer = setTimeout(over, ms);
		if (signal?.aborted) return aborted();
		if (closing?.aborted) return closed();
		signal?.addEventListener('abort', aborted);
		closing?.addEventListener('abort', closed);
	});
}

/** @internal Exponential backoff with half of it random. */
export function backoff(attempt: number, min: number, max: number): number {
	const full = Math.min(max, min * 2 ** Math.min(attempt, 20));
	return full / 2 + (Math.random() * full) / 2;
}

/** @internal What is wrong with a room's name, if something is. */
export function checkRoom(name: string): FluxError | null {
	// The dots would name another path once in a URL.
	if (name !== '' && name !== '.' && name !== '..' && !name.includes('\0') && new TextEncoder().encode(name).length <= 200) {
		return null;
	}
	return new FluxError('invalid', `${JSON.stringify(name)} cannot be the name of a room`);
}

/** @internal The address of a server, without the slashes at its end. */
export function baseURL(url: string): string {
	const base = url.replace(/\/+$/, '');
	if (!/^https?:\/\//.test(base)) throw new FluxError('invalid', 'url must begin with http:// or https://');
	return base;
}

const MAX_TIMEOUT = 2 ** 31 - 1;

/** @internal Says of many things when their time has come, with one timer. */
export class Due {
	readonly #now: () => number;
	readonly #fire: (id: string) => void;
	readonly #at = new Map<string, number>();
	#timer: ReturnType<typeof setTimeout> | undefined;
	#next = Infinity;

	constructor(now: () => number, fire: (id: string) => void) {
		this.#now = now;
		this.#fire = fire;
	}

	add(id: string, at: number): void {
		if (Number.isNaN(at) || this.#at.has(id) || at <= this.#now()) return;
		this.#at.set(id, at);
		if (at < this.#next) this.#wait();
	}

	delete(id: string): void {
		if (this.#at.delete(id) && this.#at.size === 0) this.clear();
	}

	clear(): void {
		this.#at.clear();
		clearTimeout(this.#timer);
		this.#next = Infinity;
	}

	#wait(): void {
		clearTimeout(this.#timer);
		this.#next = Math.min(...this.#at.values());
		if (this.#next === Infinity) return;
		this.#timer = setTimeout(() => this.#look(), Math.min(MAX_TIMEOUT, Math.max(0, this.#next - this.#now()) + 5));
		// A server that renders a page is not kept for it.
		(this.#timer as { unref?: () => void }).unref?.();
	}

	#look(): void {
		const now = this.#now();
		const over = [...this.#at].filter(([, at]) => at <= now);
		for (const [id] of over) this.#at.delete(id);
		this.#wait();
		for (const [id] of over) this.#fire(id);
	}
}
