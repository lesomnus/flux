// @vitest-environment jsdom
import { createFlux, type Flux } from '@lesomnus/flux';
import { type Author, type AvatarFor, configure, type FluxChat, type FluxComments, type FluxDirects, type FluxElement } from '@lesomnus/flux-elements';
import { FakeServer, freshRoom, signUserToken, until } from '@lesomnus/flux-testing';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

const secret = 'a secret for tests, 32 bytes long';
let server: FakeServer;
const open: Flux[] = [];
beforeAll(async () => {
	vi.stubGlobal('WebSocket', WebSocket);
	server = await new FakeServer({
		boards: [
			{ id: 'known', publicRead: true, userIds: true },
			{ id: 'blog', publicRead: true },
			{ id: 'chat', preset: 'chat', userIds: true, direct: { from: 'users' } },
		],
		keys: { test: secret },
	}).start();
	configure({ url: server.url });
});
afterEach(() => {
	document.body.replaceChildren();
	configure({ avatarFor: undefined });
	for (const f of open.splice(0)) f.close();
	vi.restoreAllMocks();
});
afterAll(() => server.stop());

const token = (sub: string) => signUserToken('test', secret, { sub, name: sub, exp: Math.floor(Date.now() / 1000) + 600 });
function as(sub: string | null, board: string): Flux {
	const flux = createFlux({ url: server.url, board, ...(sub ? { userToken: token(sub) } : { seed: crypto.randomUUID(), name: 'nobody' }) });
	open.push(flux);
	return flux;
}
/** An element with its property set before it is in the page. */
function put<T extends FluxElement>(tag: string, attributes: Record<string, string>, avatarFor?: AvatarFor): T {
	const el = document.createElement(tag) as T;
	for (const [k, v] of Object.entries(attributes)) el.setAttribute(k, v);
	if (avatarFor) el.avatarFor = avatarFor;
	document.body.append(el);
	return el;
}
const avatars = (el: FluxElement) => [...el.shadowRoot!.querySelectorAll<HTMLElement>('[part=avatar]')];
/** What stands for each author: the letter, the address, or what the page gave. */
const shown = (el: FluxElement) => avatars(el).map((a) => (a instanceof HTMLImageElement ? a.src : (a.firstElementChild?.outerHTML ?? a.textContent)));
const becomes = (el: FluxElement, want: string[]) => vi.waitFor(() => expect(shown(el)).toEqual(want), 5_000);

/** Two messages of Ann's, one of Bob's and one of somebody whom the site does not know. */
async function talk(board = 'known') {
	const room = freshRoom();
	const ann = as('ann', board).room(room);
	await ann.send('one');
	await as('bob', board).room(room).send('two');
	await as(null, board).room(room).send('three');
	await ann.send('four');
	return { room, ann };
}

it('asks once for each author, by the site\'s own id, and shows what comes of it', async () => {
	const { room, ann } = await talk();
	const asked: Author[] = [];
	const el = put<FluxComments>('flux-comments', { board: 'known', room, sort: 'old', live: '' }, async (who) => {
		asked.push(who);
		return who.user && `/people/${who.user}.png`;
	});
	const [a, b] = ['ann', 'bob'].map((u) => new URL(`/people/${u}.png`, document.baseURI).href) as [string, string];
	await becomes(el, [a, b, 'N', a]);
	expect(asked).toHaveLength(3);
	expect(asked[0]).toEqual({ id: expect.stringMatching(/^p_/), kind: 'user', name: 'ann', user: 'ann' });
	expect(asked.find((x) => x.kind === 'anon')).not.toHaveProperty('user');
	const img = avatars(el)[0]!;
	expect([img.getAttribute('alt'), img.getAttribute('referrerpolicy'), img.getAttribute('loading')]).toEqual(['', 'no-referrer', 'lazy']);

	// Drawn again, and moved in the page: nobody is asked about anew.
	await el.flux!.room(room).react((await ann.messages()).messages[0]!, '👍');
	document.body.prepend(el);
	await becomes(el, [a, b, 'N', a]);
	expect(asked).toHaveLength(3);

	// One that does not load gives way to the letter, wherever it is.
	avatars(el)[3]!.dispatchEvent(new Event('error'));
	await becomes(el, ['A', b, 'N', 'A']);

	// Another function has the say from then on.
	el.avatarFor = () => 'https://example.com/a.png';
	await becomes(el, Array(4).fill('https://example.com/a.png'));
	el.avatarFor = undefined;
	await becomes(el, ['A', 'B', 'N', 'A']);
});

