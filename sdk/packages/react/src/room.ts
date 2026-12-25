import { allows, type FluxError, type Policy, type Room, type RoomInfo } from '@lesomnus/flux';
import { useCallback, useEffect, useState } from 'react';
import { useFlux } from './context.ts';
import { useStore } from './use-store.ts';

export interface UseRoomOptions {
	/** Follow the room over the socket while the component is mounted. Off by default. */
	live?: boolean;
}

export interface RoomState {
	room: Room;
	/** Where the room is and who may write; null until read. */
	info: RoomInfo | null;
	error: FluxError | null;
	/**
	 * Whether to show a form. Until a session is open it is what an anonymous
	 * visitor may do; the server has the last word.
	 */
	canWrite: boolean;
	canReact: boolean;
	/** Reads `info` again. */
	refresh: () => Promise<void>;
}

/** A room, what its policy lets this visitor do, and with `live` a hold on its live updates. */
export function useRoom(name: string, { live = false }: UseRoomOptions = {}): RoomState {
	const room = useFlux().room(name);
	const session = useStore(useFlux().session);
	const [read, setRead] = useState<{ room: Room; info: RoomInfo | null; error: FluxError | null } | null>(null);

	const refresh = useCallback(
		() =>
			room.info().then(
				(info) => setRead({ room, info, error: null }),
				(error: FluxError) => setRead({ room, info: null, error }),
			),
		[room],
	);
	useEffect(() => void refresh(), [refresh]);
	useEffect(() => {
		if (!live) return;
		const s = room.subscribe();
		return () => s.close();
	}, [room, live]);

	// What was read of the room before this one does not count.
	const now = read?.room === room ? read : null;
	const may = (policy: Policy | undefined) => {
		if (!policy) return false;
		return session.status === 'open' ? allows(policy, session.participant) : policy === 'anyone';
	};
	return {
		room,
		info: now?.info ?? null,
		error: now?.error ?? null,
		canWrite: may(now?.info?.write),
		canReact: may(now?.info?.react),
		refresh,
	};
}
