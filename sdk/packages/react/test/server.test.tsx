// What a server that renders pages does, as Next.js: there is no window, and no effect runs.
import { createFlux } from '@lesomnus/flux';
import * as hooks from '@lesomnus/flux-react';
import { Writable } from 'node:stream';
import { StrictMode, Suspense } from 'react';
import { renderToPipeableStream, renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { Chat } from '../../../examples/chat/src/Chat.tsx';
import { Comments } from '../../../examples/comments/src/Comments.tsx';

const { FluxProvider } = hooks;
const asked = vi.fn(() => Promise.reject(new Error('a server that renders calls nobody')));
const flux = createFlux({ url: 'https://flux.example.com', board: 'blog', fetch: asked as unknown as typeof fetch });

it('imports every package without a window', async () => {
	expect(globalThis.window).toBeUndefined();
	expect(globalThis.document).toBeUndefined();
	for (const load of [
		() => import('@lesomnus/flux'),
		() => import('@lesomnus/flux-react'),
		() => import('@lesomnus/flux-elements'),
		() => import('@lesomnus/flux-admin'),
		() => import('@lesomnus/flux-server'),
	]) {
		expect(Object.keys(await load()).length).toBeGreaterThan(0);
	}
});

function Everything() {
	const list = hooks.useMessages('r', { live: true });
	const room = hooks.useRoom('r', { live: true });
	const all = {
		timeline: hooks.useTimeline('r').status,
		list: [list.loading, list.messages.length, list.waiting],
		room: [room.info, room.error, room.canWrite],
		typing: hooks.useTyping('r').typing.length,
		presence: hooks.usePresence('r'),
		present: hooks.usePresent('r'),
		count: hooks.useCount('r').count ?? null,
		rooms: hooks.useRooms().loading,
		unread: hooks.useUnread().loading,
		mentions: hooks.useMentions({ live: true }).loading,
		session: hooks.useSession().status,
		search: hooks.useSearch('').results.length,
		uploads: hooks.useUpload('r').uploads.length,
		sending: hooks.useSend('r').sending,
		reported: hooks.useReport('r').reported.size,
	};
	return <pre dangerouslySetInnerHTML={{ __html: JSON.stringify(all) }} />;
}

it('renders the empty state of every hook, and calls nobody', async () => {
	const html = renderToString(
		<FluxProvider flux={flux}>
			<Everything />
		</FluxProvider>,
	);
	expect(JSON.parse(html.slice('<pre>'.length, -'</pre>'.length))).toEqual({
		timeline: 'idle',
		list: [true, 0, 0],
		room: [null, null, false],
		typing: 0,
		presence: null,
		present: null,
		count: null,
		rooms: true,
		unread: true,
		mentions: true,
		session: 'idle',
		search: 0,
		uploads: 0,
		sending: false,
		reported: 0,
	});
	await new Promise((r) => setTimeout(r, 50));
	expect(asked).not.toHaveBeenCalled();
	expect(flux.connection.getSnapshot().status).toBe('idle');
});

it('streams the examples, as the app router does', async () => {
	let html = '';
	await new Promise<void>((resolve, reject) => {
		const { pipe } = renderToPipeableStream(
			<StrictMode>
				<Suspense fallback="waiting">
					<FluxProvider flux={flux}>
						<Comments room="r" />
						<Chat room="r" />
					</FluxProvider>
				</Suspense>
			</StrictMode>,
			{
				onError: reject,
				onAllReady: () => pipe(new Writable({ write: (chunk, _, done) => ((html += chunk), done()), final: (done) => (done(), resolve()) })),
			},
		);
	});
	expect(html).not.toContain('waiting');
	expect(html).toMatch(/<\w+/);
	expect(asked).not.toHaveBeenCalled();
});
