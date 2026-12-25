// In place of parts.ts in the files that are served as they are: the others are next to this one.
import { here, next } from './next.ts';
import type { Part, Parts } from './parts.ts';

export const files = Object.fromEntries(
	(['rich', 'poll', 'files', 'bell', 'chat', 'panels', 'directs'] satisfies Part[]).map((name) => [name, async () => import(/* @vite-ignore */ next(name))]),
) as { [K in Part]: () => Promise<Parts[K]> };

/** A worker has to be of the page's own origin. */
export const worker: string | undefined = here && globalThis.location && new URL(here).origin === location.origin ? next('worker') : undefined;
