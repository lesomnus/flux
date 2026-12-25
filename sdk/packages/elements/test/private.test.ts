// @vitest-environment jsdom
import { createFlux, type Flux, type PersonRef } from '@lesomnus/flux';
import { configure, type FluxChat, type FluxDirects, type FluxElement } from '@lesomnus/flux-elements';
import { FakeServer, freshRoom, signUserToken, until } from '@lesomnus/flux-testing';
import { configure as configureTests, fireEvent, within } from '@testing-library/dom';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

configureTests({ asyncUtilTimeout: 6_000 });
const secret = 'a secret for tests, 32 bytes long';
let server: FakeServer;
const open: Flux[] = [];
beforeAll(async () => {
	vi.stubGlobal('WebSocket', WebSocket);
	server = await new FakeServer({
		boards: [
			{ id: 'circle', preset: 'chat', publicRead: true, roomList: true, search: true, memberRooms: { create: 'anyone' }, direct: { from: 'users', maxPeople: 3 } },
			{ id: 'users', preset: 'chat', publicRead: true, anonymity: 'off', direct: { from: 'users' } },
			{ id: 'plain', preset: 'chat' },
		],
		keys: { test: secret },
	}).start();
	configure({ url: server.url });
});
afterEach(() => {
	document.body.replaceChildren();
	document.documentElement.lang = 'en';
	for (const f of open.splice(0)) f.close();
});
afterAll(() => server.stop());

const token = (sub: string, name: string) => signUserToken('test', secret, { sub, name, exp: Math.floor(Date.now() / 1000) + 600 });
/** Somebody new, whom the server knows. */
async function person(name: string, board = 'circle') {
	const sub = `${name}-${crypto.randomUUID()}`;
	const userToken = token(sub, name);
	const flux = createFlux({ url: server.url, board, userToken });
	open.push(flux);
	const { participant } = await flux.open();
	return { name, flux, userToken, id: participant!.id, ref: { user: sub } as PersonRef };
}
type Person = Awaited<ReturnType<typeof person>>;

function put<T extends FluxElement>(html: string): { el: T; ui: ReturnType<typeof within>; root: HTMLElement } {
	document.body.insertAdjacentHTML('beforeend', html);
	const el = document.body.lastElementChild as T;
	const root = el.shadowRoot!.lastElementChild as HTMLElement;
	return { el, ui: within(root), root };
}
const chat = (room: string, who?: Person, board = 'circle') =>
	put<FluxChat>(`<flux-chat board="${board}" room="${room}" ${who ? `user-token="${who.userToken}"` : ''}></flux-chat>`);
const directs = (who: Person, more = '') => put<FluxDirects>(`<flux-directs board="circle" user-token="${who.userToken}" ${more}></flux-directs>`);
const title = (root: HTMLElement) => root.querySelector('.head .grow')?.textContent;
async function menu(ui: ReturnType<typeof within>, text: string, action: string) {
	const row = (await ui.findByText(text)).closest('li')!;
	fireEvent.click(within(row).getByRole('button', { name: 'Actions' }));
	fireEvent.click(await within(row).findByRole('button', { name: action }));
}

