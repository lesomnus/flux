import type { ReactorListOptions, ReactorListSnapshot, Target } from '@lesomnus/flux';
import { useMemo } from 'react';
import { type Pager, useList } from './board.ts';
import { useFlux } from './context.ts';
import { browser } from './use-store.ts';

export interface UseReactorsOptions extends ReactorListOptions {
	/** With false nothing is read until it is true, as when the names are looked at. On by default. */
	enabled?: boolean;
}

export interface ReactorsState extends ReactorListSnapshot, Pager {}

/**
 * Who reacted to a message, the newest first, with `key` only those with that reaction. Each message is a
 * request: use it where the names show, or say `enabled` when they do, not for every message of a list.
 */
export function useReactors(name: string, message: Target, { key, limit = 50, poll = 0, remember = true, enabled = true }: UseReactorsOptions = {}): ReactorsState {
	const room = useFlux().room(name);
	const id = typeof message === 'string' ? message : message.id;
	return useList(useMemo(() => room.reactorList(id, { key, limit, poll, remember: browser && remember }), [room, id, key, limit, poll, remember]), enabled);
}
