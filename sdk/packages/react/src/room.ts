import type { InitialRoom, Room, RoomSnapshot } from '@lesomnus/flux';
import { useCallback, useEffect, useMemo } from 'react';
import { useFlux } from './context.ts';
import { browser, useStore } from './use-store.ts';

export interface UseRoomOptions {
	/** Follow the room over the socket while the component is mounted. Off by default. */
	live?: boolean;
	/** What a server read already, `data` of `renderComments`. It is read again only when it is old, or for a visitor who was here before. */
	initial?: InitialRoom | undefined;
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
export function useRoom(name: string, { live = false, initial }: UseRoomOptions = {}): RoomState {
	const room = useFlux().room(name);
	const { done, rendered } = useMemo(() => {
		if (!initial || initial.room !== name) return { done: false };
		const state = room.preview(initial);
		return { done: browser && room.prime(initial), rendered: () => state };
	}, [room, name, initial?.at]);
	const state = useStore(room.state, rendered);
	const refresh = useCallback(
		() =>
			room.info().then(
				() => {},
				() => {},
			),
		[room],
	);
	useEffect(() => void (done || refresh()), [refresh, done]);
	useEffect(() => {
		if (!live) return;
		const s = room.subscribe();
		return () => s.close();
	}, [room, live]);
	return { ...state, room, refresh };
}
