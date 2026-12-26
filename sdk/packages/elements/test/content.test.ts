// @vitest-environment jsdom
import { createFlux, type Flux, type FluxOptions } from '@lesomnus/flux';
import { configure, type FluxElement } from '@lesomnus/flux-elements';
import { toHTML } from '@lesomnus/flux-content';
import { renderComments } from '@lesomnus/flux-server';
import { FakeServer, freshRoom, signUserToken, until } from '@lesomnus/flux-testing';
import { configure as configureTests, fireEvent, within } from '@testing-library/dom';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { plain } from '../src/rich.ts';

configureTests({ asyncUtilTimeout: 6_000 });
const secret = 'a secret for tests, 32 bytes long';
const polls = { create: 'anyone', vote: 'anyone' } as const;
let server: FakeServer;
const open: Flux[] = [];
beforeAll(async () => {
	vi.stubGlobal('WebSocket', WebSocket);
	server = await new FakeServer({
		boards: [
			{ id: 'rich', publicRead: true, content: { format: 'markdown', images: true, previews: 3, polls } },
			{ id: 'chat', preset: 'chat', content: { format: 'markdown', polls } },
			{ id: 'plain', publicRead: true, content: { format: 'plain' } },
			{ id: 'unsaid', publicRead: true },
			{ id: 'picky', publicRead: true, content: { reactions: ['👏', ':*:'] } },
		],
		keys: { test: secret },
	}).start();
	server.addEmoji('rich', 'party', Buffer.from('x'));
	server.addEmoji('picky', 'party', Buffer.from('x'));
	configure({ url: server.url });
});
afterEach(() => {
	document.body.replaceChildren();
	document.documentElement.lang = 'en';
	for (const f of open.splice(0)) f.close();
});
afterAll(() => server.stop());

function other(board: string, o: Partial<FluxOptions> = {}): Flux {
	const flux = createFlux({ url: server.url, board, seed: crypto.randomUUID(), ...o });
	open.push(flux);
	return flux;
}
function put(html: string) {
	document.body.insertAdjacentHTML('beforeend', html);
	const el = document.body.lastElementChild as FluxElement;
	const root = el.shadowRoot!.lastElementChild as HTMLElement;
	return { el, root, ui: within(root) };
}
const comments = (board: string, room: string, more = '') => put(`<flux-comments board="${board}" room="${room}" ${more}></flux-comments>`);
const text = '**bold** _it_ ~~no~~ `x < y` ||secret|| [site](https://example.com/a) :party: :nope:\n<@p_x>\n\n> quoted\n\n1. one\n2. two\n\n```js\na && b\n```\n<img src=x onerror=alert(1)> [bad](javascript:alert(1)) ![pic](https://example.com/p.png)';

it('draws markup as the content package does, in a browser and on a server', async () => {
	const room = freshRoom();
	await other('rich').room(room).send(text);
	const { root } = comments('rich', room);
	const body = await until(() => root.querySelector('.body'));
	await until(() => body.querySelector('.flux-emoji'));
	const { emoji } = other('rich');
	await emoji.load();

	const model = document.createElement('div');
	model.innerHTML = toHTML(text, { images: true, emoji: emoji.url, name: () => 'Somebody' });
	for (const br of model.querySelectorAll('br')) br.replaceWith('\n');
	const shape = (el: Element): unknown => [
		el.localName,
		...[...el.attributes].filter((a) => a.name !== 'tabindex').map((a) => `${a.name}=${a.value}`).sort(),
		...(el.children.length > 0 ? [...el.children].map(shape) : [el.textContent]),
	];
	// The spoiler has a span within, to be hidden with.
	const flat = (el: Element) => {
		const copy = el.cloneNode(true) as Element;
		for (const s of copy.querySelectorAll('.flux-spoiler > span')) s.replaceWith(...s.childNodes);
		return [...copy.children].map(shape);
	};
	expect(flat(body)).toEqual(flat(model));
	expect(root.querySelector('script, [onerror], a[href^="javascript"]')).toBeNull();

	const { html, jsonLd } = await renderComments({ url: server.url, board: 'rich', room });
	expect(JSON.stringify(jsonLd)).toContain('bold it no x < y ▒▒▒ site');
	expect(html).toContain('<strong>bold</strong> <em>it</em> <s>no</s> <code>x &lt; y</code>');
	expect(html).toContain('<blockquote><p>quoted</p></blockquote><ol><li><p>one</p></li><li><p>two</p></li></ol>');
	expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
	expect(html).not.toContain('href="javascript');
});

