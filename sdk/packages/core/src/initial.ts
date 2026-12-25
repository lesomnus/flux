import type { RoomCount } from './types.ts';

/**
 * What a server read of a room for the first paint of a page. `renderComments` of
 * `@lesomnus/flux-server` gives it as `data`, and it passes through JSON. It is what
 * everybody may read, and nothing of a visitor.
 */
export interface InitialRoom {
	readonly board: string;
	readonly room: string;
	readonly order: 'new' | 'old' | 'top';
	readonly limit: number;
	/** What the message server answered of the room, and as the first page. */
	readonly info: object;
	readonly page: object;
	/** The first page of replies, `old` ones first, by the id of the root. */
	readonly threads: Readonly<Record<string, object>>;
	/** When it was read, in ms since 1970, and for how many seconds nobody needs to read it again. */
	readonly at: number;
	readonly maxAge: number;
}

/** The same for the numbers of messages: `initial` of `renderCounts`. */
export interface InitialCounts {
	readonly counts: readonly RoomCount[];
	readonly at: number;
	readonly maxAge: number;
}

/**
 * Whether it was read lately. The clocks of the server and the visitor may differ: one
 * that is behind has it read once more.
 *
 * @internal
 */
export function isFresh({ at, maxAge }: { at: number; maxAge: number }): boolean {
	const age = Date.now() - at;
	return age >= 0 && age < maxAge * 1_000;
}
