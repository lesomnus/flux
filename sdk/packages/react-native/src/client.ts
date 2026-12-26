import { createFlux, type Flux, FluxError, type FluxOptions, setRandomSource, type WebSocketConstructor } from '@lesomnus/flux';
import { AppState } from 'react-native';
import { appActivity, type AppStateLike, type NetInfoLike, setActivity } from './activity.ts';
import { type AsyncStorageLike, Identity, type SecureStoreLike, type StorageErrorListener } from './identity.ts';

/** What {@link createNativeFlux} takes: what `createFlux` does, and what only the app can give. */
export interface NativeFluxOptions extends Omit<FluxOptions, 'storage' | 'activity' | 'sessionKeeper' | 'proofWorker'> {
	/**
	 * Where the visitor is remembered, and messages are kept until they are sent (`outbox`): AsyncStorage.
	 * With null an anonymous visitor is somebody new each time the app starts, and such messages are lost.
	 */
	storage: AsyncStorageLike | SecureStoreLike | null;
	/** Where the seed goes instead, which is all it takes to be that visitor: `expo-secure-store`. */
	secureStorage?: AsyncStorageLike | SecureStoreLike;
	/**
	 * Keeps the session of an anonymous visitor in `storage` too, so that a start of the app
	 * within the hour opens none. On by default; there is none with a `seed` of your own.
	 */
	keepSession?: boolean;
	/** Hears when the storage failed. The visitor can write all the same, and may be somebody new the next time. */
	onStorageError?: StorageErrorListener;
	/**
	 * Fills an array with random bytes: `getRandomValues` of `expo-crypto`. Needed unless there is a
	 * global `crypto.getRandomValues`, which `react-native-get-random-values` makes.
	 */
	random?: (bytes: Uint8Array<ArrayBuffer>) => unknown;
	/** `NetInfo`. Without it the client finds out by itself, and tries again every 30 seconds at most while offline. */
	netInfo?: NetInfoLike;
	/** How long the app may be in the background before the socket is closed, in ms. 3000 by default. */
	backgroundGrace?: number;
	/**
	 * What the socket says it comes from, such as `https://example.com`, for a board that takes
	 * only some `origins`. Android says the address of the server otherwise. Requests say none.
	 */
	origin?: string;
	/** In place of React Native's `AppState`. */
	appState?: AppStateLike;
}

const identities = new WeakMap<Flux, Identity>();

/**
 * Makes a client of one board for an app. Make one outside of rendering and keep it
 * for as long as the app runs.
 *
 * ```ts
 * import AsyncStorage from '@react-native-async-storage/async-storage';
 * import { getRandomValues } from 'expo-crypto';
 *
 * const flux = createNativeFlux({ url: 'https://flux.example.com', board: 'chat', storage: AsyncStorage, random: getRandomValues });
 * ```
 */
export function createNativeFlux(options: NativeFluxOptions): Flux {
	const {
		storage,
		secureStorage,
		keepSession = true,
		onStorageError,
		random,
		netInfo,
		backgroundGrace = 3_000,
		origin,
		appState = AppState,
		...rest
	} = options;
	if (random) setRandomSource(random);
	else if (typeof globalThis.crypto?.getRandomValues !== 'function') {
		throw new FluxError(
			'invalid',
			'there is no crypto.getRandomValues here: pass `random`, such as getRandomValues of expo-crypto, or import react-native-get-random-values first',
		);
	}
	const identity = new Identity({
		storage,
		secureStorage,
		random: random ?? ((b) => crypto.getRandomValues(b)),
		onError: onStorageError,
		url: rest.url,
		board: rest.board,
		name: rest.name,
	});
	const own = rest.seed !== undefined;
	const activity = appActivity(appState, netInfo, backgroundGrace);
	const flux = createFlux({
		...rest,
		seed: own ? rest.seed : identity.seed,
		...(keepSession && !own ? { sessionKeeper: identity.keeper } : {}),
		...(origin === undefined ? {} : { WebSocket: from(origin, rest.WebSocket) }),
		activity,
		outbox: rest.outbox ?? identity.outbox,
	});
	setActivity(flux, activity);
	identities.set(flux, identity);
	return flux;
}

/**
 * Makes the anonymous visitor somebody new, for a "forget me" or a device that others
 * use. What they wrote stays, and nobody can change it any more but staff; what was not sent
 * yet is forgotten, of everybody on this board. It rejects
 * when the storage does.
 */
export async function forgetVisitor(flux: Flux): Promise<void> {
	await flux.outbox.clear();
	await identities.get(flux)?.forget();
	await flux.renew();
}

/** React Native's WebSocket takes headers, which a browser's does not. */
function from(origin: string, given: WebSocketConstructor | undefined): WebSocketConstructor {
	const Base = (given ?? globalThis.WebSocket) as unknown as new (url: string, protocols: undefined, o: object) => object;
	return function (url: string) {
		return new Base(url, undefined, { headers: { origin } });
	} as unknown as WebSocketConstructor;
}
