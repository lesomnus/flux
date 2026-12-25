// In place of the core's pow.ts in the files that are served as they are.
import { FluxError } from '@lesomnus/flux';
import { next } from './next.ts';

type Solve = (puzzle: { puzzle: string; difficulty: number }, options: { signal: AbortSignal }) => Promise<string>;

export const solve: Solve = async (puzzle, options) => {
	try {
		const pow = (await import(/* @vite-ignore */ next('pow'))) as { solve: Solve };
		return await pow.solve(puzzle, options);
	} catch (error) {
		// Errors of that file are of a class of its own.
		throw options.signal.aborted ? new FluxError('aborted', 'aborted') : error;
	}
};
