import type { SessionSnapshot } from '@lesomnus/flux';
import { useCallback, useEffect } from 'react';
import { useFlux } from './context.ts';
import { useStore } from './use-store.ts';

export interface SessionState extends SessionSnapshot {
	/** Opens a new session in place of this one; call it when the visitor signs in or out. Never rejects: see `error`. */
	renew: () => Promise<void>;
}

/**
 * Who the visitor is. It opens a session when there is none, unless `open` is
 * false: then it shows one that something else opens.
 */
export function useSession({ open = true }: { open?: boolean } = {}): SessionState {
	const flux = useFlux();
	const session = useStore(flux.session);
	useEffect(() => {
		// What goes wrong is in the snapshot.
		if (open) flux.open().catch(() => {});
	}, [flux, open]);
	const renew = useCallback(
		() =>
			flux.renew().then(
				() => {},
				() => {},
			),
		[flux],
	);
	return { ...session, renew };
}
