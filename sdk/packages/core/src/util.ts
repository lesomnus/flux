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
