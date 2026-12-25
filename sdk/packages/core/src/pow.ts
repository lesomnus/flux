import { FluxError } from './errors.ts';
import { sleep } from './util.ts';

/**
 * @internal Makes a function that tries `count` numbers from `from` on, and gives the first that solves the
 * puzzle, or -1. Its text is run in a worker, so nothing outside of it may be named in here.
 */
export function miner(puzzle: string, difficulty: number): (from: number, count: number) => number {
	const [k, start]: [number[], number[]] = [[], []];
	const frac = (x: number) => ((x - Math.floor(x)) * 4294967296) | 0;
	for (let n = 2; k.length < 64; n++) {
		let prime = true;
		for (let d = 2; d * d <= n; d++) if (n % d === 0) prime = false;
		if (!prime) continue;
		if (start.length < 8) start.push(frac(Math.sqrt(n)));
		k.push(frac(Math.cbrt(n)));
	}
	const K = new Int32Array(k);
	const w = new Int32Array(64);
	const block = (h: Int32Array, out: Int32Array) => {
		for (let i = 16; i < 64; i++) {
			const x = w[i - 15]!;
			const y = w[i - 2]!;
			const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
			const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
			w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
		}
		let a = h[0]!, b = h[1]!, c = h[2]!, d = h[3]!, e = h[4]!, f = h[5]!, g = h[6]!, q = h[7]!;
		for (let i = 0; i < 64; i++) {
			const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const t = (q + s1 + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) | 0;
			const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const u = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
			q = g; g = f; f = e; e = (d + t) | 0; d = c; c = b; b = a; a = (t + u) | 0;
		}
		out[0] = (h[0]! + a) | 0; out[1] = (h[1]! + b) | 0; out[2] = (h[2]! + c) | 0; out[3] = (h[3]! + d) | 0;
		out[4] = (h[4]! + e) | 0; out[5] = (h[5]! + f) | 0; out[6] = (h[6]! + g) | 0; out[7] = (h[7]! + q) | 0;
	};
	// A puzzle is of letters, digits and dots.
	const text = `${puzzle}.`;
	const put = (at: number, byte: number) => {
		w[at >> 2]! |= byte << (24 - (at % 4) * 8);
	};
	// What is the same for all of them is hashed once.
	const h = new Int32Array(start);
	const whole = text.length - (text.length % 64);
	for (let i = 0; i < whole; i += 64) {
		w.fill(0);
		for (let j = 0; j < 64; j++) put(j, text.charCodeAt(i + j));
		block(h, h);
	}
	const rest = text.slice(whole);
	const sum = new Int32Array(8);
	return (from, count) => {
		for (let n = from; n < from + count; n++) {
			const tail = rest + n;
			w.fill(0);
			for (let i = 0; i < tail.length && i < 64; i++) put(i, tail.charCodeAt(i));
			if (tail.length < 64) put(tail.length, 128);
			let state = h;
			if (tail.length > 55) {
				block(h, sum);
				state = sum;
				w.fill(0);
				for (let i = 64; i < tail.length; i++) put(i - 64, tail.charCodeAt(i));
				if (tail.length >= 64) put(tail.length - 64, 128);
			}
			w[15] = (whole + tail.length) * 8;
			block(state, sum);
			// 24 bits at most are asked for, so the first word has them.
			if (Math.clz32(sum[0]!) >= difficulty) return n;
		}
		return -1;
	};
}

/** The part of a worker that is used. */
interface WorkerLike {
	onmessage: ((e: { data: number }) => void) | null;
	onerror: ((e: Event) => void) | null;
	postMessage(message: unknown): void;
	terminate(): void;
}

const STEP = 5_000;

/** @internal What a worker does: it is told a puzzle, and tells how many it tried or, as a negative number less one, the solution. */
export function serve(make: typeof miner, scope: { onmessage: ((e: { data: [string, number] }) => void) | null; postMessage(n: number): void }): void {
	scope.onmessage = ({ data }) => {
		const mine = make(...data);
		for (let n = 0; ; n += 5_000) {
			const found = mine(n, 5_000);
			if (found >= 0) return scope.postMessage(-1 - found);
			if (n % 20_000 === 0) scope.postMessage(n);
		}
	};
}

/** With a list of allowed policies a page lets each be made once. */
let policy: { createScriptURL(s: string): unknown } | undefined;

/** @internal Has a page that forbids it say so with an error, for the way without. */
function begin(file: string | undefined): { worker: WorkerLike; over: () => void } {
	const g = globalThis as unknown as {
		Worker: new (url: unknown) => WorkerLike;
		trustedTypes?: { createPolicy(name: string, rules: { createScriptURL: (s: string) => string }): { createScriptURL(s: string): unknown } };
	};
	const url = file ?? URL.createObjectURL(new Blob([`(${serve})(${miner},self)`], { type: 'text/javascript' }));
	const over = () => {
		if (!file) URL.revokeObjectURL(url);
	};
	try {
		policy ??= g.trustedTypes?.createPolicy('flux', { createScriptURL: (s) => s });
		const trusted = policy?.createScriptURL(url) ?? url;
		return { worker: new g.Worker(trusted), over };
	} catch (e) {
		over();
		throw e;
	}
}

/** Where the page draws and takes keys, no longer than this at a time, in ms. */
const SLICE_MS = 12;

/**
 * @internal Solves a puzzle: in a worker, or where there can be none here, bit by bit.
 * `onProgress` hears how many numbers were tried.
 */
export async function solve(
	{ puzzle, difficulty }: { puzzle: string; difficulty: number },
	{ signal, onProgress, worker }: { signal: AbortSignal; onProgress: (tried: number) => void; worker?: string | false | undefined },
): Promise<string> {
	const aborted = () => new FluxError('aborted', 'aborted');
	if (signal.aborted) throw aborted();
	if (worker !== false && typeof (globalThis as { Worker?: unknown }).Worker === 'function' && typeof document !== 'undefined') {
		const found = await inWorker(puzzle, difficulty, worker, signal, onProgress).catch(() => null);
		if (signal.aborted) throw aborted();
		if (found !== null) return found;
	}
	const mine = miner(puzzle, difficulty);
	let size = 500;
	for (let n = 0; ; ) {
		const began = Date.now();
		const found = mine(n, size);
		if (found >= 0) return String(found);
		n += size;
		const took = Date.now() - began;
		size = Math.min(STEP * 10, Math.max(100, Math.round(size * Math.min(2, SLICE_MS / Math.max(1, took)))));
		onProgress(n);
		await sleep(0, signal);
	}
}

function inWorker(puzzle: string, difficulty: number, file: string | undefined, signal: AbortSignal, onProgress: (tried: number) => void): Promise<string> {
	return new Promise((resolve, reject) => {
		const { worker, over } = begin(file);
		const end = () => {
			worker.terminate();
			over();
			signal.removeEventListener('abort', stop);
		};
		const stop = () => {
			end();
			reject(new FluxError('aborted', 'aborted'));
		};
		signal.addEventListener('abort', stop);
		worker.onerror = (e) => {
			e.preventDefault?.(); // what cannot be done there is done here
			stop();
		};
		worker.onmessage = ({ data }) => {
			if (data >= 0) return onProgress(data);
			end();
			resolve(String(-1 - data));
		};
		worker.postMessage([puzzle, difficulty]);
	});
}
