// @vitest-environment jsdom
import { createFlux, type Flux, type FluxOptions, type Room } from '@lesomnus/flux';
import { configure, type FluxChat, type FluxComments, type FluxElement } from '@lesomnus/flux-elements';
import { FakeServer, freshRoom, signUserToken, until } from '@lesomnus/flux-testing';
import { createPush } from '@lesomnus/flux-push';
import { configure as configureTests, fireEvent, within } from '@testing-library/dom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { WebSocket } from 'ws';

configureTests({ asyncUtilTimeout: 5_000 });
const secret = 'a secret for tests, 32 bytes long';
let server: FakeServer;
const open: Flux[] = [];
beforeAll(async () => {
	vi.stubGlobal('WebSocket', WebSocket);
	// Vitest's own cannot read what jsdom calls a Blob.
	URL.createObjectURL = () => 'blob:preview';
	URL.revokeObjectURL = () => {};
	server = await new FakeServer({
		boards: [
			{ id: 'blog', publicRead: true },
			{ id: 'held', publicRead: true, moderation: { mode: 'hold_all' }, filters: [{ pattern: 'darn', action: 'reject' }] },
			{ id: 'news', publicRead: true, write: 'writers' },
			{ id: 'members', publicRead: true, write: 'users' },
			{ id: 'chat', preset: 'chat', files: { upload: 'anyone' }, search: true },
			{ id: 'plain', preset: 'chat' },
			{ id: 'seen', preset: 'chat', userIds: true, presenceList: 'optional' },
			{ id: 'watched', publicRead: true, react: 'users' },
			{ id: 'pinned', preset: 'chat', pin: 'moderators' },
			{ id: 'told', publicRead: true, notifications: true },
			{ id: 'quiet', preset: 'chat', notifications: { level: 'mentions', autoFollow: true } },
			{ id: 'fleeting', preset: 'chat', anonymity: 'session', notifications: true },
		],
		keys: { test: secret },
	}).start();
	configure({ url: server.url });
});
beforeEach(() => {
	localStorage.clear();
	server.requests.length = 0;
});
afterEach(() => {
	document.body.replaceChildren();
	document.documentElement.lang = 'en';
	for (const f of open.splice(0)) f.close();
});
afterAll(() => server.stop());

const token = (sub: string, name = sub) =>
	signUserToken('test', secret, { sub, name, exp: Math.floor(Date.now() / 1000) + 600 });
function other(board: string, o: Partial<FluxOptions> = {}): Flux {
	const flux = createFlux({ url: server.url, board, seed: crypto.randomUUID(), ...o });
	open.push(flux);
	return flux;
}

function put<T extends FluxElement>(html: string): { el: T; ui: ReturnType<typeof within> } {
	document.body.insertAdjacentHTML('beforeend', html);
	const el = document.body.lastElementChild as T;
	return { el, ui: within(el.shadowRoot!.lastElementChild as HTMLElement) };
}
const comments = (board: string, room: string, more = '') =>
	put<FluxComments>(`<flux-comments board="${board}" room="${room}" ${more}></flux-comments>`);
const chat = (board: string, room: string, more = '') =>
	put<FluxChat>(`<flux-chat board="${board}" room="${room}" ${more}></flux-chat>`);
async function write(ui: ReturnType<typeof within>, label: string, text: string, key: object = { key: 'Enter', ctrlKey: true }) {
	const field = (await ui.findByLabelText(label)) as HTMLTextAreaElement;
	fireEvent.input(field, { target: { value: text } });
	fireEvent.keyDown(field, key);
}
const hear = (type: string) => {
	const heard: any[] = [];
	const on = (e: Event) => heard.push((e as CustomEvent).detail);
	document.body.addEventListener(type, on);
	return heard;
};
const me = (el: FluxElement) => until(() => el.flux?.session.getSnapshot().participant?.id);

