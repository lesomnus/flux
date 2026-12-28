import type { Participant, Present, Room, TimelineSnapshot } from '@lesomnus/flux';
import { useCallback, useEffect, useMemo } from 'react';
import { useFlux } from './context.ts';
import { useStore } from './use-store.ts';

function useLive(name: string): Room {
	const room = useFlux().room(name);
	useEffect(() => {
		const s = room.subscribe();
		return () => s.close();
	}, [room]);
	return room;
}

export interface UseTimelineOptions {
	/** Null for top-level messages only, a message's id for the replies to it. Without it, everything. */
	thread?: string | null;
}

export interface TimelineView extends TimelineSnapshot {
	room: Room;
	/** Reads older history in. */
	loadMore: () => Promise<void>;
}

/**
 * The chat path: follows the room live while mounted. Messages are oldest first,
 * the ones being sent last.
 */
export function useTimeline(name: string, { thread }: UseTimelineOptions = {}): TimelineView {
	const room = useLive(name);
	const snapshot = useStore(room.timeline);
	const messages = useMemo(
		() => (thread === undefined ? snapshot.messages : snapshot.messages.filter((m) => m.thread === thread)),
		[snapshot.messages, thread],
	);
	const loadMore = useCallback(() => room.timeline.loadMore(), [room]);
	return { ...snapshot, messages, room, loadMore };
}

export interface TypingState {
	/** Who else is typing. */
	typing: readonly Participant[];
	/** Call it with true on every keystroke; it says so no more often than needed. */
	setTyping: (on: boolean) => void;
}

/** Who is typing in the room. It keeps the room live while mounted. */
export function useTyping(name: string): TypingState {
	const room = useLive(name);
	const typing = useStore(room.typing);
	const setTyping = useCallback((on: boolean) => room.setTyping(on), [room]);
	return { typing, setTyping };
}

/** About how many are in the room; null while unknown. It keeps the room live while mounted. */
export function usePresence(name: string): number | null {
	return useStore(useLive(name).presence);
}

/**
 * Who is in the room, on boards whose `presence.list` is not `off`; null elsewhere and while unknown. It keeps the
 * room live while mounted. `useFlux().presence` has the switches of the visitor.
 */
export function usePresent(name: string): Present | null {
	return useStore(useLive(name).present);
}
