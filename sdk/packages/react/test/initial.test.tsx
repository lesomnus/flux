// What a server read is what its page shows, what the browser takes over, and not read again.
// @vitest-environment jsdom
import { createFlux, type Flux } from '@lesomnus/flux';
import { FluxProvider, useCounts, useMessages, useRoom } from '@lesomnus/flux-react';
import { renderComments, renderCounts } from '@lesomnus/flux-server';
import { FakeServer, until } from '@lesomnus/flux-testing';
import { act } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const server = new FakeServer({ boards: [{ id: 'blog', publicRead: true }] });
const clients: Flux[] = [];
const client = (publicRead = true) => {
	const flux = createFlux({ url: server.url, board: 'blog', publicRead, seed: 'reader' });
	clients.push(flux);
	return flux;
};
beforeAll(() => server.start());
afterAll(async () => {
	for (const c of clients) c.close();
	await server.stop();
});

type Initial = Pick<Awaited<ReturnType<typeof renderComments>>, 'data'> & { counts: Awaited<ReturnType<typeof renderCounts>>['initial'] };

function View({ data, counts }: Initial) {
	const { info, canWrite } = useRoom('r', { initial: data ?? undefined });
	const { messages } = useMessages('r', { initial: data ?? undefined });
	const n = useCounts(['r', 's'], { initial: counts ?? undefined }).counts.map((c) => c?.messages ?? '?');
	return <p>{JSON.stringify([info?.messages, canWrite, messages.map((m) => m.body), n])}</p>;
}
const app = (flux: Flux, initial: Initial) => (
	<FluxProvider flux={flux}>
		<View {...initial} />
	</FluxProvider>
);

it('hydrates what the server drew, and reads only what is old', async () => {
	await client(false).room('r').send('hello');
	const where = { url: server.url, board: 'blog' };
	const read = async (): Promise<Initial> => ({ data: (await renderComments({ ...where, room: 'r' })).data, counts: (await renderCounts({ ...where, rooms: ['r', 's'] })).initial });
	const initial = JSON.parse(JSON.stringify(await read())) as Initial;
	const want = '[1,true,["hello"],[1,0]]';

	const div = document.createElement('div');
	div.innerHTML = renderToString(app(client(), initial));
	expect(div.textContent).toBe(want);
	const wrong = vi.fn();
	const before = server.requests.length;
	const flux = client();
	// As they come out of a render that makes them anew.
	const root = await act(async () => hydrateRoot(div, app(flux, initial), { onRecoverableError: wrong }));
	await act(async () => root.render(app(flux, JSON.parse(JSON.stringify(initial)) as Initial)));
	expect(div.textContent).toBe(want);
	expect(wrong).not.toHaveBeenCalled();
	expect(server.requests.length).toBe(before);
	await act(async () => root.unmount());

	// Later the page is old: it shows, and is read.
	await client(false).room('r').send('news');
	const old: Initial = { data: { ...initial.data!, at: 0 }, counts: { ...initial.counts!, at: 0 } };
	div.innerHTML = renderToString(app(client(), old));
	const seen: (string | null)[] = [];
	const again = await act(async () => {
		const r = hydrateRoot(div, app(client(), old), { onRecoverableError: wrong });
		seen.push(div.textContent);
		return r;
	});
	await act(() => until(() => div.textContent === '[2,true,["news","hello"],[2,0]]'));
	expect(seen).toEqual([want]);
	expect(wrong).not.toHaveBeenCalled();
	await act(async () => again.unmount());
});
