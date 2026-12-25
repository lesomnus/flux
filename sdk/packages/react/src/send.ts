import {
	type FluxError,
	type FluxEvent,
	type Json,
	type Message,
	type MessageDraft,
	type Target,
} from '@lesomnus/flux';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useFlux } from './context.ts';

/**
 * What a room can be told. None of these reject, so they can be event handlers:
 * they resolve to undefined when the write failed, and `error` says why.
 */
export interface Writer {
	/** Sends a message. It shows as pending at once; a failed one stays, to `retry` or `discard`. */
	send: (message: MessageDraft | string) => Promise<FluxEvent | undefined>;
	retry: (id: string) => Promise<FluxEvent | undefined>;
	discard: (id: string) => void;
	/** Reacts, or takes the reaction back when `message.myReactions` has it. */
	toggleReaction: (message: Message, key: string) => Promise<FluxEvent | null | undefined>;
	edit: (target: Target, change: { body?: string; content?: Json }) => Promise<FluxEvent | undefined>;
	redact: (target: Target) => Promise<FluxEvent | undefined>;
	/** Pins a message, for writers and moderators; `useRoom` has the pins. Null when it was pinned already. */
	pin: (target: Target) => Promise<FluxEvent | null | undefined>;
	unpin: (target: Target) => Promise<FluxEvent | null | undefined>;
	/** Whether any of this hook's writes is under way. */
	sending: boolean;
	/**
	 * Why the last write failed; null once one succeeded. Its `reason` says that a
	 * message was refused for what it says: `blocked_word`, `too_many_links`, `repeated`.
	 */
	error: FluxError | null;
}

/** Writing to a room. The functions are the same ones on every render. */
export function useSend(name: string): Writer {
	const room = useFlux().room(name);
	const [state, setState] = useState<{ busy: number; error: FluxError | null }>({ busy: 0, error: null });
	const current = useRef(room);
	useEffect(() => {
		current.current = room;
		setState({ busy: 0, error: null });
	}, [room]);

	const actions = useMemo(() => {
		const run = async <T>(p: Promise<T>): Promise<T | undefined> => {
			const done = (error: FluxError | null) => {
				if (current.current === room) setState((s) => ({ busy: Math.max(0, s.busy - 1), error }));
			};
			setState((s) => ({ ...s, busy: s.busy + 1 }));
			try {
				const v = await p;
				done(null);
				return v;
			} catch (e) {
				done(e as FluxError);
				return undefined;
			}
		};
		return {
			send: (m: MessageDraft | string) => run(room.send(m)),
			retry: (id: string) => run(room.retry(id)),
			discard: (id: string) => room.discard(id),
			toggleReaction: (m: Message, key: string) => run(room.toggleReaction(m, key)),
			edit: (t: Target, change: { body?: string; content?: Json }) => run(room.edit(t, change)),
			redact: (t: Target) => run(room.redact(t)),
			pin: (t: Target) => run(room.pin(t)),
			unpin: (t: Target) => run(room.unpin(t)),
		};
	}, [room]);

	return { ...actions, sending: state.busy > 0, error: state.error };
}
