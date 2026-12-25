import type { Room, RoomSnapshot } from '@lesomnus/flux';
import { useCallback, useEffect } from 'react';
import { useFlux } from './context.ts';
import { useStore } from './use-store.ts';

export interface UseRoomOptions {
	/** Follow the room over the socket while the component is mounted. Off by default. */
	live?: boolean;
}

/** The snapshot of `room.state`: `info`, `closed`, `canWrite`, `canReact`, `canPin`, `pins`, `restriction` and `error`. */
export interface RoomState extends RoomSnapshot {
	room: Room;
	/** Reads `info` again. Never rejects: see `error`. */
	refresh: () => Promise<void>;
}

/**
 * A room and what this visitor may do in it, and with `live` a hold on its live
 * updates. While anything on the page holds the room live, what it says follows
 * what staff do to the room.
 */
export function useRoom(name: string, { live = false }: UseRoomOptions = {}): RoomState {
	const room = useFlux().room(name);
	const state = useStore(room.state);
	const refresh = useCallback(
		() =>
			room.info().then(
				() => {},
				() => {},
			),
		[room],
	);
	useEffect(() => void refresh(), [refresh]);
	useEffect(() => {
		if (!live) return;
		const s = room.subscribe();
		return () => s.close();
	}, [room, live]);
	return { ...state, room, refresh };
}
