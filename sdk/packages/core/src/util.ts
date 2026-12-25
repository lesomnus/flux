import { FluxError } from './errors.ts';

/** @internal Waits, or rejects with `aborted` when the signal fires. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new FluxError('aborted', 'aborted'));
		const done = () => {
			signal?.removeEventListener('abort', stop);
			resolve();
		};
		const stop = () => {
			clearTimeout(timer);
			reject(new FluxError('aborted', 'aborted'));
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener('abort', stop, { once: true });
	});
}

/** @internal Exponential backoff with half of it random. */
export function backoff(attempt: number, min: number, max: number): number {
	const full = Math.min(max, min * 2 ** Math.min(attempt, 20));
	return full / 2 + (Math.random() * full) / 2;
}
