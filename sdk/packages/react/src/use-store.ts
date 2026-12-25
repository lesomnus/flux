import type { Store } from '@lesomnus/flux';
import { useSyncExternalStore } from 'react';

/** @internal */
export function useStore<T>(store: Store<T>): T {
	return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
