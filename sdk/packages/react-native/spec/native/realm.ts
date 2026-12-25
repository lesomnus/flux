import { randomUUID, webcrypto } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { Agent, type ClientRequest, request } from 'node:http';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import type * as Lib from '@lesomnus/flux-react-native';
import { WebSocket } from 'ws';

// The JavaScript side of React Native without a device: the bundle that Metro makes
// runs in a realm of its own that has the language and nothing of Node or a browser.
// `fetch`, `XMLHttpRequest`, `WebSocket`, `Blob`, `URL` and `AppState` are React
// Native's own there. Below them, where Kotlin and Swift would be, are the stand-ins
// of this file, which behave as the modules of Android do as far as they are used here.

/** What V8 has and Hermes, by what is known of it, has not. */
const notInHermes = ['WebAssembly', 'SharedArrayBuffer', 'Atomics', 'Iterator', 'FinalizationRegistry'];

export interface Sent {
	method: string;
	url: string;
	headers: Record<string, string>;
	/** What kind of body it was given: `uri` is a file that JavaScript never read. */
	body: string;
}

export class Realm {
	readonly lib: typeof Lib;
	/** The globals in it. */
	readonly global: typeof globalThis;
	readonly sent: Sent[] = [];
	/** The headers with which sockets were opened. */
	readonly sockets: Record<string, string>[] = [];
	readonly logs: string[] = [];
	/** Errors that nobody caught. */
	readonly crashes: string[] = [];
	/** Native modules that were asked for and are not here. */
	readonly missing = new Set<string>();
	/** How many bytes go up at a time. */
	chunk = 16_384;
	/** Cuts the next upload off after so many bytes. */
	breakAfter = Infinity;

	/** Its own, so that its connections go with it and do not keep Jest. */
	readonly #agent = new Agent({ keepAlive: true });
	readonly #requests = new Map<number, ClientRequest>();
	readonly #live = new Map<number, WebSocket>();
	readonly #blobs = new Map<string, Buffer>();
	readonly #timers = new Set<NodeJS.Timeout>();

	constructor(bundle: string) {
		const modules: Record<string, object> = {
			Networking: {
				sendRequest: (...args: Parameters<Realm['request']>) => this.request(...args),
				abortRequest: (id: number) => {
					this.#requests.get(id)?.destroy();
					this.#requests.delete(id);
				},
				clearCookies() {},
				addListener() {},
				removeListeners() {},
			},
			WebSocketModule: {
				connect: (url: string, _: unknown, o: { headers: Record<string, string> }, id: number) => this.connect(url, o.headers, id),
				send: (text: string, id: number) => this.#live.get(id)?.send(text),
				close: (code: number, reason: string, id: number) => this.#live.get(id)?.close(code, reason),
				addListener() {},
				removeListeners() {},
			},
			BlobModule: {
				getConstants: () => ({ BLOB_URI_SCHEME: 'content', BLOB_URI_HOST: 'com.example.blobs' }),
				addNetworkingHandler() {},
				addWebSocketHandler() {},
				removeWebSocketHandler() {},
				createFromParts: (parts: { type: string; data: string }[], id: string) =>
					void this.#blobs.set(id, Buffer.concat(parts.map((p) => Buffer.from(p.data)))),
				release: (id: string) => void this.#blobs.delete(id),
			},
			FileReaderModule: {
				readAsText: async (blob: { blobId: string; offset: number; size: number }) => this.bytes(blob).toString('utf8'),
				readAsDataURL: async (blob: { blobId: string; offset: number; size: number }) =>
					`data:application/octet-stream;base64,${this.bytes(blob).toString('base64')}`,
			},
			NativeReactNativeFeatureFlagsCxx: {
				enableIntersectionObserverByDefault: () => false,
				enableMutationObserverByDefault: () => false,
				enableResizeObserverByDefault: () => false,
			},
			AppState: {
				getConstants: () => ({ initialAppState: 'active' }),
				getCurrentAppState: (ok: (s: object) => void) => ok({ app_state: 'active' }),
				addListener() {},
				removeListeners() {},
			},
			PlatformConstants: {
				getConstants: () => ({
					isTesting: false,
					reactNativeVersion: { major: 0, minor: 88, patch: 2, prerelease: null },
					Version: 36,
					Release: '16',
					Serial: '',
					Fingerprint: '',
					Model: '',
					uiMode: 'normal',
					Brand: '',
					Manufacturer: '',
				}),
			},
			// Timing and tracing, of which nothing is used here.
			NativePerformanceCxx: { now: () => performance.now(), getSupportedPerformanceEntryTypes: () => [], getReactNativeStartupTiming: () => ({}) },
			// What an app would crash of.
			ExceptionsManager: {
				reportException: (e: { message: string }) => void this.crashes.push(e.message),
				dismissRedbox() {},
			},
			NativeMicrotasksCxx: { queueMicrotask: (fn: () => void) => queueMicrotask(fn) },
		};
		const timer =
			(make: (fn: () => void, ms?: number) => NodeJS.Timeout) =>
			(fn: () => void, ms?: number): unknown => {
				const t = make(fn, ms);
				this.#timers.add(t);
				return t;
			};
		const log = (text: string) => this.logs.push(text);
		const context = vm.createContext({
			// What the native side of React Native puts there before any JavaScript runs.
			RN$Bridgeless: true,
			__turboModuleProxy: (name: string) => modules[name] ?? (this.missing.add(name), null),
			nativeModuleProxy: {},
			nativePerformanceNow: () => performance.now(),
			nativeLoggingHook: log,
			setTimeout: timer(setTimeout),
			setInterval: timer(setInterval),
			clearTimeout,
			clearInterval,
			requestAnimationFrame: timer((fn) => setTimeout(fn, 16)),
			cancelAnimationFrame: clearTimeout,
			// Hermes has it built in.
			TextEncoder,
			RN$registerCallableModule() {},
		});
		for (const name of notInHermes) vm.runInContext(`delete globalThis.${name}`, context);
		vm.runInContext(readFileSync(bundle, 'utf8'), context, { filename: bundle });
		this.global = context as typeof globalThis;
		this.lib = (context as unknown as { lib: typeof Lib }).lib;
	}