it('shows a room for members: its title, who is in it, and lets an owner remove and anybody leave', async () => {
	const [ann, bob, cat] = [await person('Ann'), await person('Bob'), await person('Cat')];
	const room = await ann.flux.createRoom({ title: 'Plans', people: [bob.ref, cat.ref] });
	await bob.flux.room(room.name).send('hello');
	const { ui, root } = chat(room.name, ann);
	await ui.findByText('hello');
	expect(title(root)).toBe('Plans');

	fireEvent.click(ui.getByRole('button', { name: 'Members' }));
	const panel = within(await ui.findByRole('group', { name: 'Members' }));
	await panel.findByText('Bob');
	expect(panel.getByText('Ann').closest('li')!.textContent).toContain('Owner');
	fireEvent.click(panel.getByRole('button', { name: 'Remove: Bob' }));
	fireEvent.click(await panel.findByRole('button', { name: 'Cancel' }));
	await until(() => panel.queryByText('Remove from here?') === null);
	fireEvent.click(await panel.findByRole('button', { name: 'Remove: Bob' }));
	await panel.findByText('Remove from here?');
	fireEvent.click(panel.getByRole('button', { name: 'Remove: Bob' }));
	await until(() => panel.queryByText('Bob') === null);
	expect((await room.members()).members.map((m) => m.id).sort()).toEqual([ann.id, cat.id].sort());

	document.body.replaceChildren();
	const hers = chat(room.name, cat);
	fireEvent.click(await hers.ui.findByRole('button', { name: 'Members' }));
	await hers.ui.findByText('Cat');
	expect(hers.ui.queryByRole('button', { name: /^Remove/ })).toBeNull();
	fireEvent.click(hers.ui.getByRole('button', { name: 'Leave' }));
	await hers.ui.findByText('Leave this?');
	fireEvent.click(hers.ui.getByRole('button', { name: 'Leave' }));
	await hers.ui.findByText('This is only for its members.');
	expect(hers.ui.queryByText('hello')).toBeNull();
	expect(hers.ui.queryByRole('textbox')).toBeNull();
});

it('says so to whoever is not in it, and shows it once they are', async () => {
	const [ann, bob] = [await person('Ann'), await person('Bob')];
	const room = await ann.flux.createRoom({ title: 'Plans' });
	await room.send('secret');
	const comments = put(`<flux-comments board="circle" room="${room.name}" user-token="${bob.userToken}"></flux-comments>`);
	await comments.ui.findByText('This is only for its members.');
	expect(comments.ui.queryByText('This could not be loaded.')).toBeNull();
	const { ui, root } = chat(room.name, bob);
	await ui.findByText('This is only for its members.');
	expect(root.textContent).not.toContain('secret');
	await room.addMembers([bob.ref]);
	await ui.findByText('secret');
	expect(title(root)).toBe('Plans');
	// Whoever has not signed in may be shown how to.
	const stranger = chat(room.name);
	await stranger.ui.findByText('This is only for its members.');
	expect(stranger.root.querySelector('slot[name="sign-in"]')).not.toBeNull();
});

it('blocks somebody in a shared room, whose messages are a line then', async () => {
	const [ann, bob] = [await person('Ann'), await person('Bob')];
	const name = freshRoom();
	await bob.flux.room(name).send('rude words');
	await ann.flux.room(name).send('mine');
	const { ui, root } = chat(name, ann);
	await ui.findByText('rude words');
	const mine = ui.getByText('mine').closest('li')!;
	fireEvent.click(within(mine).getByRole('button', { name: 'Actions' }));
	await within(mine).findByRole('button', { name: 'Edit' });
	expect(within(mine).queryByRole('button', { name: 'Block' })).toBeNull();

	await menu(ui, 'rude words', 'Block');
	await ui.findByText('From somebody you blocked.');
	expect(root.querySelector('.log')!.textContent).not.toContain('rude words');
	await ui.findByText('You blocked Bob.');
	await bob.flux.room(name).send('more of it');
	await until(() => ui.queryAllByText('From somebody you blocked.').length === 2);
	expect(root.textContent).not.toContain('more of it');
	fireEvent.click(ui.getAllByRole('button', { name: 'Unblock' })[0]!);
	await ui.findByText('rude words');
	await ui.findByText('more of it');
});

it('has no block button where nobody makes rooms or conversations', async () => {
	const [ann, bob] = [await person('Ann', 'plain'), await person('Bob', 'plain')];
	const name = freshRoom();
	await bob.flux.room(name).send('hello');
	const { ui } = chat(name, ann, 'plain');
	fireEvent.click(await ui.findByRole('button', { name: 'Actions' }));
	await ui.findByRole('button', { name: 'Report' });
	expect(ui.queryByRole('button', { name: 'Block' })).toBeNull();
});

