// @vitest-environment jsdom
// Coming back to what a component showed before: it is drawn with it at once.
import { createFlux, type Flux, type FluxOptions } from '@lesomnus/flux';
import { FluxProvider, useMessages, type UseMessagesOptions, useReactors } from '@lesomnus/flux-react';
import { FaultyNet, freshRoom, startTarget, type TestTarget, until } from '@lesomnus/flux-testing';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { WebSocket } from 'ws';

let target: TestTarget;
const open: Flux[] = [];
beforeAll(async () => {
	target = await startTarget();
});
afterEach(() => {
	cleanup();
	for (const f of open.splice(0)) f.close();
});
afterAll(() => target?.stop());

function client(o: Partial<FluxOptions> = {}) {
	const net = new FaultyNet();
	const flux = createFlux({ url: target.url, board: target.chat, seed: crypto.randomUUID(), fetch: net.fetch, WebSocket, retryDelay: 10, ...o });
	open.push(flux);
	return { flux, net, asked: () => net.requests.filter((r) => r.includes('/relations') || r.includes('view=messages')).length };
}

/** Draws `Child` with other props again and again, and says what each drawing had. */
function stage<P extends object, S extends { loading: boolean }>(flux: Flux, use: (p: P) => S) {
	let drawn: S[] = [];
	const Child = (p: P) => {
		drawn.push(use(p));
		return null;
	};
	const tree = (p: P | null) => (
		<StrictMode>
			<FluxProvider flux={flux}>{p && <Child {...p} />}</FluxProvider>
		</StrictMode>
	);
	const { rerender } = render(tree(null));
	return {
		now: () => drawn.at(-1)!,
		/** Gives all that was drawn from the change on until it is no longer loading. */
		async to(p: P | null): Promise<S[]> {
			drawn = [];
			rerender(tree(p));
			if (p) await waitFor(() => expect(drawn.at(-1)!.loading).toBe(false));
			// What is read quietly comes later.
			await act(() => new Promise((r) => setTimeout(r, 60)));
			return drawn;
		},
	};
}
const never = (drawn: { loading: boolean }[]) => expect(drawn.map((d) => d.loading)).not.toContain(true);

it.each([true, false])('useReactors: all, 👍, all, 👍 loads twice; live: %s', async (live) => {
	const name = freshRoom();
	const other = client().flux.room(name);
	const m = await other.send('hello');
	await other.react(m, '👍');
	await other.react(m, '🎉');
	const { flux, asked } = client();
	if (live) await flux.room(name).subscribe().ready;
	const s = stage(flux, ({ emoji }: { emoji?: string }) => useReactors(name, m, { key: emoji }));
	expect((await s.to({}))[0]!.loading).toBe(true);
	await s.to({ emoji: '👍' });
	expect(asked()).toBe(2);
	if (!live) await other.unreact(m, '👍');

	const third = await s.to({});
	never(third);
	expect(third[0]!.reactors).toHaveLength(2);
	const fourth = await s.to({ emoji: '👍' });
	never(fourth);
	expect(fourth[0]!.reactors).toHaveLength(1);
	expect(s.now().reactors).toHaveLength(live ? 1 : 0);
	expect(asked()).toBe(live ? 2 : 4);
});

it.each([true, false])('useMessages: new, old, new shows the first at once; live: %s', async (live) => {
	const name = freshRoom();
	const other = client().flux.room(name);
	await other.send('a');
	await other.send('b');
	const { flux, asked } = client();
	const s = stage(flux, (p: UseMessagesOptions) => useMessages(name, { live, ...p }));
	await s.to({ order: 'new' });
	if (live) await until(() => flux.room(name).timeline.getSnapshot().status === 'live');
	await s.to({ order: 'old' });
	expect(asked()).toBe(2);
	const back = await s.to({ order: 'new' });
	never(back);
	expect(back[0]!.messages.map((m) => m.body)).toEqual(['b', 'a']);
	expect(asked()).toBe(live ? 2 : 3);
});

it('useMessages: replies two pages deep are there when they are opened again', async () => {
	const name = freshRoom();
	const other = client().flux.room(name);
	const root = await other.send('root');
	for (let i = 0; i < 5; i++) await other.send({ body: `${i}`, thread: root.id });
	const { flux } = client();
	const s = stage(flux, () => useMessages(name, { order: 'old', thread: root.id, limit: 2 }));
	await s.to({});
	await act(() => s.now().loadMore());
	await s.to(null);
	const again = await s.to({});
	never(again);
	expect(again[0]).toMatchObject({ hasMore: true });
	expect(again[0]!.messages.map((m) => m.body)).toEqual(['0', '1', '2', '3']);
	await act(() => s.now().loadMore());
	expect(s.now().messages.map((m) => m.body)).toEqual(['0', '1', '2', '3', '4']);
	expect(s.now().hasMore).toBe(false);
});

it('remember: false loads again', async () => {
	const name = freshRoom();
	const { flux } = client();
	await flux.room(name).send('a');
	const s = stage(flux, () => useMessages(name, { remember: false }));
	await s.to({});
	await s.to(null);
	expect((await s.to({}))[0]!.loading).toBe(true);
});