describe('<flux-comments>', () => {
	it('names who reacted when a reaction is pointed at or has the focus, and not before', async () => {
		const name = freshRoom();
		const room = other('blog', { name: 'Ann' }).room(name);
		const m = await room.send('hello');
		await room.react(m, '👍');
		for (const who of ['Bob', 'Cat', ...Array.from({ length: 10 }, (_, i) => `p${i}`)]) await other('blog', { name: who }).room(name).react(m, '🎉');
		const { ui } = comments('blog', name);
		const chip = await ui.findByRole('button', { name: '👍, 1' });
		const asked = () => server.requests.filter((r) => r.includes('/relations')).length;
		expect(asked()).toBe(0);
		// Passing over it asks nothing.
		fireEvent.mouseEnter(chip);
		fireEvent.mouseLeave(chip);
		await new Promise((r) => setTimeout(r, 300));
		expect(asked()).toBe(0);

		fireEvent.mouseEnter(chip);
		const tip = await ui.findByRole('tooltip');
		expect(tip.textContent).toBe('👍 Ann');
		expect(chip.getAttribute('aria-describedby')).toBe(tip.id);
		expect(asked()).toBe(1);
		fireEvent.mouseLeave(chip);
		await until(() => !ui.queryByRole('tooltip'));

		ui.getByRole('button', { name: '🎉, 12' }).focus();
		expect((await ui.findByRole('tooltip')).textContent).toBe('🎉 p9, p8, p7, p6, p5, p4, p3, p2, p1, p0 and 2 more');
		fireEvent.keyDown(ui.getByRole('button', { name: '🎉, 12' }), { key: 'Escape' });
		await until(() => !ui.queryByRole('tooltip'));

		// Nothing keeps the browser from pressing it.
		expect(fireEvent.keyDown(chip, { key: 'Enter' })).toBe(true);
		// One's own shows at once, where one is looking.
		fireEvent.mouseEnter(chip);
		fireEvent.click(chip);
		await until(() => /^👍 .*, Ann$/.test(ui.queryByRole('tooltip')?.textContent ?? ''));
		expect(ui.getByRole('tooltip').textContent).toBe('👍 You, Ann');
	});

	it('names who reacted to who may not react', async () => {
		const name = freshRoom();
		const room = other('watched', { userToken: token('ann', 'Ann') }).room(name);
		const m = await room.send('hello');
		await room.react(m, '👍');
		const { ui } = comments('watched', name);
		const chip = await ui.findByRole('button', { name: '👍, 1' });
		expect(chip.getAttribute('aria-disabled')).toBe('true');
		chip.focus();
		expect(ui.getByRole('button', { name: '👍, 1' }).getRootNode()).toHaveProperty('activeElement', chip);
		expect((await ui.findByRole('tooltip')).textContent).toBe('👍 Ann');
		fireEvent.click(chip);
		await new Promise((r) => setTimeout(r, 100));
		expect(ui.getByRole('button', { name: '👍, 1' }).getAttribute('aria-pressed')).toBe('false');
	});

	it('writes, replies, reacts, edits and deletes, without a socket', async () => {
		const sent = hear('flux-message');
		const { el, ui } = comments('blog', freshRoom());
		await ui.findByText('No comments yet. Write the first one.');
		// Whoever was never here reads without a session.
		expect(server.requests.filter((r) => r.includes('/session'))).toEqual([]);
		await write(ui, 'Write a comment', 'first');
		await ui.findByText('first');
		await ui.findByText('1 comment');
		expect(sent).toMatchObject([{ mine: true, event: { body: 'first' } }]);
		await ui.findByText('Posted.');

		fireEvent.click(await ui.findByRole('button', { name: 'React' }));
		fireEvent.click(await ui.findByRole('button', { name: 'React with 🎉' }));
		expect((await ui.findByRole('button', { name: '🎉, 1' })).getAttribute('aria-pressed')).toBe('true');

		fireEvent.click(ui.getByRole('button', { name: 'Reply' }));
		await write(ui, 'Write a reply', 'second');
		await ui.findByText('second');
		await ui.findByText('2 comments');

		fireEvent.click(ui.getAllByRole('button', { name: 'Edit' })[1]!);
		await write(ui, 'Edit', 'second, better');
		await ui.findByText('second, better');
		await ui.findByText('(edited)');

		fireEvent.click(ui.getAllByRole('button', { name: 'Delete' })[1]!);
		await ui.findByText('Delete this?');
		fireEvent.click(ui.getAllByRole('button', { name: 'Delete' })[1]!);
		await ui.findByText('This was deleted.');
		await ui.findByText('1 comment');
		expect(el.flux!.connection.getSnapshot().status).toBe('idle');
	});

	it('with live says how many new ones there are, and changes the others in place', async () => {
		const room = freshRoom();
		const ann = other('blog', { userToken: token('ann', 'Ann') }).room(room);
		const heard = hear('flux-message');
		const { el, ui } = comments('blog', room, 'live');
		await until(() => el.flux?.room(room).timeline.getSnapshot().status === 'live');
		const root = await ann.send('first');
		await ui.findByText('first'); // nothing was there that could move
		const bodies = () => [...el.shadowRoot!.querySelectorAll('ol > li .body')].map((b) => b.textContent);
		await ann.send('second');
		await ann.react(root, '👍');
		await ann.edit(root, { body: 'first, better' });
		await ui.findByText('1 new comment');
		await ui.findByText('first, better');
		await ui.findByRole('button', { name: '👍, 1' });
		await ui.findByText('2 comments');
		expect(bodies()).toEqual(['first, better']);
		await write(ui, 'Write a comment', 'mine');
		await until(() => bodies().join() === 'mine,first, better');
		const third = await ann.send('third');
		fireEvent.click(await ui.findByText('2 new comments'));
		await until(() => bodies().join() === 'third,mine,second,first, better');
		await until(() => ui.queryByText(/new comment/) === null);
		expect(heard.filter((d) => !d.mine).map((d) => d.event.body)).toEqual(['first', 'second', 'third']);

		await ann.send({ body: 'a reply', thread: root.id });
		fireEvent.click(await ui.findByRole('button', { name: '1 reply' }));
		await ui.findByText('a reply');
		await ann.send({ body: 'another', thread: root.id });
		fireEvent.click(await ui.findByRole('button', { name: '1 new reply' }));
		await ui.findByText('another');
		await ann.redact(third);
		await ui.findByText('This was deleted.');

		el.live = false;
		expect(el.hasAttribute('live')).toBe(false);
		await until(() => el.flux?.connection.getSnapshot().status === 'idle', 'the socket to close', 15_000);
	});

	it('shows markup as the text that it is, and links as links', async () => {
		const room = freshRoom();
		const text = '<img src=x onerror=alert(1)> see https://example.com/a?b=1. or javascript:alert(1)';
		await other('blog').room(room).send(text);
		const { el, ui } = comments('blog', room);
		const link = await ui.findByRole('link');
		expect(link.getAttribute('href')).toBe('https://example.com/a?b=1');
		expect(link.getAttribute('rel')).toContain('nofollow');
		expect(el.shadowRoot!.querySelector('.body')!.textContent).toBe(text);
		expect(el.shadowRoot!.querySelector('img')).toBeNull();
	});

	it('sorts, and reads page by page', async () => {
		const room = freshRoom();
		const flux = other('blog');
		for (let i = 0; i < 25; i++) await flux.room(room).send(`c${i}`);
		const { el, ui } = comments('blog', room, 'sort="old"');
		await ui.findByText('c19');
		const bodies = () => [...el.shadowRoot!.querySelectorAll('.body')].map((b) => b.textContent);
		expect(bodies()).toHaveLength(20);
		fireEvent.click(ui.getByRole('button', { name: 'Show more' }));
		await ui.findByText('c24');
		fireEvent.change(ui.getByLabelText('Sort by'), { target: { value: 'new' } });
		await until(() => bodies()[0] === 'c24' && bodies().length === 20);
	});

	it('shows an order, replies and who reacted at once when one comes back to them', async () => {
		const name = freshRoom();
		const room = other('blog', { name: 'Ann' }).room(name);
		const root = await room.send('c0');
		await room.react(root, '👍');
		for (let i = 1; i < 25; i++) await room.send(`c${i}`);
		for (let i = 0; i < 25; i++) await room.send({ body: `r${i}`, thread: root.id });
		const { el, ui } = comments('blog', name, 'sort="old" live');
		await until(() => el.flux?.room(name).timeline.getSnapshot().status === 'live');
		await ui.findByText('c0');
		const asked = () => server.requests.filter((r) => r.includes('view=messages') || r.includes('/relations')).length;
		const texts = (what: string) => [...el.shadowRoot!.querySelectorAll(what)].map((b) => b.textContent);
		/** What is there as soon as it is drawn again. */
		const drawn = () => new Promise((r) => setTimeout(r));
		const sort = (value: string) => fireEvent.change(ui.getByLabelText('Sort by'), { target: { value } });

		fireEvent.click(ui.getByRole('button', { name: '25 replies' }));
		await ui.findByText('r19');
		fireEvent.click(ui.getAllByRole('button', { name: 'Show more' })[0]!);
		await ui.findByText('r24');
		const n = asked();
		fireEvent.click(ui.getByRole('button', { name: 'Hide replies' }));
		await until(() => !ui.queryByText('r0'));
		fireEvent.click(ui.getByRole('button', { name: '25 replies' }));
		await drawn();
		expect(texts('.replies .body')).toHaveLength(25);
		fireEvent.click(ui.getByRole('button', { name: 'Hide replies' }));

		sort('new');
		await ui.findByText('c24');
		expect(asked()).toBe(n + 1);
		sort('old');
		await drawn();
		expect(texts('.body')[0]).toBe('c0');
		expect(ui.queryByText('Loading…')).toBeNull();

		const chip = () => ui.getByRole('button', { name: '👍, 1' });
		for (let i = 0; i < 2; i++) {
			fireEvent.mouseEnter(chip());
			expect((await ui.findByRole('tooltip')).textContent).toBe('👍 Ann');
			fireEvent.mouseLeave(chip());
			await until(() => !ui.queryByRole('tooltip'));
		}
		expect(asked()).toBe(n + 2);
	});

	it('says what waits for staff, and what they did not let through', async () => {
		const room = freshRoom();
		const { el, ui } = comments('held', room);
		await write(ui, 'Write a comment', 'may I?');
		await ui.findByText('Waiting for review. Only you can see it.');
		await ui.findByText('Sent, and waiting for review.');
		server.reject('held', room, server.waiting('held', room)[0]!);
		el.setAttribute('name', 'again'); // which makes another client
		await ui.findByText('This was not approved.');
		fireEvent.click(ui.getByRole('button', { name: 'Dismiss' }));
		await until(() => !ui.queryByText('This was not approved.'));
	});

	it('gives a refused text back, with the reason', async () => {
		const errors = hear('flux-error');
		const { el, ui } = comments('held', freshRoom());
		await write(ui, 'Write a comment', 'oh darn');
		await ui.findByText('This has a word that is not allowed here.');
		expect((ui.getByLabelText('Write a comment') as HTMLTextAreaElement).value).toBe('oh darn');
		expect(el.shadowRoot!.querySelector('.message')).toBeNull();
		expect(errors).toMatchObject([{ error: { reason: 'blocked_word' } }]);
	});

	it('says why one cannot write', async () => {
		await comments('news', freshRoom()).ui.findByText('You can read here, but not write.');
		const { el, ui } = comments('members', freshRoom());
		await ui.findByText('Sign in to write here.');
		el.userToken = async () => token('ann', 'Ann');
		await write(ui, 'Write a comment', 'signed in');
		await ui.findByText('Ann');

		const room = freshRoom();
		server.setRoom('blog', room, { closed: true });
		await comments('blog', room).ui.findByText('This is closed. You can read, but not write.');
	});

	it('says that nobody can write for now, to whoever comes and whoever tries', async () => {
		const [name, later] = [freshRoom(), freshRoom()];
		const { el, ui } = comments('blog', name);
		await ui.findByLabelText('Write a comment');
		server.restrictBoard('blog');
		try {
			await write(ui, 'Write a comment', 'too late');
			await ui.findByText('Writing is paused on this site for now. You can go on reading.');
			expect(ui.queryByLabelText('Write a comment')).toBeNull();
			// What was written is given back, for when it goes on.
			await until(() => el.shadowRoot!.querySelector('.message') === null);
			expect(el.shadowRoot!.textContent).not.toMatch(/billing/i);

			document.documentElement.lang = 'ko';
			// Whoever was here before is known, so it is said before they try.
			await comments('blog', later).ui.findByText(/지금은 이 사이트에 글을 쓸 수 없어요/);
		} finally {
			document.documentElement.lang = 'en';
			server.restrictBoard('blog', null);
		}
	});

	it('speaks the language of the page, or of the site', async () => {
		document.documentElement.lang = 'ko-KR';
		const { el, ui } = comments('blog', freshRoom());
		await ui.findByText('아직 댓글이 없어요. 첫 댓글을 남겨 보세요.');
		el.strings = { noComments: '조용하네요' };
		await ui.findByText('조용하네요');
		el.setAttribute('lang', 'en');
		el.strings = {};
		await ui.findByText('No comments yet. Write the first one.');
	});

	it('does not name whose data was erased', async () => {
		const room = freshRoom();
		const flux = other('blog', { userToken: token('gone', 'Gone') });
		await flux.room(room).send('was here');
		server.erase((await flux.open()).participant!.id);
		const { ui } = comments('blog', room);
		await ui.findByText('Somebody who left');
		await ui.findByText('This was deleted.');
	});

	it('can be tried again when it does not load', async () => {
		server.failRequests(9, 403, 'forbidden');
		const { ui } = comments('blog', freshRoom());
		await ui.findByText(/This could not be loaded/);
		server.failRequests(0);
		fireEvent.click(ui.getByRole('button', { name: 'Try again' }));
		await ui.findByText('No comments yet. Write the first one.');
	});
});

