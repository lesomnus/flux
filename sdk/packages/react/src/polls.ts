import type { FluxError, Message, MyVote, Poll, VotePage, VotesQuery } from '@lesomnus/flux';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFlux } from './context.ts';
import { useStore } from './use-store.ts';

export interface PollState {
	/** Null when the message has none. */
	poll: Poll | null;
	myVote: MyVote | null;
	/** Whether it is open and the visitor may vote. `useRoom`, or anything that reads the room, has to be there for it. */
	canVote: boolean;
	/** Whether something of what follows is under way. */
	voting: boolean;
	/** Why the last of it failed; null once one succeeded. */
	error: FluxError | null;
	/** Votes for an option, or for several where the poll is `multiple`, in place of the vote before. Never rejects. */
	vote: (options: number | readonly number[]) => Promise<void>;
	/** Takes the vote back. Never rejects. */
	unvote: () => Promise<void>;
	/** Closes one's own poll, or anybody's for a moderator. Never rejects. */
	close: () => Promise<void>;
	/** Reads who voted for what, for a poll that is `named`. It rejects. */
	votes: (query?: VotesQuery) => Promise<VotePage>;
}

/** The poll of a message of `useTimeline` or `useMessages`, which also count the votes. */
export function usePoll(name: string, message: Message): PollState {
	const room = useFlux().room(name);
	const { canVote } = useStore(room.state);
	const [{ busy, error }, setState] = useState<{ busy: number; error: FluxError | null }>({ busy: 0, error: null });
	const id = message.id;
	const there = useRef(true);
	useEffect(() => {
		there.current = true;
		return () => void (there.current = false);
	}, []);
	const run = useCallback(async (work: Promise<unknown>) => {
		const set = (by: number, error: FluxError | null) => there.current && setState((s) => ({ busy: s.busy + by, error }));
		setState((s) => ({ ...s, busy: s.busy + 1 }));
		await work.then(
			() => set(-1, null),
			(e: FluxError) => set(-1, e),
		);
	}, []);
	const calls = useMemo(
		() => ({
			vote: (options: number | readonly number[]) => run(room.vote(id, options)),
			unvote: () => run(room.unvote(id)),
			close: () => run(room.closePoll(id)),
			votes: (query?: VotesQuery) => room.votes(id, query),
		}),
		[room, id, run],
	);
	const { poll, myVote } = message;
	return { poll, myVote, canVote: canVote && poll !== null && !poll.closed && message.status === 'sent', voting: busy > 0, error, ...calls };
}
