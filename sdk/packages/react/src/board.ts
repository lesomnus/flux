import type {
	BlocksSnapshot,
	CountListSnapshot,
	Flux,
	FluxError,
	InitialCounts,
	Mention,
	MentionListOptions,
	MentionListSnapshot,
	MemberListSnapshot,
	PagedOptions,
	PersonRef,
	Room,
	RoomCount,
	RoomListOptions,
	RoomListSnapshot,
} from '@lesomnus/flux';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useFlux } from './context.ts';
import { browser, useStore } from './use-store.ts';

/** What every list has beside its snapshot. */
export interface Pager {
	/** Whether the first page is being read. */
	loading: boolean;
	/** Reads the next page in. */
	loadMore: () => Promise<void>;
	/** Reads what is held again. */
	refresh: () => Promise<void>;
}

interface List<S> {
	getSnapshot: () => S;
	subscribe: (listener: () => void) => () => void;
	load(): Promise<void>;
	loadMore(): Promise<void>;
	refresh(): Promise<void>;
}

/** @internal With `enabled` false nothing is read yet. */
export function useList<S extends { status: string }>(list: List<S>, enabled = true): S & Pager {
	const snapshot = useStore(list);
	useEffect(() => void (enabled && list.load()), [list, enabled]);
	const pager = useMemo(() => ({ loadMore: () => list.loadMore(), refresh: () => list.refresh() }), [list]);
	return { ...snapshot, loading: (enabled && snapshot.status === 'idle') || snapshot.status === 'loading', ...pager };
}

function useSocket(live: boolean): void {
	const flux = useFlux();
	useEffect(() => (live ? flux.connect() : undefined), [flux, live]);
}

export interface UseCountsOptions {
	/** What a server counted already, `initial` of `renderCounts`. It is counted again only when it is old. */
	initial?: InitialCounts | undefined;
}

export interface CountsState extends CountListSnapshot {
	refresh: () => Promise<void>;
}

/**
 * How many messages each of the rooms has, in the order of the names. All that
 * mounts at once is counted with one request for up to 100 rooms, however many
 * components ask.
 */
export function useCounts(names: readonly string[], { initial }: UseCountsOptions = {}): CountsState {
	const flux = useFlux();
	const key = JSON.stringify(names);
	const { list, refresh, done, rendered } = useMemo(() => {
		const names = JSON.parse(key) as string[];
		const list = flux.countList(names);
		const made = { list, refresh: () => list.refresh(), done: false, rendered: undefined };
		if (!initial) return made;
		const counts = names.map((n) => initial.counts.find((c) => c.room === n) ?? null);
		const all = !counts.includes(null);
		const state: CountListSnapshot = { counts, status: all ? 'ready' : 'idle', error: null };
		return { ...made, done: browser && flux.primeCounts(initial) && all, rendered: () => state };
	}, [flux, key, initial?.at]);
	const snapshot = useStore(list, rendered);
	useEffect(() => void (done || refresh()), [refresh, done]);
	return { ...snapshot, refresh };
}

export interface CountState {
	/** Null until it is known. */
	count: RoomCount | null;
	error: FluxError | null;
	refresh: () => Promise<void>;
}

/** {@link useCounts} for one room, for the "12 comments" next to each of many posts. */
export function useCount(name: string, options?: UseCountsOptions): CountState {
	const { counts, error, refresh } = useCounts([name], options);
	return { count: counts[0] ?? null, error, refresh };
}

export type UseRoomsOptions = RoomListOptions;

export interface RoomsState extends RoomListSnapshot, Pager {}

/**
 * The board's rooms, or with `mine` those the visitor is in. All of them only where
 * the board has the feature `room_list`. It is read again only when `poll` says so.
 */
export function useRooms({ mine = false, order = 'recent', limit = 50, poll = 0, direct }: UseRoomsOptions = {}): RoomsState {
	const flux = useFlux();
	return useList(
		useMemo(
			() => flux.roomList({ mine, order, limit, poll, ...(direct === undefined ? {} : { direct }) }),
			[flux, mine, order, limit, poll, direct],
		),
	);
}

export interface UseDirectsOptions extends PagedOptions {
	/** Keep the socket open, so that a conversation somebody begins shows at once. On by default. */
	live?: boolean;
}

