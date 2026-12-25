import { useCallback, useEffect, useRef, useState } from 'react';
import { type Failure, failure } from './api/failure.ts';

export interface Loaded<T> {
	data?: T;
	error?: Failure;
	loading: boolean;
	reload(): void;
	/** Puts what a write answered in place of what was read. */
	set(v: T): void;
}

/**
 * Reads when `key` changes and when told to. What another key read is not shown
 * meanwhile; what this one read before is, until the new answer comes.
 */
export function useLoad<T>(key: string, read: () => Promise<T>): Loaded<T> {
	const [state, setState] = useState<{ key: string; data?: T; error?: Failure; loading: boolean }>({ key, loading: true });
	const [turn, setTurn] = useState(0);
	const latest = useRef(read);
	latest.current = read;

	useEffect(() => {
		let gone = false;
		setState((s) => (s.key === key ? { ...s, loading: true } : { key, loading: true }));
		latest.current().then(
			(data) => gone || setState({ key, data, loading: false }),
			(e) => gone || setState((s) => ({ key, data: s.data, error: failure(e), loading: false })),
		);
		return () => {
			gone = true;
		};
	}, [key, turn]);

	const reload = useCallback(() => setTurn((n) => n + 1), []);
	const set = useCallback((data: T) => setState({ key, data, loading: false }), [key]);
	const mine = state.key === key ? state : { loading: true };
	return { ...mine, reload, set };
}

/** What a list is read in: of the message server as `@lesomnus/flux-admin` has it, and of the control plane. */
export interface Page<T> {
	readonly items: readonly T[];
	readonly next?: string | null;
}

export interface Paged<T> {
	items?: T[];
	error?: Failure;
	loading: boolean;
	more: boolean;
	loadMore(): void;
	reload(): void;
	replace(match: (v: T) => boolean, by: T | undefined): void;
}

/** A list read a page at a time, each after the one before. */
export function usePages<T>(key: string, read: (cursor?: string) => Promise<Page<T>>): Paged<T> {
	const first = useLoad(key, () => read());
	const [after, setAfter] = useState<{ of?: Page<T>; items: readonly T[]; next?: string | null; read?: boolean; loading: boolean; error?: Failure }>({ items: [], loading: false });
	const { data } = first;

	// What was read after a first page that is not the one shown any more is void.
	const rest = after.of === data ? after : { items: [], next: undefined, read: false, loading: false, error: undefined };
	const next = rest.read ? rest.next : data?.next;

	return {
		items: data && [...data.items, ...rest.items],
		error: first.error ?? rest.error,
		loading: first.loading || rest.loading,
		more: !!next,
		loadMore() {
			if (!data || !next || rest.loading) return;
			setAfter({ ...rest, of: data, loading: true, error: undefined });
			read(next).then(
				(v) => setAfter((s) => (s.of === data ? { of: data, items: [...s.items, ...v.items], next: v.next, read: true, loading: false } : s)),
				(e) => setAfter((s) => (s.of === data ? { ...s, loading: false, error: failure(e) } : s)),
			);
		},
		reload: first.reload,
		replace(match, by) {
			if (!data) return;
			const swap = (vs: readonly T[]) => vs.flatMap((v) => (match(v) ? (by === undefined ? [] : [by]) : [v]));
			const page = { ...data, items: swap(data.items) };
			first.set(page);
			setAfter({ ...rest, of: page, items: swap(rest.items) });
		},
	};
}

/** Does something every so often, but not while nobody is looking at the page. */
export function useEvery(ms: number, act: () => void) {
	const latest = useRef(act);
	latest.current = act;
	useEffect(() => {
		const timer = setInterval(() => document.hidden || latest.current(), ms);
		return () => clearInterval(timer);
	}, [ms]);
}

/** Something that is done once when asked, with what came of it. */
export function useAction<A extends unknown[]>(act: (...args: A) => Promise<unknown>) {
	const [state, setState] = useState<{ busy: boolean; error?: Failure }>({ busy: false });
	const latest = useRef(act);
	latest.current = act;

	/** Answers whether it was done. */
	const run = useCallback(async (...args: A) => {
		setState({ busy: true });
		try {
			await latest.current(...args);
			setState({ busy: false });
			return true;
		} catch (e) {
			setState({ busy: false, error: failure(e) });
			return false;
		}
	}, []);
	const clear = useCallback(() => setState({ busy: false }), []);
	return { ...state, run, clear };
}
