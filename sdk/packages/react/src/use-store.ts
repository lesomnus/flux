import type { Store } from '@lesomnus/flux';
import { useSyncExternalStore } from 'react';

/** @internal With what a server rendered, when the store may know more by the time a browser takes it over. */
export function useStore<T>(store: Store<T>, rendered: () => T = store.getSnapshot): T {
	return useSyncExternalStore(store.subscribe, store.getSnapshot, rendered);
}

/** @internal A server has no page to keep anything for: what it wrote into a client would be there for the next visitor. */
export const browser = typeof window !== 'undefined';