describe('<flux-chat>', () => {
	it('is live: messages, typing, mentions, pins', async () => {
		const room = freshRoom();
		const { el, ui } = chat('chat', room, `user-token="${token('ann', 'Ann')}"`);
		await ui.findByText('No messages yet.');
		const heard = hear('flux-message');
		const bob = other('chat', { userToken: token('bob', 'Bob') });
		await bob.room(room).subscribe().ready;
		bob.room(room).setTyping(true);
		await ui.findByText('Bob is typing…');
		const hello = await bob.room(room).send({ body: 'hello Ann', mentions: [await me(el)] });
		await ui.findByText('hello Ann');
		await ui.findByText('Bob: hello Ann'); // for a screen reader
		expect(el.shadowRoot!.querySelector('.message.named')).not.toBeNull();
		await until(() => !ui.queryByText('Bob is typing…'));
		expect(heard).toMatchObject([{ mine: false, event: { body: 'hello Ann' } }]);

		// Whoever is there is offered after an @.
		const field = ui.getByLabelText('Write a message') as HTMLTextAreaElement;
		fireEvent.input(field, { target: { value: 'hi @b', selectionStart: 5 } });
		expect((await ui.findByRole('option')).textContent).toBe('Bob');
		fireEvent.keyDown(field, { key: 'Enter' });
		expect(field.value).toBe('hi @Bob ');
		fireEvent.keyDown(field, { key: 'Enter', isComposing: true }); // still being put together
		expect(field.value).toBe('hi @Bob ');
		fireEvent.keyDown(field, { key: 'Enter' });
		await ui.findByText('hi @Bob');
		await until(() => bob.room(room).timeline.getSnapshot().messages[1]?.mentions.length === 1);

		server.setRoles(await me(el), ['writer']);
		fireEvent.click(ui.getAllByRole('button', { name: 'Actions' })[0]!);
		fireEvent.click(await ui.findByRole('button', { name: 'Pin' }));
		await ui.findByText('📌 Pinned (1)');
		fireEvent.click(ui.getByRole('button', { name: 'Reply' }));
		await ui.findByText('Replying to Bob: hello Ann');
		await write(ui, 'Write a message', 'yes?', { key: 'Enter' });
		await until(() => bob.room(room).timeline.getSnapshot().messages[2]?.replyTo === hello.id);
	});

	it('shows who is here, and keeps who left for a moment', async () => {
		const name = freshRoom();
		const { el, ui } = chat('seen', name, `user-token="${token('ann', 'Ann')}"`);
		el.avatarFor = (p) => `https://example.com/${p.user}.png`;
		const row = () => [...el.shadowRoot!.querySelectorAll('[part=present] > li')].map((li) => li.textContent);
		await until(() => row().join() === 'Ann');
		const join = async (who: string) => {
			const flux = other('seen', { userToken: token(who, who) });
			await flux.room(name).subscribe().ready;
			return flux;
		};
		const bob = await join('Bob');
		await until(() => row().join() === 'Ann,Bob');
		expect(ui.getByRole('list', { name: 'Who is here' }).querySelectorAll('img')[1]!.src).toBe('https://example.com/Bob.png');

		// A reload is not seen.
		const seen: string[] = [];
		const watch = new MutationObserver(() => void seen.push(row().join()));
		watch.observe(el.shadowRoot!, { subtree: true, childList: true, characterData: true });
		const left = () => (el as unknown as { inRoom: Room }).inRoom.present.getSnapshot()!.participants.length === 1;
		bob.close();
		await until(left);
		expect(row()).toEqual(['Ann', 'Bob']);
		const again = await join('Bob');
		await new Promise((r) => setTimeout(r, 1_700));
		expect(seen.every((s) => s === 'Ann,Bob')).toBe(true);
		watch.disconnect();
		again.close();
		await until(() => row().join() === 'Ann');

		await Promise.all(['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9'].map(join));
		await until(() => row().at(-1) === 'and 2 more');
		expect(row()).toHaveLength(9);
	});

	it('is among who is here, and shows them, as `presence` says', async () => {
		const name = freshRoom();
		const { el, ui } = chat('seen', name, `presence="off" user-token="${token('ann', 'Ann')}"`);
		await ui.findByText('No messages yet.');
		const bob = other('seen', { userToken: token('bob', 'Bob') }).room(name);
		await bob.subscribe().ready;
		const names = () => bob.present.getSnapshot()!.participants.map((p) => p.name).sort().join();
		expect(names()).toBe('Bob');
		const row = () => el.shadowRoot!.querySelector('[part=present]')?.textContent;
		expect(row()).toBeUndefined();
		el.setAttribute('presence', 'receive');
		await until(() => row() === 'BBob');
		expect(names()).toBe('Bob');
		el.setAttribute('presence', 'show');
		await until(() => names() === 'Ann,Bob');
		expect(row()).toBeUndefined();
		el.removeAttribute('presence');
		await until(() => row() === 'AAnnBBob');

		configure({ presence: 'off' });
		const second = freshRoom();
		const two = chat('seen', second);
		await two.ui.findByText('No messages yet.');
		configure({ presence: undefined });
		expect(server.frames.find((f) => f.op === 'sub' && f['room'] === second)).toMatchObject({ presence: { show: false, receive: false } });
	});

	it('tells of no error when it goes, or its attributes change, before the room is there', async () => {
		const errors: unknown[] = [];
		const name = freshRoom();
		const { el, ui } = chat('plain', name);
		const gone = [chat('plain', freshRoom()).el, comments('chat', freshRoom(), 'live').el];
		// Their events do not reach the document once they are taken out.
		for (const x of [el, ...gone]) x.addEventListener('flux-error', (e) => errors.push((e as CustomEvent).detail));
		await new Promise((r) => setTimeout(r)); // they have begun, and nothing has come yet
		el.setAttribute('typing', 'off');
		for (const x of gone) x.remove();
		await ui.findByText('No messages yet.');
		await other('plain').room(name).send('one');
		await ui.findByText('one');
		expect(errors).toEqual([]);
	});

	it('tells and shows who types, as `typing` says', async () => {
		const name = freshRoom();
		const { el, ui } = chat('plain', name, 'typing="off"');
		await ui.findByText('No messages yet.');
		const bob = other('plain', { name: 'Bob' }).room(name);
		await bob.subscribe().ready;
		const field = ui.getByLabelText('Write a message') as HTMLTextAreaElement;
		const frames = (op: string) => server.frames.filter((f) => f.op === op && f['room'] === name);
		const types = (value: string) => fireEvent.input(field, { target: { value } });
		types('a');
		expect(frames('sub')[0]).toMatchObject({ typing: false });
		bob.setTyping(true);
		await until(() => frames('typing').length === 1); // Bob's alone
		await bob.send('one');
		await ui.findByText('one');
		expect(ui.queryByText('Bob is typing…')).toBeNull();

		el.setAttribute('typing', 'receive');
		await until(() => frames('sub').length === 3);
		types('ab');
		bob.setTyping(true);
		await ui.findByText('Bob is typing…');
		expect(frames('typing')).toHaveLength(2);

		el.setAttribute('typing', 'send');
		await until(() => !ui.queryByText('Bob is typing…'));
		types('abc');
		await until(() => bob.typing.getSnapshot().length === 1);
		expect(frames('sub').map((f) => f['typing'])).toEqual([false, undefined, undefined, false]);

		// What the page says is for those that do not say it themselves.
		configure({ typing: 'off' });
		const second = freshRoom();
		const two = chat('plain', second);
		await two.ui.findByText('No messages yet.');
		configure({ typing: undefined });
		expect(server.frames.find((f) => f.op === 'sub' && f['room'] === second)).toMatchObject({ typing: false });
	});

	it('offers a pin to moderators alone, where the board has it so', async () => {
		const room = freshRoom();
		await other('pinned').room(room).send('look');
		const { el, ui } = chat('pinned', room, `user-token="${token(crypto.randomUUID(), 'Ann')}"`);
		const open = async () => fireEvent.click(await ui.findByRole('button', { name: 'Actions' }));
		await open();
		await ui.findByRole('button', { name: 'Report' });
		expect(ui.queryByRole('button', { name: 'Pin' })).toBeNull();
		server.setRoles(await me(el), ['writer']);
		await el.flux!.room(room).info();
		expect(ui.queryByRole('button', { name: 'Pin' })).toBeNull();
		server.setRoles(await me(el), ['moderator']);
		await el.flux!.room(room).info();
		fireEvent.click(await ui.findByRole('button', { name: 'Pin' }));
		await ui.findByText('📌 Pinned (1)');
	});

	it('draws a line where the visitor stopped reading', async () => {
		const room = freshRoom();
		const userToken = token(crypto.randomUUID());
		const before = other('chat', { userToken });
		const { seq } = await other('chat').room(room).send('old');
		await before.room(room).markRead(seq);
		await other('chat').room(room).send('fresh');
		const { ui, el } = chat('chat', room, `user-token="${userToken}"`);
		const line = await ui.findByText('New messages');
		expect(line.nextElementSibling!.textContent).toContain('fresh');
		await until(() => el.flux!.room(room).state.getSnapshot().info!.readSeq === 2);
	});

	it('follows what staff do: a mute, its end, a ban', async () => {
		const { el, ui } = chat('plain', freshRoom(), 'name="Mo"');
		await ui.findByText('No messages yet.');
		await ui.findByLabelText('Write a message');
		const id = await me(el);
		server.restrict(id, { code: 'muted', until: new Date(Date.now() + 3_600_000).toISOString() });
		await ui.findByText(/You cannot write here until/);
		expect(ui.queryByLabelText('Write a message')).toBeNull();
		server.restrict(id, null);
		await ui.findByLabelText('Write a message');
		server.restrict(id, { code: 'banned' });
		await ui.findByText('You have been banned here.');
		server.restrict(id, null);
	});

	it('takes files where the board does, and gets another link for one that expired', async () => {
		const none = chat('plain', freshRoom());
		await me(none.el);
		await none.ui.findByLabelText('Write a message');
		expect(none.ui.queryByLabelText('Attach files')).toBeNull();

		const room = freshRoom();
		const { el, ui } = chat('chat', room);
		await ui.findByLabelText('Attach files');
		const input = el.shadowRoot!.querySelector<HTMLInputElement>('input[type=file]')!;
		const files = [new File(['x'], 'a.png', { type: 'image/png' }), new File(['x'], 'notes.txt', { type: 'text/plain' }), new File(['<b>'], 'page.html', { type: 'text/html' })];
		fireEvent.change(input, { target: { files } });
		await ui.findByText('Files of this type are not allowed.');
		await write(ui, 'Write a message', '', { key: 'Enter' });
		await until(() => el.shadowRoot!.querySelector('.files a[download]')?.getAttribute('href')?.startsWith('http'));
		const image = () => el.shadowRoot!.querySelector<HTMLImageElement>('.files img');
		await until(() => image()?.src.startsWith('http'));
		const was = image()!.src;
		server.expireLinks();
		fireEvent.error(image()!);
		await until(() => image()!.src !== was);
		fireEvent.error(image()!);
		await ui.findByText('a.png is not available');
	});

	it('finds messages', async () => {
		const room = freshRoom();
		const flux = other('chat');
		const target = await flux.room(room).send('회의실의자');
		for (let i = 0; i < 3; i++) await flux.room(room).send('다른 말');
		const { el, ui } = chat('chat', room);
		fireEvent.click(await ui.findByRole('button', { name: 'Search messages' }));
		fireEvent.input(await ui.findByLabelText('Search messages', { selector: 'input' }), { target: { value: '의자' } });
		const mark = await ui.findByText('의자');
		expect(mark.localName).toBe('mark');
		fireEvent.click(mark);
		await until(() => el.shadowRoot!.activeElement?.id === `m-${target.id}`);
	});

	/** A room whose first message is far behind, and a chat with a search that found it. */
	async function lost(more = '') {
		const room = freshRoom();
		const flux = other('chat', { userToken: () => token('mod', 'Mod') });
		const target = await flux.room(room).send('회의실의자');
		server.say('chat', room, Array.from({ length: 200 }, (_, i) => ({ name: 'Ann', body: `line ${i}` })));
		const page = chat('chat', room, more);
		const seek = async (search = 'Search messages') => {
			await page.ui.findByText('line 199');
			fireEvent.click(await page.ui.findByRole('button', { name: search }));
			fireEvent.input(await page.ui.findByLabelText(search, { selector: 'input' }), { target: { value: '의자' } });
			return (await page.ui.findByText('의자')).closest('button')!;
		};
		const reads = () => server.requests.filter((r) => r.includes(encodeURIComponent(room)) && r.includes('view=log')).length;
		const at = () => page.el.shadowRoot!.activeElement?.id;
		return { ...page, room, target, writer: flux.room(room), seek, reads, at, timeline: () => page.el.flux!.room(room).timeline.getSnapshot() };
	}

	it('shows what is around a message that is not in the timeline, and goes back to the latest', async () => {
		const { el, ui, target, writer, seek, reads, at, timeline } = await lost();
		const found = await seek();
		const read = () => el.flux!.room(el.getAttribute('room')!).state.getSnapshot().info!.readSeq;
		await until(() => read() === 201);
		const was = reads();
		fireEvent.click(found);
		await until(() => at() === `m-${target.id}`);
		expect(reads() - was).toBe(2);
		const row = el.shadowRoot!.activeElement!;
		expect(row.getAttribute('aria-current')).toBe('true');
		expect(row.classList).toContain('flash');
		expect(ui.getByText('You are looking at older messages.')).toBeTruthy();
		expect(ui.queryByText('line 199')).toBeNull();
		expect(ui.queryByRole('button', { name: 'Older messages' })).toBeNull();
		fireEvent.click(ui.getByRole('button', { name: 'Newer messages' }));
		await ui.findByText('line 60');

		// The room goes on underneath, and nothing of it counts as read.
		expect(ui.queryByText('New messages')).toBeNull();
		await writer.send('fresh');
		await until(() => timeline().messages.at(-1)!.body === 'fresh');
		await ui.findByText('New messages');
		expect(ui.queryByText('fresh', { selector: '.body' })).toBeNull();
		await new Promise((r) => setTimeout(r, 50));
		expect((await el.flux!.room(el.getAttribute('room')!).info()).readSeq).toBe(201);

		// What is done here goes to the message.
		fireEvent.click(row.querySelector('.dots')!);
		fireEvent.click(await ui.findByRole('button', { name: 'React with 👍' }));
		await ui.findByRole('button', { name: '👍, 1' });

		// A search in between comes back to it.
		fireEvent.click(ui.getByRole('button', { name: 'Search messages' }));
		await ui.findByLabelText('Search messages', { selector: 'input' });
		fireEvent.click(ui.getByRole('button', { name: 'Close the search' }));
		await ui.findByText('You are looking at older messages.');

		const back = ui.getByRole('button', { name: 'Back to the latest' });
		back.focus();
		fireEvent.click(back);
		await ui.findByText('fresh', { selector: '.body' });
		expect(ui.queryByText('You are looking at older messages.')).toBeNull();
		expect(el.shadowRoot!.querySelector('[part=divider]')!.nextElementSibling!.textContent).toContain('fresh');
		expect((el.shadowRoot!.activeElement as HTMLElement).className).toBe('log');
		await until(() => read() >= 202);
	});

	it('goes back to the latest when one writes', async () => {
		const { ui, seek, at, target } = await lost();
		fireEvent.click(await seek());
		await until(() => at() === `m-${target.id}`);
		await write(ui, 'Write a message', 'here I am', { key: 'Enter' });
		await ui.findByText('here I am');
		expect(ui.queryByText('You are looking at older messages.')).toBeNull();
		expect(ui.getByText('line 199')).toBeTruthy();
	});

	it('says that a message is not there any more, or was not loaded', async () => {
		const { ui, seek, at, writer, target, room } = await lost('lang="ko"');
		let found = await seek('메시지 검색');
		server.failRequests(6);
		fireEvent.click(found);
		const again = await ui.findByRole('button', { name: '다시 시도' });
		expect(at()).toBe('latest');
		server.failRequests(0);
		fireEvent.click(again);
		await until(() => at() === `m-${target.id}`);
		fireEvent.click(ui.getByRole('button', { name: '최신 메시지로 돌아가기' }));

		found = await seek('메시지 검색');
		await writer.redact(target);
		fireEvent.click(found);
		await ui.findByText('더 이상 없는 메시지예요.');
		expect(at()).toBe('latest');
		expect(ui.queryByText('line 1')).toBeNull();
		fireEvent.click(ui.getByRole('button', { name: '최신 메시지로 돌아가기' }));
		await ui.findByText('line 199');

		server.deleteRoom('chat', room);
		await until(() => ui.queryByText('line 199') === null);
	});

	it('shows a pinned message that is far back in the same way', async () => {
		const room = freshRoom();
		const mod = other('pinned', { userToken: () => signUserToken('test', secret, { sub: 'mod', name: 'Mod', roles: ['moderator'], exp: Math.floor(Date.now() / 1000) + 600 }) }).room(room);
		const m = await mod.send('the rules');
		await mod.pin(m);
		server.say('pinned', room, Array.from({ length: 200 }, (_, i) => ({ name: 'Ann', body: `line ${i}` })));
		const { el, ui } = chat('pinned', room);
		await ui.findByText('line 199');
		fireEvent.click(await ui.findByText('Mod: the rules'));
		await until(() => el.shadowRoot!.activeElement?.id === `m-${m.id}`);
		expect(ui.getByText('line 0')).toBeTruthy();
	});

	it('takes a quote that was just opened for no search yet', async () => {
		const { el, ui } = chat('chat', freshRoom());
		fireEvent.click(await ui.findByRole('button', { name: 'Search messages' }));
		const field = await ui.findByLabelText('Search messages', { selector: 'input' });
		const found = () => el.shadowRoot!.querySelector('.found')!;
		const search = async (value: string) => {
			server.requests.length = 0;
			fireEvent.input(field, { target: { value } });
			await until(() => server.requests.some((r) => r.includes('/search?')));
			await until(() => found().getAttribute('aria-busy') === 'false');
		};
		await search('"');
		expect(found().textContent).toBe('');
		await search('"nowhere');
		expect(found().querySelector('[role=status]')!.textContent).toBe('Nothing found.');
		await search('x'.repeat(101));
		expect(found().querySelector('[role=alert]')).not.toBeNull();
	});
});

