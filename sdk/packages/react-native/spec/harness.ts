import { createNativeFlux, type Flux, type NativeFluxOptions } from '@lesomnus/flux-react-native';
import { FaultyNet, startTarget, type TestTarget } from '@lesomnus/flux-testing';

/** `AppState` that the test moves. */
export class FakeAppState {
	currentState: string = 'active';
	readonly listeners = new Set<(state: string) => void>();
	addEventListener(_: 'change', listener: (state: string) => void) {
		this.listeners.add(listener);
		return { remove: () => void this.listeners.delete(listener) };
	}
	go(state: 'active' | 'inactive' | 'background') {
		this.currentState = state;
		for (const fn of [...this.listeners]) fn(state);
	}
}

/** `NetInfo` that the test moves. */
export class FakeNetInfo {
	state: { type: string; isConnected: boolean | null } = { type: 'wifi', isConnected: true };
	readonly listeners = new Set<(state: { type: string; isConnected: boolean | null }) => void>();
	addEventListener(listener: (state: { type: string; isConnected: boolean | null }) => void) {
		this.listeners.add(listener);
		listener(this.state);
		return () => void this.listeners.delete(listener);
	}
	go(type: string, isConnected: boolean | null = type !== 'none') {
		this.state = { type, isConnected };
		for (const fn of [...this.listeners]) fn(this.state);
	}
}

/** AsyncStorage in memory, which can fail. */
export class FakeStorage {
	readonly items = new Map<string, string>();
	failReads = 0;
	failWrites = 0;
	async getItem(key: string) {
		if (this.failReads > 0) {
			this.failReads--;
			throw new Error('the keychain is locked');
		}
		return this.items.get(key) ?? null;
	}
	async setItem(key: string, value: string) {
		if (this.failWrites > 0) {
			this.failWrites--;
			throw new Error('the disk is full');
		}
		this.items.set(key, value);
	}
	async removeItem(key: string) {
		this.items.delete(key);
	}
}

/** Starts the server of the SDK's suite for a file, and makes clients that are closed after each test. */
export function setup() {
	let target: TestTarget;
	const open: Flux[] = [];
	beforeAll(async () => {
		target = await startTarget();
	});
	afterEach(() => {
		for (const f of open.splice(0)) f.close();
	});
	afterAll(() => target?.stop());
	return {
		get target() {
			return target;
		},
		client(options: Partial<NativeFluxOptions> = {}) {
			const net = new FaultyNet();
			const app = new FakeAppState();
			const netInfo = new FakeNetInfo();
			const storage = new FakeStorage();
			const flux = createNativeFlux({
				url: target.url,
				board: target.chat,
				storage,
				appState: app,
				netInfo,
				backgroundGrace: 30,
				fetch: net.fetch,
				WebSocket: net.WebSocket,
				retryDelay: 20,
				...options,
				socket: { minDelay: 20, maxDelay: 200, ...options.socket },
			});
			open.push(flux);
			return { flux, net, app, netInfo, storage };
		},
	};
}

export const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