it('takes an element, a copy for each place, and stays with it', async () => {
	const { room } = await talk();
	const made = document.createElement('b');
	made.textContent = '★';
	const el = put<FluxComments>('flux-comments', { board: 'known', room, sort: 'old' }, ({ user }) => (user === 'ann' ? made : undefined));
	await becomes(el, ['<b>★</b>', 'B', 'N', '<b>★</b>']);
	expect(made.parentNode).toBeNull();
	const [first] = avatars(el);
	expect(first!.getAttribute('aria-hidden')).toBe('true');
	const { firstChild } = first!;
	el.strings = {}; // which draws it again
	await Promise.resolve();
	await Promise.resolve();
	expect(first!.firstChild).toBe(firstChild);
});

it('takes no address that is not of a picture', async () => {
	const { room } = await talk();
	const data = 'data:image/png;base64,AAAA';
	for (const [v, want] of [
		['javascript:alert(1)', 'A'],
		['data:text/html,x', 'A'],
		['blob:https://example.com/1', 'A'],
		['http://[', 'A'],
		['', 'A'],
		[7 as never, 'A'],
		[{} as never, 'A'],
		[data, data],
	] as const) {
		const el = put<FluxComments>('flux-comments', { board: 'known', room, sort: 'old' }, () => v);
		await vi.waitFor(() => expect(shown(el)).toHaveLength(4), 5_000);
		expect(shown(el)[0], String(v)).toBe(want);
		el.remove();
	}
});

it('falls back when it fails, and does not ask again', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	const { room } = await talk();
	let n = 0;
	const el = put<FluxComments>('flux-comments', { board: 'known', room, sort: 'old' }, ({ user }) => {
		n++;
		if (user === 'bob') throw new Error('sync');
		return Promise.reject(new Error('404'));
	});
	await becomes(el, ['A', 'B', 'N', 'A']);
	await until(() => warn.mock.calls.length === 3);
	el.strings = {}; // which draws it again
	await new Promise((r) => setTimeout(r, 20));
	expect([n, warn.mock.calls.length]).toEqual([3, 3]);
});

it('is for the whole page with configure(), and has no id of the site where the board does not say', async () => {
	const asked: Author[] = [];
	configure({
		avatarFor: (who) => {
			asked.push(who);
			return who.user && `https://example.com/${who.user}`;
		},
	});
	const { room } = await talk('blog');
	const el = put<FluxComments>('flux-comments', { board: 'blog', room, sort: 'old' });
	await becomes(el, ['A', 'B', 'N', 'A']);
	expect(asked).toHaveLength(3);
	expect(asked.some((x) => 'user' in x)).toBe(false);
	const other = put<FluxComments>('flux-comments', { board: 'known', room: (await talk()).room, sort: 'old' }, () => 'https://example.com/own');
	await becomes(other, Array(4).fill('https://example.com/own'));
});

it('does not ask about whom the site erased, and a bot keeps its own', async () => {
	const { room } = await talk();
	const ann = (await as('ann', 'known').open()).participant!.id;
	server.erase(ann);
	server.sayAs('known', room, { id: 'bot', name: 'Bot', avatar: 'https://example.com/bot.png' }, 'by a bot');
	const asked: Author[] = [];
	const el = put<FluxComments>('flux-comments', { board: 'known', room, sort: 'old' }, (who) => void asked.push(who));
	await becomes(el, ['–', 'B', 'N', '–', 'https://example.com/bot.png']);
	expect(asked.map((x) => x.kind).sort()).toEqual(['anon', 'system', 'user']);
	avatars(el)[4]!.dispatchEvent(new Event('error'));
	await becomes(el, ['–', 'B', 'N', '–', 'B']);
});

it('is in the chat, in the conversations and in the one that opens in them', async () => {
	const url = (u: string) => `https://example.com/${u}`;
	const by: AvatarFor = async ({ user }) => user && url(user);
	const [ann, bob] = [as('ann', 'chat'), as('bob', 'chat')];
	await bob.open();
	const { room } = await ann.openDirect([{ user: 'bob' }]);
	await bob.room(room.name).send('psst');
	const chat = put<FluxChat>('flux-chat', { board: 'chat', room: room.name, 'user-token': token('ann') }, by);
	await becomes(chat, [url('bob')]);
	// What one writes oneself has the picture from the start.
	await chat.flux!.room(room.name).send('hello');
	await becomes(chat, [url('bob'), url('ann')]);

	const directs = put<FluxDirects>('flux-directs', { board: 'chat', 'user-token': token('ann') }, by);
	await becomes(directs, [url('bob')]);
	directs.shadowRoot!.querySelector<HTMLElement>('.direct')!.click();
	const inner = await until(() => directs.shadowRoot!.querySelector<FluxChat>('flux-chat'));
	await becomes(inner, [url('bob'), url('ann')]);
});
