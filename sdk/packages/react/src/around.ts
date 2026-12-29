import type { Room, WindowOptions, WindowSnapshot, WindowTarget } from '@lesomnus/flux';
import { useEffect, useMemo } from 'react';
import { useFlux } from './context.ts';
import { useStore } from './use-store.ts';

export type UseAroundOptions = WindowOptions;

export interface AroundState extends WindowSnapshot {
	room: Room;
	/** Whether the message is being looked for. */
	loading: boolean;
	/** Reads older messages in. */
	loadOlder: () => Promise<void>;
	/** Reads newer messages in. */
	loadNewer: () => Promise<void>;
	/** Begins again around the message. */
	refresh: () => Promise<void>;
}

/**
 * The messages around one of them, however far back it is: a `Message`, or the `event` of a search result. With null nothing
 * is read and `status` is `idle`. The timeline and the read position stay as they are.
 */
export function useAround(name: string, target: WindowTarget | null, { limit = 50 }: UseAroundOptions = {}): AroundState {
	const room = useFlux().room(name);
	const { id, seq } = target ?? { id: null, seq: null };
	const around = useMemo(() => {
		const window = room.around({ id: id ?? '', seq }, { limit });
		return { window, loadOlder: () => window.loadOlder(), loadNewer: () => window.loadNewer(), refresh: () => window.refresh() };
	}, [room, id, seq, limit]);
	const { window, ...calls } = around;
	const snapshot = useStore(window);
	useEffect(() => {
		if (id !== null) void window.load();
	}, [window, id]);
	const loading = id !== null && (snapshot.status === 'idle' || snapshot.status === 'loading');
	return { ...snapshot, ...calls, room, loading };
}
