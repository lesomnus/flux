// What is loaded once something needs it. A bundler of a site makes files of these by itself;
// for the files that are served as they are, vite.config.ts puts parts.built.ts in place of this.
export const files = {
	/** Markup, links, emoji, and what is behind a link. */
	rich: () => import('./rich.ts'),
	poll: () => import('./poll.ts'),
	/** Attachments, of messages and of the form. */
	files: () => import('./files.ts'),
	bell: () => import('./bell.ts'),
	chat: () => import('./chat-view.ts'),
	/** The search and the members of a chat. */
	panels: () => import('./panels.ts'),
	directs: () => import('./directs-view.ts'),
};

export type Part = keyof typeof files;
export type Parts = { [K in Part]: Awaited<ReturnType<(typeof files)[K]>> };

/** Where the script for a worker is, that does proof of work. Without it one is made of a `blob:`. */
export const worker: string | undefined = undefined;
