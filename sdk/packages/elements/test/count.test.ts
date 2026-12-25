// @vitest-environment jsdom
import { createFlux, type Flux } from '@lesomnus/flux';
import { configure, FluxCount } from '@lesomnus/flux-elements/count';
import { FakeServer, freshRoom, until } from '@lesomnus/flux-testing';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

let server: FakeServer;
let flux: Flux;
const sockets = vi.fn();
beforeAll(async () => {
	server = await new FakeServer({ boards: [{ id: 'blog', publicRead: true }, { id: 'closed' }] }).start();
	flux = createFlux({ url: server.url, board: 'blog', seed: crypto.randomUUID() });
	vi.stubGlobal('WebSocket', sockets);
	configure({ url: server.url, board: 'blog' });
});
beforeEach(() => {
	server.requests.length = 0;
});
afterEach(() => {
	document.body.replaceChildren();
	document.documentElement.lang = 'en';
});
afterAll(async () => {
	flux.close();
	await server.stop();
});

const tags = () => [...document.querySelectorAll<FluxCount>('flux-count')];
const shown = () => tags().map((c) => c.shadowRoot!.querySelector('[part=count]')?.textContent ?? null);
const hear = (type: string) => {
	const heard: any[] = [];
	document.body.addEventListener(type, (e) => heard.push((e as CustomEvent).detail));
	return heard;
};

it('counts all rooms of a page with one request, without a session or a socket', async () => {
	const rooms = Array.from({ length: 20 }, freshRoom);
	await flux.room(rooms[1]!).send('x');
	for (const body of ['x', 'y']) await flux.room(rooms[2]!).send(body);
	server.requests.length = 0;
	const counted = hear('flux-count');
	document.body.innerHTML = rooms.map((r) => `<flux-count room="${r}"></flux-count>`).join('');
	await until(() => shown().every((s) => s !== null));
	expect(shown().slice(0, 4)).toEqual(['0 comments', '1 comment', '2 comments', '0 comments']);
	expect(counted.map((d) => d.count).filter(Boolean).sort()).toEqual([1, 2]);
	expect(server.requests).toHaveLength(1);
	expect(server.requests[0]).toContain('/counts?');
	expect(sockets).not.toHaveBeenCalled();
	// Nothing is told to it; it looks when it is asked to.
	await flux.room(rooms[0]!).send('x');
	expect(shown()[0]).toBe('0 comments');
	await tags()[0]!.refresh();
	await until(() => shown()[0] === '1 comment');
});

it('says it in the language and the words of the page, or the number alone', async () => {
	const room = freshRoom();
	await flux.room(room).send('x');
	document.body.innerHTML = `<p lang="ko"><flux-count room="${room}"></flux-count></p><flux-count room="${room}" plain></flux-count>`;
	await until(() => shown().join() === '댓글 1개,1');
	tags()[1]!.plain = false;
	tags()[1]!.strings = { commentsOne: 'one answer' };
	expect(shown()[1]).toBe('one answer');
	tags()[1]!.setAttribute('room', freshRoom());
	await until(() => shown()[1] === '0 comments');
});

it('leaves what is inside the tag when it cannot count, and says why', async () => {
	const failed = hear('flux-error');
	document.body.innerHTML = `<flux-count board="closed" room="r">3 comments</flux-count>`;
	await until(() => failed.length === 1);
	expect(failed[0].error.code).toBe('unauthenticated');
	expect(tags()[0]!.shadowRoot!.querySelector('slot')).not.toBeNull();
	expect(server.requests).toHaveLength(1);
});

it('goes with the elements on one page, and the first has the tag', async () => {
	const elements = await import('@lesomnus/flux-elements');
	expect(customElements.get('flux-count')).toBe(FluxCount);
	expect(customElements.get('flux-comments')).toBe(elements.FluxComments);
	expect(elements.FluxCount).not.toBe(FluxCount);
	vi.resetModules();
	const again = await import('@lesomnus/flux-elements/count');
	expect(again.FluxCount).not.toBe(FluxCount);
	expect(customElements.get('flux-count')).toBe(FluxCount);
});