describe('a page', () => {
	it('counts many rooms with one request, and follows what is written on it', async () => {
		const rooms = [freshRoom(), freshRoom(), freshRoom()];
		const flux = other('blog');
		await flux.room(rooms[1]!).send('x');
		server.requests.length = 0;
		document.body.innerHTML = rooms.map((r) => `<flux-count board="blog" room="${r}" plain>…</flux-count>`).join('');
		const { ui } = comments('blog', rooms[0]!);
		const shown = () => [...document.querySelectorAll('flux-count')].map((c) => c.shadowRoot!.textContent);
		await until(() => shown().join() === '0,1,0');
		expect(server.requests.filter((r) => r.includes('/counts')).length).toBeLessThanOrEqual(2);
		await write(ui, 'Write a comment', 'one more');
		await until(() => shown().join() === '1,1,0');
	});

	it('shares one client among its elements, and lets go of it', async () => {
		const [a, b] = [chat('plain', freshRoom(), 'name="Two"'), chat('plain', freshRoom(), 'name="Two"')];
		await a.ui.findByText('No messages yet.');
		await b.ui.findByText('No messages yet.');
		const { flux } = a.el;
		expect(b.el.flux).toBe(flux);
		expect(server.requests.filter((r) => r.includes('/session'))).toHaveLength(1);
		document.body.append(a.el); // moved, and not away
		await a.ui.findByText('No messages yet.');
		expect(a.el.flux).toBe(flux);
		document.body.replaceChildren();
		expect(a.el.flux).toBeNull();
		await until(() => flux!.connection.getSnapshot().status !== 'open');
	});

	it('takes its attributes from React, which sets a property where there is one', async () => {
		const at = document.body.appendChild(document.createElement('div'));
		const root = createRoot(at);
		root.render(createElement('flux-comments', { url: server.url, board: 'blog', room: 'by-react', name: 'Ann', theme: 'dark', label: 'Talk', lang: 'ko', sort: 'old', 'user-token': '' }));
		await until(() => at.firstElementChild);
		const el = at.firstElementChild as FluxComments;
		expect(Object.fromEntries([...el.attributes].map((a) => [a.name, a.value]))).toMatchObject({ url: server.url, board: 'blog', room: 'by-react', name: 'Ann', theme: 'dark', label: 'Talk', lang: 'ko', sort: 'old' });
		await until(() => el.flux);
		root.unmount();
	});

	it('says in the console what is missing', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		put('<flux-chat></flux-chat>');
		await until(() => warn.mock.calls.length > 0);
		expect(warn.mock.calls[0]![0]).toContain('<flux-chat> needs');
		warn.mockRestore();
	});
});

