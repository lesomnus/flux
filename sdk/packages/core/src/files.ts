import type { Api } from './api.ts';
import { asFluxError, FluxError, isFluxError } from './errors.ts';
import { retrying } from './http.ts';
import { Derived, type Store, Value } from './store.ts';
import type { FileInfo, FileLimits } from './types.ts';
import { uuidv7 } from './uuid.ts';

/**
 * A file of a device by where it is, as React Native's pickers give it. Elsewhere the
 * `uri` has to be one that `fetch` reads, such as `blob:`.
 */
export interface LocalFile {
	/** Such as `file:///...` or `content://...`. */
	readonly uri: string;
	readonly name: string;
	/** A media type. */
	readonly type: string;
	/** In bytes, and exactly that many: the server takes no other number. */
	readonly size: number;
	/** Of a picture, in pixels. Nothing else tells them here. */
	readonly width?: number;
	readonly height?: number;
}

/** @internal */
export const isSource = (f: object): f is Blob | LocalFile => f instanceof Blob || 'uri' in f;

/** What `room.upload()` takes, beside the file. */
export interface UploadOptions {
	/** The name to give it; that of the `File` by default. */
	name?: string;
	/** Hears of each step, with how much is sent of how much, in bytes. */
	onProgress?: (sent: number, size: number) => void;
	/** Cancels the upload. */
	signal?: AbortSignal;
}

/** What an {@link Upload} holds. */
export interface UploadSnapshot {
	/** The same for as long as the upload lives. */
	readonly key: string;
	/** `done` when the bytes are there and a message can carry the file. */
	readonly status: 'uploading' | 'done' | 'failed' | 'cancelled';
	/**
	 * The file. Until the server gave it an `id` that is the `key`. In a browser its
	 * `url` shows the file from the visitor's own disk.
	 */
	readonly file: FileInfo;
	/** How many bytes are sent. */
	readonly sent: number;
	/** The same from 0 to 1. Without `XMLHttpRequest`, as in Node, it goes from 0 to 1 at once. */
	readonly progress: number;
	/** Why it failed. */
	readonly error: FluxError | null;
}

interface Ticket {
	file: { id: string; name: string; size: number; type: string; width?: number; height?: number };
	upload: { method: string; url: string; headers: Record<string, string>; expires_in: number };
}

/** @internal */
export interface UploadHost {
	path: string;
	api: Api;
	/** Asks the board what this visitor may attach; it opens a session. */
	limits(): Promise<FileLimits | null>;
}

const TRIES = 3;
/** An upload of which nothing moved for this long is given up, in ms. */
const STALL_MS = 60_000;
/** Pictures whose size cannot be told within this time go without it, in ms. */
const SHAPE_MS = 3_000;
/** What showed a file from disk needs a while to show it from the server, in ms. */
const RELEASE_MS = 30_000;
const MAX_NAME = 255;

/**
 * What is wrong with a file for a board, or null. `limits` are `board.files` of
 * the session: null for a visitor who may attach nothing. The codes are the
 * server's: `forbidden`, `too_large` and `invalid` with the reason `file_type`.
 */
export function checkFile(limits: FileLimits | null, file: { size: number; type: string }): FluxError | null {
	if (!limits) return new FluxError('forbidden', 'files cannot be attached here');
	const type = typeOf(file.type);
	const kind = `${type.split('/')[0]}/*`;
	if (!limits.types.some((t) => t === '*/*' || t === type || t === kind)) {
		return new FluxError('invalid', `files of the type ${type} are not taken`, { reason: 'file_type' });
	}
	if (file.size > limits.maxBytes) {
		return new FluxError('too_large', `a file has ${limits.maxBytes} bytes at most`, { reason: 'file_size' });
	}
	if (file.size === 0) return new FluxError('invalid', 'the file is empty', { reason: 'file_empty' });
	return null;
}

/** @internal */
export function checkCount(limits: FileLimits, count: number): FluxError | null {
	if (count <= limits.maxCount) return null;
	return new FluxError('too_large', `a message carries ${limits.maxCount} files at most`, { reason: 'file_count' });
}

/**
 * One file on its way to the server. It starts at once. `room.send({ files })`
 * takes it, whether it is done or not. Uploads that no message carries are removed
 * by the server after a day.
 */
