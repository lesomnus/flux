import type { SearchOptions, SearchSnapshot } from '@lesomnus/flux';
import { useCallback, useEffect, useMemo } from 'react';
import { useFlux } from './context.ts';
import { useStore } from './use-store.ts';

export type UseSearchOptions = SearchOptions;

export interface SearchState extends SearchSnapshot {
	/** Looks further back. */
	loadMore: () => Promise<void>;
}

/**
 * The messages that have the words of `query`, in one room or all of the board. Pass
 * what is in the field as it is typed: it asks after a pause of `delay` ms, 300 by
 * default, and drops the answer to what was typed before.
 */
export function useSearch(query: string, { room, limit, delay }: UseSearchOptions = {}): SearchState {
	const flux = useFlux();
	const list = useMemo(() => flux.searchList({ room, limit, delay }), [flux, room, limit, delay]);
	useEffect(() => list.search(query), [list, query]);
	useEffect(() => () => list.clear(), [list]);
	const loadMore = useCallback(() => list.loadMore(), [list]);
	return { ...useStore(list), loadMore };
}