describe('the bell', () => {
	const bell = 'Notify me of what is new here';
	/** Push messages of a browser that answers `asked` to who is asked. */
	const pushes = (now: string, asked = 'on') => ({
		now,
		calls: [] as string[],
		async status() {
			return this.now;
		},
		async subscribe() {
			this.calls.push('subscribe');
			return (this.now = asked);
		},
		async unsubscribe() {
			this.calls.push('unsubscribe');
			return (this.now = 'off');
		},
		close() {
			this.calls.push('close');
		},
	});
	const wire = (push: ReturnType<typeof pushes>) => configure({ push: () => push });
	const pressed = (el: HTMLElement) => el.getAttribute('aria-pressed') === 'true';
	afterEach(() => configure({ push: undefined }));

	it('comes once there is a session, asks at the click, and can be turned off again', async () => {
		const push = pushes('off');
		wire(push);
		const { el, ui } = comments('told', freshRoom());
		await ui.findByText(/No comments yet/);
		expect(ui.queryByLabelText(bell)).toBeNull();
		expect(server.requests.filter((r) => /session|follow/.test(r))).toEqual([]);

		await write(ui, 'Write a comment', 'hello');
		const button = await ui.findByLabelText(bell);
		expect(pressed(button)).toBe(false);
		expect(push.calls).toEqual([]);
		fireEvent.click(button);
		expect(push.calls).toEqual(['subscribe']); // in the click itself
		await until(() => pressed(button));
		const room = el.flux!.room(el.getAttribute('room')!);
		expect(await room.following()).toBe(true);
		await ui.findByText('You will be notified of what is new here.');

		fireEvent.click(button);
		await until(() => !pressed(button));
		expect(await room.following()).toBe(false);
		fireEvent.click(await ui.findByText('Turn off'));
		await until(() => ui.queryByText('Turn off') === null);
		expect(push.calls).toEqual(['subscribe', 'unsubscribe']);
	});

	it('is not there where nobody can be told', async () => {
		const plain = chat('plain', freshRoom());
		const fleeting = chat('fleeting', freshRoom());
		await until(() => fleeting.el.flux?.session.getSnapshot().status === 'open' && plain.el.flux?.session.getSnapshot().status === 'open');
		await until(() => server.requests.some((r) => /fleeting.*follow/.test(r)));
		await plain.ui.findByText('No messages yet.');
		await fleeting.ui.findByText('No messages yet.');
		expect(plain.ui.queryByLabelText(bell)).toBeNull();
		expect(fleeting.ui.queryByLabelText(bell)).toBeNull();
	});

	it('says why this browser shows none, in Korean too, and follows all the same', async () => {
		document.documentElement.lang = 'ko';
		wire(pushes('off', 'denied'));
		const { ui } = chat('quiet', freshRoom());
		const button = await ui.findByLabelText('새 글 알림 받기');
		fireEvent.click(button);
		await ui.findByText(/브라우저가 이 사이트의 알림을 막고 있어요/);
		await until(() => pressed(button)); // and the level is one that tells of it
		document.documentElement.lang = 'en';
		wire(pushes('install'));
		const phone = chat('told', freshRoom());
		fireEvent.click(await phone.ui.findByLabelText(bell));
		await phone.ui.findByText(/add this site to the Home Screen/);
	});

	it('knows of a room that was followed by writing in it, and offers this browser once', async () => {
		const push = pushes('off', 'off');
		wire(push);
		const { el, ui } = chat('quiet', freshRoom());
		const button = await ui.findByLabelText(bell);
		await el.flux!.setNotificationLevel('all');
		await write(ui, 'Write a message', 'hi', { key: 'Enter' });
		await until(() => pressed(button), 'the bell to be on');
		fireEvent.click(await ui.findByText('Show notifications in this browser'));
		await until(() => ui.queryByText('Show notifications in this browser') === null);
		expect(push.calls).toEqual(['subscribe']);
		expect(pressed(button)).toBe(true);
	});

	it('works with flux-push itself, and without', async () => {
		configure({ push: (flux) => createPush(flux, { serviceWorker: '/sw.js', url: '/{room}' }) }); // this browser has no push messages
		const { ui } = chat('told', freshRoom());
		const button = await ui.findByLabelText(bell);
		fireEvent.click(button);
		await until(() => pressed(button));
		configure({ push: undefined });
		await until(() => ui.queryByLabelText(bell) !== null && pressed(ui.getByLabelText(bell)));
	});
});
