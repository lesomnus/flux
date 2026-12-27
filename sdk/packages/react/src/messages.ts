import type { ListOptions, ListSnapshot, Message, Room } from '@lesomnus/flux';
import { useEffect, useMemo } from 'react';
import { useFlux } from './context.ts';
import { browser, useStore } from './use-store.ts';

/** `order`, `thread`, `limit`, `hold`, `initial` and `remember`; see `ListOptions` of the core. */
export interface UseMessagesOptions extends ListOptions {
	/**
	 * Follow the room over the socket while mounted. What is shown changes in place, and
	 * new messages of others wait for `showNew()`, unless `hold` is false.
	 */
	live?: boolean;
}

export interface MessagesState extends ListSnapshot {
	room: Room;
	/** Whether the first page is being read. Not while one that is remembered is brought up to date. */
	loading: boolean;
	/** Reads the next page in. */
	loadMore: () => Promise<void>;
	/** Reads the first page again and forgets the others. */
	refresh: () => Promise<void>;
	/** Puts the new messages in that `waiting` counts, and gives them. */
	showNew: () => readonly Message[];
}

/**
 * The comments path: a list of messages read over HTTP, without a socket. What
 * this page writes shows up in it. With `live`, or while anything else on the page holds
 * the room live, what others write does too.
 */
export function useMessages(name: string, options: UseMessagesOptions = {}): MessagesState {
	const room = useFlux().room(name);
	const { order = 'new', thread = null, limit = 50, live = false, hold = live, initial, remember = true } = options;
	const { list, loadMore, refresh, showNew } = useMemo(() => {
		const list = room.list({ order, thread, limit, hold, initial, remember: browser && remember });
		return { list, loadMore: () => list.loadMore(), refresh: () => list.refresh(), showNew: () => list.showNew() };
		// Another object with the same in it, as a render makes, is no reason to begin anew.
	}, [room, order, thread, limit, hold, initial?.at, remember]);
	const snapshot = useStore(list);
	useEffect(() => void list.load(), [list]);
	useEffect(() => {
		if (!live) return;
		const s = room.subscribe();
		return () => s.close();
	}, [room, live]);
	return {
		...snapshot,
		room,
		loading: snapshot.status === 'idle' || snapshot.status === 'loading',
		loadMore,
		refresh,
		showNew,
	};
}
