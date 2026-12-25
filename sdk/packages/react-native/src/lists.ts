import type { Message } from '@lesomnus/flux';
import {
	type MessagesState,
	type TimelineView,
	useFlux,
	useMessages,
	type UseMessagesOptions,
	useTimeline,
	type UseTimelineOptions,
} from '@lesomnus/flux-react';
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { FlatList, NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import { activityOf } from './activity.ts';

/** How close to the newest message still counts as being there, in points. */
const NEAR = 48;

// A message keeps the id it was given here when it is sent, so its row is never made anew.
const keyExtractor = (m: Message): string => m.id;

/** For a `FlatList` as they are: `<FlatList {...listProps} renderItem={...} />`. */
export interface ChatListProps {
	ref: RefObject<FlatList<Message> | null>;
	/** The newest first, which an inverted list has at the bottom. */
	data: readonly Message[];
	inverted: true;
	keyExtractor: (m: Message) => string;
	onEndReached: () => void;
	onEndReachedThreshold: number;
	onScroll: (e: NativeSyntheticEvent<NativeScrollEvent>) => void;
	scrollEventThrottle: number;
	maintainVisibleContentPosition: { minIndexForVisible: number; autoscrollToTopThreshold: number };
}

export interface UseChatListOptions extends UseTimelineOptions {
	/** Moves the read position while the newest message is in view and the app in front. On by default. */
	markRead?: boolean;
}

export interface ChatListView extends TimelineView {
	listProps: ChatListProps;
	/** Whether the newest message is in view. */
	atNewest: boolean;
	/** How many messages of others came since it was not. */
	waiting: number;
	scrollToNewest: () => void;
}

/**
 * A room's chat for an inverted `FlatList`: {@link useTimeline}, which follows the room
 * while mounted, and the props of the list. Older pages go to the far end and move nothing;
 * a new message moves the list only for whoever is at the newest one.
 */
export function useChatList(name: string, { markRead = true, thread }: UseChatListOptions = {}): ChatListView {
	const flux = useFlux();
	const view = useTimeline(name, thread === undefined ? {} : { thread });
	const { messages, headSeq, status, loadMore, room } = view;
	const activity = activityOf(flux);
	const visible = useSyncExternalStore(activity.subscribe, () => activity.getSnapshot().visible);
	const ref = useRef<FlatList<Message>>(null);

	const [atNewest, setAtNewest] = useState(true);
	const [seen, setSeen] = useState(0);
	const looks = atNewest && visible;
	useEffect(() => {
		setAtNewest(true);
		setSeen(0);
	}, [room]);
	useEffect(() => {
		if (!looks || status !== 'live' || headSeq === 0) return;
		setSeen(headSeq);
		// A reader has no read position, and the next event tries again.
		if (markRead && flux.session.getSnapshot().participant) room.markRead(headSeq).catch(() => {});
	}, [flux, room, looks, status, headSeq, markRead]);

	const data = useMemo(() => [...messages].reverse(), [messages]);
	const waiting = useMemo(
		() => (looks || seen === 0 ? 0 : messages.filter((m) => !m.mine && !m.redacted && (m.seq ?? 0) > seen).length),
		[messages, looks, seen],
	);
	const onEndReached = useCallback(() => void loadMore(), [loadMore]);
	const onScroll = useCallback(
		(e: NativeSyntheticEvent<NativeScrollEvent>) => setAtNewest(e.nativeEvent.contentOffset.y <= NEAR),
		[],
	);
	const scrollToNewest = useCallback(() => ref.current?.scrollToOffset({ offset: 0, animated: true }), []);
	const listProps = useMemo<ChatListProps>(
		() => ({
			ref,
			data,
			inverted: true,
			keyExtractor,
			onEndReached,
			onEndReachedThreshold: 0.5,
			onScroll,
			scrollEventThrottle: 100,
			maintainVisibleContentPosition: { minIndexForVisible: 0, autoscrollToTopThreshold: NEAR },
		}),
		[data, onEndReached, onScroll],
	);
	return { ...view, listProps, atNewest, waiting, scrollToNewest };
}

/** For a `FlatList` as they are. */
export interface CommentListProps {
	data: readonly Message[];
	keyExtractor: (m: Message) => string;
	onEndReached: () => void;
	onEndReachedThreshold: number;
	refreshing: boolean;
	onRefresh: () => void;
}

export interface CommentListView extends MessagesState {
	listProps: CommentListProps;
}

/** Comments for a `FlatList`: {@link useMessages}, which needs no socket, with pages at its end and a pull to refresh. */
export function useCommentList(name: string, options: UseMessagesOptions = {}): CommentListView {
	const view = useMessages(name, options);
	const { messages, loadMore, refresh } = view;
	const [refreshing, setRefreshing] = useState(false);
	const onEndReached = useCallback(() => void loadMore(), [loadMore]);
	const onRefresh = useCallback(() => {
		setRefreshing(true);
		void refresh().finally(() => setRefreshing(false));
	}, [refresh]);
	const listProps = useMemo<CommentListProps>(
		() => ({ data: messages, keyExtractor, onEndReached, onEndReachedThreshold: 0.5, refreshing, onRefresh }),
		[messages, onEndReached, refreshing, onRefresh],
	);
	return { ...view, listProps };
}
