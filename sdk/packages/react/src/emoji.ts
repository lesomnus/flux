import type { EmojiSnapshot } from '@lesomnus/flux';
import { useEffect } from 'react';
import { useFlux } from './context.ts';
import { useStore } from './use-store.ts';

export interface EmojiState extends EmojiSnapshot {
	/** The image of `:name:`, for a reaction or for `toHTML` of `@lesomnus/flux-content`; undefined when there is none. */
	url: (name: string) => string | undefined;
	/** Reads them again: nobody tells of a new one. Never rejects. */
	refresh: () => Promise<void>;
}

/** The board's own emoji, read once for all of the page. */
export function useEmoji(): EmojiState {
	const { emoji } = useFlux();
	const state = useStore(emoji);
	useEffect(() => void emoji.load(), [emoji]);
	return { ...state, url: emoji.url, refresh: () => emoji.refresh() };
}
