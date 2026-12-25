import type { FluxError, NotificationLevel, NotificationPrefs } from '@lesomnus/flux';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useFlux } from './context.ts';

interface Remote<T> {
	value: T | null;
	/** Null until it is known whether the board has notifications for this visitor. */
	available: boolean | null;
	loading: boolean;
	error: FluxError | null;
}

const start = { value: null, available: null, loading: true, error: null };

/** Something of the visitor's own at the server, read again when the visitor becomes somebody else. */
function useRemote<T>(read: () => Promise<T>) {
	const flux = useFlux();
	const [state, setState] = useState<Remote<T>>(start);
	/** Which call was the last: an answer to one before it is old. */
	const turn = useRef(0);
	/** What is shown, for a change that fails to go back to. */
	const shown = useRef<T | null>(null);
	/** Who it was read for: undefined while that is being found out. */
	const reader = useRef<string | null | undefined>(undefined);

	const call = useCallback(async (value: Partial<Remote<T>>, fn: () => Promise<T>): Promise<T | undefined> => {
		const mine = ++turn.current;
		const set = (change: Partial<Remote<T>>) => mine === turn.current && setState((s) => ({ ...s, ...change }));
		setState((s) => ({ ...s, ...value, error: null }));
		try {
			const answer = await fn();
			if (mine === turn.current) shown.current = answer;
			set({ value: answer, available: true, loading: false });
			return answer;
		} catch (e) {
			set({ value: shown.current, loading: false, error: e as FluxError });
			return undefined;
		}
	}, []);

	const refresh = useCallback(async () => {
		const mine = ++turn.current;
		reader.current = undefined;
		try {
			const { board, participant } = await flux.open();
			if (mine !== turn.current) return;
			reader.current = participant?.id ?? null;
			// Asking would only be refused.
			if (!board?.features.notifications || !participant) return setState({ ...start, available: false, loading: false });
		} catch (e) {
			if (mine === turn.current) {
				reader.current = null; // so that a session that opens later is noticed
				setState((s) => ({ ...s, loading: false, error: e as FluxError }));
			}
			return;
		}
		await call({ loading: true }, read);
	}, [flux, call, read]);

	useEffect(() => {
		const begin = () => {
			shown.current = null;
			setState(start);
			void refresh();
		};
		begin();
		const stop = flux.session.subscribe(() => {
			const { status, participant } = flux.session.getSnapshot();
			if (status === 'open' && reader.current !== undefined && reader.current !== (participant?.id ?? null)) begin();
		});
		return () => {
			stop();
			turn.current++;
		};
	}, [flux, refresh]);
	return { ...state, call, refresh };
}

export interface FollowState {
	/** Null until it is known. */
	following: boolean | null;
	/** Whether the board has notifications for this visitor; null until it is known. Hide the button when false. */
	available: boolean | null;
	loading: boolean;
	/** Why the last call failed. */
	error: FluxError | null;
	/** Never rejects; it shows at once, and goes back when it failed. */
	setFollowing: (following: boolean) => Promise<void>;
	/** Reads it again, as after a message on a board where writing follows. */
	refresh: () => Promise<void>;
}

/** Whether the visitor follows a room, and a way to change that. */
export function useFollow(name: string): FollowState {
	const room = useFlux().room(name);
	const { value, available, loading, error, call, refresh } = useRemote(useCallback(() => room.following(), [room]));
	const setFollowing = useCallback(
		async (following: boolean) => {
			await call({ value: following }, async () => {
				await (following ? room.follow() : room.unfollow());
				return following;
			});
		},
		[call, room],
	);
	return { following: value, available, loading, error, setFollowing, refresh };
}

export interface NotificationPrefsState {
	/** Null until they are known. */
	prefs: NotificationPrefs | null;
	/** Whether the board has notifications for this visitor; null until it is known. */
	available: boolean | null;
	loading: boolean;
	error: FluxError | null;
	/** Changes what the visitor is told of; null goes back to the board's default. Never rejects. */
	setLevel: (level: NotificationLevel | null) => Promise<void>;
	refresh: () => Promise<void>;
}

/** What the visitor is told of on this board while they are not looking, and a way to change that. */
export function useNotificationPrefs(): NotificationPrefsState {
	const flux = useFlux();
	const { value, available, loading, error, call, refresh } = useRemote(useCallback(() => flux.notificationPrefs(), [flux]));
	const setLevel = useCallback(
		async (level: NotificationLevel | null) => {
			await call({}, () => flux.setNotificationLevel(level));
		},
		[call, flux],
	);
	return { prefs: value, available, loading, error, setLevel, refresh };
}