it('leaves a plain board as it is written', async () => {
	const room = freshRoom();
	await other('plain').room(room).send('**not bold**\nhttps://example.com/x.');
	const { root } = comments('plain', room);
	const body = await until(() => root.querySelector('.body'));
	expect(body.textContent).toBe('**not bold**\nhttps://example.com/x.');
	expect(body.querySelector('a')!.getAttribute('href')).toBe('https://example.com/x');
	expect(body.querySelector('strong')).toBeNull();
});

it('takes a board that says nothing for markdown, without images', async () => {
	const room = freshRoom();
	const flux = other('unsaid');
	await flux.room(room).send('**bold** ![pic](https://example.com/p.png)');
	await flux.room(room).send('- one');
	const { root } = comments('unsaid', room);
	const strong = await until(() => root.querySelector('.body strong'));
	expect(strong.textContent).toBe('bold');
	expect(strong.closest('.body')!.querySelector('a')!.getAttribute('href')).toBe('https://example.com/p.png');
	expect(root.querySelector('.body img')).toBeNull();
	expect((await until(() => root.querySelector('.body li'))).textContent).toBe('one');

	const { html, jsonLd } = await renderComments({ url: server.url, board: 'unsaid', room });
	expect(html).toContain('<strong>bold</strong>');
	expect(html).not.toContain('class="flux-image"');
	expect(JSON.stringify(jsonLd)).not.toContain('**');
});

it('leaves marks alone until the board is known', () => {
	const looks = { emoji: () => undefined, name: () => 'Ada' };
	expect(plain('**a**', { ...looks, content: null })).toBe('**a**');
	expect(plain('**a**', { ...looks, content: { format: 'markdown', images: false, previews: 0, polls: null, reactions: null } })).toBe('a');
});

it('shows previews, whose texts are strangers’', async () => {
	const room = freshRoom();
	const m = await other('rich').room(room).send('https://example.com/a');
	server.preview('rich', room, m.id, [
		{ url: 'https://example.com/a', title: '<b>T</b>', description: 'D', image: { url: 'https://example.com/i.png' } },
		{ url: 'javascript:alert(1)', title: 'no' },
	]);
	const { root } = comments('rich', room);
	const card = await until(() => root.querySelector('a.preview'));
	expect(card.querySelector('.title')!.textContent).toBe('<b>T</b>');
	expect(card.textContent).toContain('example.com');
	expect(card.getAttribute('rel')).toContain('noopener');
	const img = card.querySelector('img')!;
	expect(img.getAttribute('referrerpolicy')).toBe('no-referrer');
	expect(root.querySelectorAll('a.preview')).toHaveLength(1);
	fireEvent.error(img);
	expect(card.querySelector('img')).toBeNull();
});

it('makes a poll, votes, votes anew and closes it', async () => {
	const room = freshRoom();
	const { ui, root } = comments('rich', room, 'live');
	fireEvent.click(await ui.findByRole('button', { name: 'Add a poll' }));
	await ui.findByLabelText('Option 1');
	fireEvent.click(ui.getByRole('button', { name: 'Post' }));
	await ui.findByText('A poll needs a question and two options.');
	const option = async (n: number, value: string) => fireEvent.input(await ui.findByLabelText(`Option ${n}`), { target: { value } });
	await option(1, 'noodles');
	await option(2, 'rice');
	await option(3, 'soup');
	fireEvent.input(ui.getByLabelText('Write a comment'), { target: { value: 'Lunch?' } });
	fireEvent.click(ui.getByRole('button', { name: 'Post' }));
	fireEvent.click(await ui.findByRole('button', { name: /^noodles/ }));
	await ui.findByText(/^1 voted/);
	const pressed = () => [...root.querySelectorAll('.option[aria-pressed=true]')].map((o) => o.querySelector('.grow')!.textContent);
	await until(() => pressed().join() === 'noodles');
	const id = root.querySelector('.message')!.id.slice(2);
	await other('rich').room(room).vote(id, 1);
	await ui.findByText('2 voted');
	expect(ui.getByRole('button', { name: /^rice/ }).textContent).toBe('rice1 · 50%');
	fireEvent.click(ui.getByRole('button', { name: /^soup/ }));
	await until(() => pressed().join() === 'soup');
	expect(ui.queryByRole('button', { name: 'Edit' })).toBeNull();
	fireEvent.click(ui.getByRole('button', { name: 'Close the poll' }));
	await ui.findByText('2 voted · closed');
	expect((ui.getByRole('button', { name: /^rice/ }) as HTMLButtonElement).disabled).toBe(true);
});