it('names a conversation after the other, and says why nothing can be written after a block', async () => {
	const [ann, bob] = [await person('Ann'), await person('Bob')];
	const { room } = await bob.flux.openDirect([ann.ref]);
	await room.send('psst');
	const { ui, root } = chat(room.name, ann);
	await ui.findByText('psst');
	expect(title(root)).toBe('Bob');
	expect(ui.queryByRole('button', { name: 'Members' })).toBeNull();
	await menu(ui, 'psst', 'Block');
	await ui.findByText('You cannot write to each other.');
	expect(ui.queryByRole('textbox')).toBeNull();
	fireEvent.click(await ui.findByRole('button', { name: 'Unblock' }));
	await ui.findByLabelText('Write a message');

	// The other one is not offered to undo it.
	await bob.flux.blocks.block(ann.id);
	await ui.findByText('You cannot write to each other.');
	expect(ui.queryByRole('button', { name: 'Unblock' })).toBeNull();
});

it('lists conversations with what is new, and shows one in place of the list', async () => {
	const [ann, bob, cat] = [await person('Ann'), await person('Bob'), await person('Cat')];
	const { el, ui, root } = directs(ann);
	await ui.findByText('No conversations yet.');
	const { room } = await bob.flux.openDirect([ann.ref]);
	await room.send('one');
	await ui.findByText('Bob', undefined, { timeout: 10_000 });
	await (await cat.flux.openDirect([ann.ref, bob.ref])).room.send('all');
	await ui.findByText(/Cat/, undefined, { timeout: 10_000 });
	const rows = () => [...root.querySelectorAll('.direct .name')].map((e) => e.textContent!.split(', ').sort().join(', '));
	await until(() => rows().join('|') === 'Bob, Cat|Bob');
	await until(() => root.querySelectorAll('.count').length === 2);

	fireEvent.click(ui.getByText('Bob'));
	const inner = await until(() => root.querySelector('flux-chat')?.shadowRoot?.lastElementChild as HTMLElement | undefined);
	await within(inner).findByText('one');
	expect(title(inner)).toBe('Bob');
	await until(() => el.shadowRoot!.activeElement?.id === 'back');
	fireEvent.click(ui.getByRole('button', { name: 'Back' }));
	await ui.findByText('Bob');
	expect(root.querySelector('flux-chat')).toBeNull();
	await until(() => root.querySelectorAll('.count').length === 1);

	const dan = await person('Dan');
	// The server names nobody who wrote nothing yet.
	await dan.flux.room(freshRoom()).send('here');
	await el.openWith(dan.ref);
	await until(() => title(root.querySelector('flux-chat')!.shadowRoot!.lastElementChild as HTMLElement) === 'Dan');
	el.close();
	await dan.flux.blocks.block(ann.id);
	await cat.flux.blocks.block(ann.id);
	await expect(el.openWith(cat.ref)).rejects.toMatchObject({ code: 'forbidden' });
	await ui.findByText('You cannot begin a conversation with them.');
}, 40_000);

it('shows a conversation in another element, or leaves it to the page', async () => {
	const [ann, bob] = [await person('Ann'), await person('Bob')];
	const { room } = await bob.flux.openDirect([ann.ref]);
	await room.send('hi');
	const warn = vi.spyOn(console, 'warn');
	const there = put<FluxChat>(`<flux-chat id="dm" room="" board="circle" user-token="${ann.userToken}"></flux-chat>`);
	const { ui, root, el } = directs(ann, 'for="dm" lang="ko"');
	await ui.findByText('대화');
	const heard: string[] = [];
	el.addEventListener('flux-open', (e) => heard.push(e.detail.room));
	el.addEventListener('flux-open', (e) => e.preventDefault(), { once: true });
	const row = await ui.findByRole('button', { name: /Bob/ });
	fireEvent.click(row);
	expect(there.el.getAttribute('room')).toBe('');
	fireEvent.click(row);
	expect(there.el.getAttribute('room')).toBe(room.name);
	expect(heard).toEqual([room.name, room.name]);
	await there.ui.findByText('hi');
	await until(() => root.querySelector('[aria-current="true"]'));
	expect(root.querySelector('flux-chat')).toBeNull();
	expect(warn).not.toHaveBeenCalled();
});

it('asks whoever is only a reader to sign in', async () => {
	const { ui } = put('<flux-directs board="users"></flux-directs>');
	await ui.findByText('Sign in to write here.');
});