export class Upload implements Store<UploadSnapshot> {
	readonly #host: UploadHost;
	readonly #blob: Blob | LocalFile;
	readonly #state: Value<UploadSnapshot>;
	readonly #onProgress: UploadOptions['onProgress'];
	#abort = new AbortController();
	#done!: Promise<FileInfo>;
	#ticket: (Ticket & { until: number }) | null = null;
	#shape: Promise<Shape | null> | undefined;
	#url: string | null;

	/** @internal */
	constructor(host: UploadHost, blob: Blob | LocalFile, { name, onProgress, signal }: UploadOptions = {}) {
		this.#host = host;
		this.#blob = blob;
		this.#onProgress = onProgress;
		this.#url = previewOf(blob);
		const key = uuidv7();
		this.#state = new Value<UploadSnapshot>({
			key,
			status: 'uploading',
			file: {
				id: key,
				name: shorten(name ?? (blob as Partial<File>).name ?? 'file'),
				size: blob.size,
				type: typeOf(blob.type),
				width: null,
				height: null,
				url: this.#url,
			},
			sent: 0,
			progress: 0,
			error: null,
		});
		this.#start();
		if (signal?.aborted) this.cancel();
		else signal?.addEventListener('abort', () => this.cancel(), { once: true });
	}

	readonly getSnapshot = (): UploadSnapshot => this.#state.getSnapshot();
	readonly subscribe = (listener: () => void): (() => void) => this.#state.subscribe(listener);

	/** Resolves to the file when the bytes are there; rejects when the upload failed or was cancelled. After a `retry` it is another promise. */
	get done(): Promise<FileInfo> {
		return this.#done;
	}

	/** Stops it, and forgets the file. One that is done stays on the server until it is removed there. */
	cancel(): void {
		const { status } = this.getSnapshot();
		this.release(0);
		if (status === 'cancelled') return;
		this.#abort.abort();
		this.#set({ status: 'cancelled', error: null });
	}

	/** Uploads it again when it failed or was cancelled. */
	retry(): void {
		const { status } = this.getSnapshot();
		if (status !== 'failed' && status !== 'cancelled') return;
		this.#url ??= previewOf(this.#blob);
		this.#start();
	}

	/** @internal The server does not know the file any more. */
	lost(): void {
		if (this.getSnapshot().status !== 'done') return;
		this.#ticket = null;
		this.#set({ status: 'failed', error: new FluxError('invalid', 'the file has to be uploaded again', { reason: 'not_uploaded' }) });
	}

	/** @internal The file is shown from the server now. */
	release(after = RELEASE_MS): void {
		const url = this.#url;
		if (!url) return;
		this.#url = null;
		if ('uri' in this.#blob) return; // it is the app's
		if (after > 0) setTimeout(() => URL.revokeObjectURL(url), after);
		else URL.revokeObjectURL(url);
	}

	#start(): void {
		const abort = (this.#abort = new AbortController());
		const { signal } = abort;
		this.#set({ status: 'uploading', sent: 0, progress: 0, error: null, file: { ...this.getSnapshot().file, url: this.#url } });
		this.#done = this.#run(signal).then(
			(file) => {
				if (signal.aborted) throw new FluxError('aborted', 'the upload was cancelled');
				this.#set({ status: 'done', file, sent: this.#blob.size, progress: 1 });
				return file;
			},
			(e: unknown) => {
				if (signal.aborted) throw new FluxError('aborted', 'the upload was cancelled');
				const error = asFluxError(e);
				this.#set({ status: 'failed', error });
				throw error;
			},
		);
		// Whoever does not look at `done` sees the error in the snapshot.
		this.#done.catch(() => {});
	}

	async #run(signal: AbortSignal): Promise<FileInfo> {
		const { api, path, limits } = this.#host;
		const wrong = checkFile(await limits(), { size: this.#blob.size, type: this.#blob.type });
		if (wrong) throw wrong;
		const shape = await (this.#shape ??= shapeOf(this.#blob, this.#url));
		if (signal.aborted) throw new FluxError('aborted', 'aborted');
		const { file } = this.getSnapshot();
		if (shape && file.width === null) this.#set({ file: { ...file, ...shape } });

		return api.proven(() => retrying(TRIES, api.retryDelay, signal, api.http.closing, async () => {
			// The same URL is good for another try.
			if (!this.#ticket || Date.now() > this.#ticket.until) {
				const body = { name: file.name, size: file.size, type: file.type, ...shape };
				const t = await api.authed((token) =>
					api.http.once<Ticket>({ method: 'POST', path: `${path}/files`, body, token, signal }),
				);
				this.#ticket = { ...t, until: Date.now() + t.upload.expires_in * 900 };
			}
			const { upload, file: f } = this.#ticket;
			try {
				await put(api.http.fetch, upload, this.#blob, signal, (sent) => {
					if (signal.aborted) return;
					this.#set({ sent, progress: sent / this.#blob.size });
				});
			} catch (e) {
				// The place for the bytes found something wrong, maybe with the URL.
				if (!isFluxError(e, 'network')) this.#ticket = null;
				throw e;
			}
			return {
				id: f.id,
				name: f.name,
				size: f.size,
				type: f.type,
				width: f.width ?? shape?.width ?? null,
				height: f.height ?? shape?.height ?? null,
				url: this.#url,
			};
		}), signal);
	}

	#set(change: Partial<UploadSnapshot>): void {
		const was = this.getSnapshot();
		const now = { ...was, ...change };
		this.#state.set(now);
		if (now.sent !== was.sent) this.#onProgress?.(now.sent, this.#blob.size);
	}
}

