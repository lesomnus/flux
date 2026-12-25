import type { FluxError, Target } from '@lesomnus/flux';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useFlux } from './context.ts';

export interface ReportState {
	/**
	 * Asks staff to look at a message. It never rejects: true when it was taken,
	 * false when this visitor had reported it before, undefined when it failed.
	 */
	report: (target: Target, reason?: string) => Promise<boolean | undefined>;
	/** The ids of what was reported here since the page loaded. */
	reported: ReadonlySet<string>;
	/** Whether a report is under way. */
	reporting: boolean;
	/** Why the last one failed; `forbidden` where the board does not take reports from this visitor. */
	error: FluxError | null;
}

const start = { busy: 0, error: null as FluxError | null, reported: new Set<string>() as ReadonlySet<string> };

/** Reporting messages of a room to the site's staff. */
export function useReport(name: string): ReportState {
	const room = useFlux().room(name);
	const [state, setState] = useState(start);
	const current = useRef(room);
	useEffect(() => {
		current.current = room;
		setState(start);
	}, [room]);
	const report = useCallback(
		async (target: Target, reason?: string) => {
			const done = (error: FluxError | null) => {
				if (current.current !== room) return;
				const id = typeof target === 'string' ? target : target.id;
				setState((s) => ({
					busy: Math.max(0, s.busy - 1),
					error,
					reported: error ? s.reported : new Set([...s.reported, id]),
				}));
			};
			setState((s) => ({ ...s, busy: s.busy + 1 }));
			try {
				const taken = await room.report(target, reason);
				done(null);
				return taken;
			} catch (e) {
				done(e as FluxError);
				return undefined;
			}
		},
		[room],
	);
	return { report, reported: state.reported, reporting: state.busy > 0, error: state.error };
}
