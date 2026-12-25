import type { ListOptions, ListSnapshot, Room } from '@lesomnus/flux';
import { useEffect, useMemo } from 'react';
import { useFlux } from './context.ts';
import { useStore } from './use-store.ts';

/** `order`, `thread` and `limit`; see `ListOptions` of the core. */
export type UseMessagesOptions = ListOptions;

export interface MessagesState extends ListSnapshot {
	room: Room;
	/** Whether the first page is being read. */
	loading: boolean;
	/** Reads the next page in. */
	loadMore: () => Promise<void>;
	/** Reads the first page again and forgets the others. */
	refresh: () => Promise<void>;
}

/**
 * The comments path: a list of messages read over HTTP, without a socket. What
 * this page writes shows up in it, and with `useRoom(name, { live: true })`
 * anywhere on the page what others write does too.
 */
export function useMessages(name: string, options: UseMessagesOptions = {}): MessagesState {
	const room = useFlux().room(name);
	const { order = 'new', thread = null, limit = 50 } = options;
	const { list, loadMore, refresh } = useMemo(() => {
		const list = room.list({ order, thread, limit });
		return { list, loadMore: () => list.loadMore(), refresh: () => list.refresh() };
	}, [room, order, thread, limit]);
	const snapshot = useStore(list);
	useEffect(() => void list.load(), [list]);
	return {
		...snapshot,
		room,
		loading: snapshot.status === 'idle' || snapshot.status === 'loading',
		loadMore,
		refresh,
	};
}