/** Sends the bytes with exactly the headers given, and without the session's token. */
function put(
	fetcher: typeof fetch,
	to: Ticket['upload'],
	file: Blob | LocalFile,
	signal: AbortSignal,
	onProgress: (sent: number) => void,
): Promise<void> {
	if ('uri' in file && globalThis.navigator?.product !== 'ReactNative') {
		return fetcher(file.uri, { signal }).then(
			async (res) => put(fetcher, to, await res.blob(), signal, onProgress),
			(cause: unknown) => {
				throw signal.aborted ? new FluxError('aborted', 'aborted') : new FluxError('invalid', 'the file cannot be read', { cause });
			},
		);
	}
	const { size } = file;
	// Its XMLHttpRequest reads the file by itself, and never has all of it in memory.
	const body = 'uri' in file ? ({ uri: file.uri } as unknown as Blob) : file;
	const failed = (status: number) =>
		status === 413
			? new FluxError('too_large', 'the file is too large for the server', { status })
			: new FluxError('unavailable', `the upload was answered with ${status}`, { status });
	const lost = () => new FluxError('network', 'the upload broke off');

	if (typeof XMLHttpRequest === 'undefined') {
		const abort = new AbortController();
		const stop = () => abort.abort();
		signal.addEventListener('abort', stop, { once: true });
		const timer = setTimeout(stop, to.expires_in * 1_000);
		return fetcher(to.url, { method: to.method, headers: to.headers, body, signal: abort.signal, credentials: 'omit' })
			.then(
				(res) => {
					void res.body?.cancel().catch(() => {});
					if (!res.ok) throw failed(res.status);
					onProgress(size);
				},
				() => {
					throw signal.aborted ? new FluxError('aborted', 'aborted') : lost();
				},
			)
			.finally(() => {
				clearTimeout(timer);
				signal.removeEventListener('abort', stop);
			});
	}
	// `fetch` does not tell how far an upload is.
	return new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		let timer: ReturnType<typeof setTimeout>;
		const alive = () => {
			clearTimeout(timer);
			timer = setTimeout(() => xhr.abort(), STALL_MS);
		};
		const stop = () => xhr.abort();
		const over = (error?: FluxError) => {
			clearTimeout(timer);
			signal.removeEventListener('abort', stop);
			if (error) reject(error);
			else resolve();
		};
		xhr.open(to.method, to.url);
		for (const [k, v] of Object.entries(to.headers)) xhr.setRequestHeader(k, v);
		xhr.upload.onprogress = (e) => {
			alive();
			onProgress(Math.min(e.loaded, size));
		};
		xhr.onload = () => over(xhr.status >= 200 && xhr.status < 300 ? undefined : failed(xhr.status));
		xhr.onerror = () => over(lost());
		xhr.onabort = () => over(signal.aborted ? new FluxError('aborted', 'aborted') : lost());
		signal.addEventListener('abort', stop, { once: true });
		alive();
		xhr.send(body);
	});
}

interface Shape {
	width: number;
	height: number;
}