export interface DirectsState extends RoomsState {
	/** Finds the conversation with some people, or begins it. It rejects, as with `forbidden` when one blocks another. */
	open: Flux['openDirect'];
}

/**
 * The conversations of the visitor, the last active first; `direct.people` of each says with whom. What is
 * written in one that is not live shows with the next read: every 30 seconds, or as `poll` says.
 */
export function useDirects({ live = true, limit = 50, poll = 30_000 }: UseDirectsOptions = {}): DirectsState {
	const flux = useFlux();
	useSocket(live);
	const list = useList(useMemo(() => flux.roomList({ mine: true, direct: true, limit, poll }), [flux, limit, poll]));
	return { ...list, open: useCallback((people) => flux.openDirect(people), [flux]) };
}

export interface MembersState extends MemberListSnapshot, Pager {
	/** Adds people, or gives a role, which takes an owner. It rejects, as the next two do. */
	add: Room['addMembers'];
	remove: Room['removeMember'];
	/** Leaves the room; nothing of it is shown after. */
	leave: () => Promise<void>;
}

/** Who is in a room for members. It is read again after what this page changes; nobody tells of what others do. */
export function useMembers(name: string, { limit = 50, poll = 0 }: PagedOptions = {}): MembersState {
	const room = useFlux().room(name);
	const list = useList(useMemo(() => room.memberList({ limit, poll }), [room, limit, poll]));
	const calls = useMemo<Pick<MembersState, 'add' | 'remove' | 'leave'>>(
		() => ({ add: (people, role) => room.addMembers(people, role), remove: (who) => room.removeMember(who), leave: () => room.leave() }),
		[room],
	);
	return { ...list, ...calls };
}

export interface BlocksState extends BlocksSnapshot {
	isBlocked: (id: string | undefined) => boolean;
	/** It rejects, as does `unblock`. */
	block: (who: PersonRef) => Promise<void>;
	unblock: (who: PersonRef) => Promise<void>;
	refresh: () => Promise<void>;
}

/** Whom the visitor blocks. Their messages are `blocked` in rooms that others are in too. */
export function useBlocks(): BlocksState {
	const { blocks } = useFlux();
	const state = useStore(blocks);
	useEffect(() => void blocks.load(), [blocks]);
	const calls = useMemo(
		() => ({ block: (who: PersonRef) => blocks.block(who), unblock: (who: PersonRef) => blocks.unblock(who), refresh: () => blocks.refresh() }),
		[blocks],
	);
	return { ...state, isBlocked: blocks.has, ...calls };
}

export interface UseUnreadOptions extends PagedOptions {
	/** Keep the socket open for mentions and read positions though no room is live. Off by default. */
	live?: boolean;
	/** Only conversations, or with false only what is none. */
	direct?: boolean;
}

/**
 * The rooms the visitor is in that have something new. It is read again every 30
 * seconds, or as `poll` says, and when the visitor comes back to the page.
 */
export function useUnread({ live = false, limit = 50, poll = 30_000, direct }: UseUnreadOptions = {}): RoomsState {
	const flux = useFlux();
	useSocket(live);
	return useList(useMemo(() => flux.unreadList({ limit, poll, ...(direct === undefined ? {} : { direct }) }), [flux, limit, poll, direct]));
}

export interface UseMentionsOptions extends MentionListOptions {
	/** Keep the socket open so that new ones come in though no room is live. Off by default. */
	live?: boolean;
	/** Called for each new one, once. It keeps the socket open. */
	onMention?: (mention: Mention) => void;
}

export interface MentionsState extends MentionListSnapshot, Pager {}

/** The messages that mention the visitor, the newest first. */
export function useMentions({ live = false, limit = 50, poll = 0, onMention }: UseMentionsOptions = {}): MentionsState {
	const flux = useFlux();
	useSocket(live);
	const tell = useRef(onMention);
	useEffect(() => {
		tell.current = onMention;
	});
	const listens = onMention !== undefined;
	const hear = useCallback((m: Mention) => tell.current?.(m), []);
	useEffect(() => (listens ? flux.onMention(hear) : undefined), [flux, listens, hear]);
	return useList(useMemo(() => flux.mentionList({ limit, poll }), [flux, limit, poll]));
}