	/** Of another realm than the arrays of Node, as those of Hermes are to a native module. */
	readonly random = (bytes: Uint8Array): unknown => {
		bytes.set(webcrypto.getRandomValues(new Uint8Array(bytes.length)));
		return bytes;
	};

	emit(event: string, payload: unknown): void {
		(this.global as unknown as { __rctDeviceEventEmitter: { emit(e: string, p: unknown): void } }).__rctDeviceEventEmitter.emit(
			event,
			// It crosses over as values.
			vm.runInContext(`(${JSON.stringify(payload)})`, this.global as unknown as vm.Context),
		);
	}

	bytes({ blobId, offset, size }: { blobId: string; offset: number; size: number }): Buffer {
		return this.#blobs.get(blobId)!.subarray(offset, offset + size);
	}

	/** The system moves the app. */
	appState(state: 'active' | 'background'): void {
		this.emit('appStateDidChange', { app_state: state });
	}

	close(): void {
		for (const t of this.#timers) clearTimeout(t);
		for (const s of this.#live.values()) s.terminate();
		for (const r of this.#requests.values()) r.destroy();
		this.#agent.destroy();
	}

	request(
		method: string,
		url: string,
		id: number,
		headers: [string, string][],
		data: { string?: string; uri?: string; base64?: string; blob?: { blobId: string; offset: number; size: number } },
		type: 'text' | 'blob' | 'base64',
		_incremental: boolean,
		_timeout: number,
	): void {
		const given = Object.fromEntries(headers.map(([k, v]) => [k.toLowerCase(), v]));
		const kind = (['string', 'uri', 'blob', 'base64'] as const).find((k) => data[k] !== undefined) ?? 'none';
		this.sent.push({ method, url, headers: given, body: kind });
		const fail = (message: string) => this.emit('didCompleteNetworkResponse', [id, message, false]);
		const over = (status: number, answered: Record<string, string>, bytes: Buffer) => {
			this.emit('didReceiveNetworkResponse', [id, status, answered, url]);
			let body: unknown = bytes.toString(type === 'base64' ? 'base64' : 'utf8');
			if (type === 'blob') {
				const blobId = randomUUID();
				this.#blobs.set(blobId, bytes);
				body = { blobId, offset: 0, size: bytes.length };
			}
			this.emit('didReceiveNetworkData', [id, body]);
			this.emit('didCompleteNetworkResponse', [id, null]);
		};

		setImmediate(() => {
			let body: Buffer | undefined;
			try {
				if (url.startsWith('file:')) return over(200, {}, readFileSync(fileURLToPath(url)));
				if (kind !== 'none' && !given['content-type']) return fail('Payload is set but no content-type header specified');
				if (kind === 'string') body = Buffer.from(data.string!);
				else if (kind === 'base64') body = Buffer.from(data.base64!, 'base64');
				else if (kind === 'blob') body = this.bytes(data.blob!);
				else if (kind === 'uri') {
					statSync(fileURLToPath(data.uri!));
					body = readFileSync(fileURLToPath(data.uri!));
				}
			} catch {
				return fail(`Could not retrieve file for uri ${data.uri ?? url}`);
			}
			const req = request(url, { agent: this.#agent, method, headers: { ...given, ...(body ? { 'content-length': body.length } : {}) } }, (res) => {
				const parts: Buffer[] = [];
				res.on('data', (p: Buffer) => parts.push(p));
				res.on('end', () => {
					if (!this.#requests.delete(id)) return; // aborted
					over(res.statusCode!, Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, String(v)])), Buffer.concat(parts));
				});
			});
			this.#requests.set(id, req);
			req.on('error', (e) => {
				if (this.#requests.delete(id)) fail(e.message);
			});
			const up = (from: number) => {
				if (!this.#requests.has(id)) return;
				if (!body || from >= body.length) return void req.end();
				if (kind === 'uri' && from >= this.breakAfter) {
					this.breakAfter = Infinity;
					return void req.destroy(new Error('the network is gone'));
				}
				const part = body.subarray(from, from + this.chunk);
				req.write(part, () => {
					this.emit('didSendNetworkData', [id, from + part.length, body!.length]);
					setImmediate(up, from + part.length);
				});
			};
			up(0);
		});
	}

	connect(url: string, headers: Record<string, string>, id: number): void {
		const given = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
		// So does WebSocketModule.kt.
		given['origin'] ??= new URL(url).origin.replace(/^ws/, 'http');
		this.sockets.push(given);
		const ws = new WebSocket(url, { headers: given });
		this.#live.set(id, ws);
		ws.on('open', () => this.emit('websocketOpen', { id, protocol: '' }));
		ws.on('message', (data) => this.emit('websocketMessage', { id, type: 'text', data: String(data) }));
		ws.on('close', (code, reason) => {
			if (this.#live.delete(id)) this.emit('websocketClosed', { id, code, reason: String(reason) });
		});
		ws.on('error', (e) => {
			if (this.#live.delete(id)) this.emit('websocketFailed', { id, message: e.message });
		});
	}
}