/** How large a picture is, where there is something that can tell. */
function shapeOf(blob: Blob | LocalFile, url: string | null): Promise<Shape | null> {
	if ('uri' in blob) {
		const { width, height } = blob;
		return Promise.resolve(width && height ? { width: Math.round(width), height: Math.round(height) } : null);
	}
	if (!url || !blob.type.startsWith('image/') || typeof Image === 'undefined') return Promise.resolve(null);
	return new Promise((resolve) => {
		const img = new Image();
		const timer = setTimeout(() => resolve(null), SHAPE_MS);
		const over = () => {
			clearTimeout(timer);
			const { naturalWidth: width, naturalHeight: height } = img;
			resolve(width > 0 && height > 0 ? { width, height } : null);
		};
		img.onload = img.onerror = over;
		img.src = url;
	});
}

function previewOf(blob: Blob | LocalFile): string | null {
	if ('uri' in blob) return blob.uri;
	// jsdom has the one and not the other.
	if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
	return URL.createObjectURL(blob);
}

/** The media type alone. A browser says nothing of what it does not know. */
function typeOf(type: string): string {
	return type.split(';')[0]!.trim().toLowerCase() || 'application/octet-stream';
}

/** Names are 255 bytes at most, and the end says what it is. */
function shorten(name: string): string {
	const bytes = (s: string) => new TextEncoder().encode(s).length;
	if (bytes(name) <= MAX_NAME) return name;
	const dot = name.lastIndexOf('.');
	const end = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
	const start = [...name.slice(0, name.length - end.length)];
	while (bytes(start.join('')) + bytes(end) > MAX_NAME) start.pop();
	return start.join('') + end;
}

/** What an {@link UploadList} holds. */
export interface UploadListSnapshot {
	readonly uploads: readonly UploadSnapshot[];
	/** Whether any is under way. A message can be sent all the same. */
	readonly uploading: boolean;
	/** Whether any failed. */
	readonly failed: boolean;
	/** Why the last ones were not added: `too_large` with the reason `file_count`. */
	readonly error: FluxError | null;
}

/** The files next to a form: picked, uploading, and not sent yet. */
export class UploadList implements Store<UploadListSnapshot> {
	readonly #make: (file: Blob | LocalFile) => Upload;
	readonly #limits: () => FileLimits | null;
	readonly #uploads = new Map<string, { upload: Upload; stop: () => void }>();
	readonly #store = new Derived<UploadListSnapshot>(() => this.#compute());
	#error: FluxError | null = null;

	/** @internal */
	constructor(make: (file: Blob | LocalFile) => Upload, limits: () => FileLimits | null) {
		this.#make = make;
		this.#limits = limits;
	}

	readonly getSnapshot = (): UploadListSnapshot => this.#store.getSnapshot();
	readonly subscribe = (listener: () => void): (() => void) => this.#store.subscribe(listener);

	/** Starts to upload files. Those over what one message carries are left out, and `error` says so. */
	add(files: Iterable<Blob | LocalFile>): void {
		this.#error = null;
		for (const file of files) {
			const limits = this.#limits();
			this.#error = limits && checkCount(limits, this.#uploads.size + 1);
			if (this.#error) break;
			const upload = this.#make(file);
			const stop = upload.subscribe(() => this.#store.invalidate());
			this.#uploads.set(upload.getSnapshot().key, { upload, stop });
		}
		this.#store.invalidate();
	}

	/** Cancels one and takes it off the list. */
	remove(key: string): void {
		this.#uploads.get(key)?.upload.cancel();
		this.#drop(key);
	}

	/** Uploads one again that failed. */
	retry(key: string): void {
		this.#uploads.get(key)?.upload.retry();
	}

	/** Takes them all off the list, but those that failed, for `room.send({ files })`. */
	take(): Upload[] {
		const all = [...this.#uploads.values()].map((u) => u.upload).filter((u) => u.getSnapshot().status !== 'failed');
		for (const u of all) this.#drop(u.getSnapshot().key);
		return all;
	}

	/** Cancels all. */
	clear(): void {
		for (const key of [...this.#uploads.keys()]) this.remove(key);
	}

	#drop(key: string): void {
		this.#uploads.get(key)?.stop();
		this.#uploads.delete(key);
		this.#error = null;
		this.#store.invalidate();
	}

	#compute(): UploadListSnapshot {
		const uploads = [...this.#uploads.values()].map((u) => u.upload.getSnapshot());
		return {
			uploads,
			uploading: uploads.some((u) => u.status === 'uploading'),
			failed: uploads.some((u) => u.status === 'failed'),
			error: this.#error,
		};
	}
}
