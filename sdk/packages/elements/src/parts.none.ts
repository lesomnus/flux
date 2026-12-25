// In place of parts.ts where a server draws: static.ts says at once what there is, and
// nothing comes later.
import type { Parts } from './parts.ts';

export const files = {} as { [K in keyof Parts]: () => Promise<Parts[K]> };
export const worker: string | undefined = undefined;