it('sends several answers at once, in Korean, and says who voted', async () => {
	document.documentElement.lang = 'ko';
	const room = freshRoom();
	await other('chat').room(room).send({ body: '**점심?**', poll: { options: ['국수', '밥', '국'], multiple: true, named: true, results: 'voted' } });
	const { ui, root } = put(`<flux-chat board="chat" room="${room}" name="하늘"></flux-chat>`);
	await ui.findByText(/투표하면 결과가 보여요/);
	fireEvent.click(await ui.findByRole('button', { name: '국수' }));
	fireEvent.click(await ui.findByRole('button', { name: '국' }));
	const requests = server.frames.length;
	fireEvent.click(await ui.findByRole('button', { name: '투표하기' }));
	await ui.findByRole('button', { name: /국수.*100%/ });
	expect(server.frames.slice(requests).filter((f) => f.op === 'send')).toHaveLength(1);
	fireEvent.click(await ui.findByRole('button', { name: '투표한 사람' }));
	await ui.findByText('하늘: 국수, 국');
	expect(root.querySelector('.poll')!.getAttribute('aria-label')).toBe('투표: 점심?');
});

it('offers the reactions that the board takes, and its own emoji', async () => {
	const room = freshRoom();
	const m = await other('picky').room(room).send('hello');
	const { ui, root } = comments('picky', room);
	fireEvent.click(await ui.findByRole('button', { name: 'React' }));
	await ui.findByRole('button', { name: 'React with 👏' });
	expect(ui.queryByRole('button', { name: 'React with 👍' })).toBeNull();
	fireEvent.click(await ui.findByRole('button', { name: 'More reactions' }));
	const party = await ui.findByRole('button', { name: 'React with :party:' });
	expect(party.querySelector('img')!.getAttribute('src')).toContain('/emoji/');
	fireEvent.click(party);
	await ui.findByRole('button', { name: ':party:, 1' });
	expect((await other('picky').room(room).messages()).messages[0]!.reactions).toEqual({ ':party:': 1 });
	expect(m.id).toBeTruthy();

	// And they can be put into a text.
	fireEvent.click(ui.getByRole('button', { name: 'Emoji' }));
	fireEvent.click(await ui.findByRole('button', { name: 'Insert :party:' }));
	expect((root.querySelector('#write') as HTMLTextAreaElement).value).toBe(':party:');
});

it('marks who is no person, whatever the name', async () => {
	const room = freshRoom();
	server.sayAs('chat', room, { id: 'bot', name: 'Ann', avatar: 'https://example.com/a.png' }, 'your **order** is on its way');
	server.sayAs('chat', room, { id: 'bot', name: 'Bob' }, 'another name');
	const id = (await other('chat').room(room).messages()).messages[1]!.id;
	await other('chat', { userToken: signUserToken('test', secret, { sub: 'x', name: 'Ann', exp: Date.now() / 1000 + 600 }) }).room(room).send({ body: 'thanks', replyTo: id });
	const { ui, root } = put(`<flux-chat board="chat" room="${room}"></flux-chat>`);
	await ui.findByText('thanks');
	const rows = [...root.querySelectorAll('.message')];
	expect(rows.map((r) => r.querySelector('.badge')?.textContent)).toEqual(['Automated', 'Automated', undefined]);
	expect(rows[0]!.querySelector('img.avatar')!.getAttribute('referrerpolicy')).toBe('no-referrer');
	expect(rows[2]!.querySelector('.quote')!.textContent).toBe('Ann (Automated): your order is on its way');
});
