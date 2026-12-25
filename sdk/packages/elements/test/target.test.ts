// @vitest-environment jsdom
// The elements at whatever server the suite runs against; elements.test.ts has the rest.
import { configure, type FluxElement } from '@lesomnus/flux-elements';
import { freshRoom, startTarget, type TestTarget, until } from '@lesomnus/flux-testing';
import { fireEvent, within } from '@testing-library/dom';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

let target: TestTarget;
beforeAll(async () => {
	vi.stubGlobal('WebSocket', WebSocket);
	URL.createObjectURL = () => 'blob:preview';
	URL.revokeObjectURL = () => {};
	target = await startTarget();
	configure({ url: target.url });
});
afterEach(() => document.body.replaceChildren());
afterAll(() => target?.stop());

function put(tag: string, board: string, room: string, name: string) {
	const el = document.createElement(tag) as FluxElement;
	el.setAttribute('board', board);
	el.setAttribute('room', room);
	el.userToken = target.userToken(name, { name });
	document.body.append(el);
	const ui = within(el.shadowRoot!.lastElementChild as HTMLElement);
	return {
		el,
		ui,
		async write(label: string, text: string) {
			const field = await ui.findByLabelText(label);
			fireEvent.input(field, { target: { value: text } });
			fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
		},
	};
}

it('comments are there for the next visitor, with their replies and their number', async () => {
	const room = freshRoom();
	const a = put('flux-comments', target.comments, room, 'Ann');
	await a.write('Write a comment', 'first');
	fireEvent.click(await a.ui.findByRole('button', { name: 'Reply' }));
	await a.write('Write a reply', 'second');
	await a.ui.findByText('second');
	// It is shown while it is being sent, and counted once the server has it.
	await a.ui.findByText('2 comments');
	const b = put('flux-comments', target.comments, room, 'Bob');
	await b.ui.findByText('2 comments');
	fireEvent.click(await b.ui.findByRole('button', { name: '1 reply' }));
	await b.ui.findByText('second');
});

it('two people chat, with a file', async () => {
	const room = freshRoom();
	const [a, b] = ['Ann', 'Bob'].map((n) => put('flux-chat', target.files, room, n)) as [ReturnType<typeof put>, ReturnType<typeof put>];
	await a.ui.findByText('No messages yet.');
	await b.ui.findByText('No messages yet.');
	await a.write('Write a message', 'hello');
	await b.ui.findByText('hello');
	await a.ui.findByLabelText('Attach files');
	const input = a.el.shadowRoot!.querySelector('input[type=file]')!;
	fireEvent.change(input, { target: { files: [new File(['text'], 'notes.txt', { type: 'text/plain' })] } });
	await a.write('Write a message', 'with a file');
	const link = await until(() => b.el.shadowRoot!.querySelector<HTMLAnchorElement>('.files a'));
	expect(await (await fetch(link.href)).text()).toBe('text');
});

it('finds a message', async () => {
	const a = put('flux-chat', target.search, freshRoom(), 'Ann');
	await a.write('Write a message', '회의실의자');
	await until(() => a.el.flux!.room(a.el.getAttribute('room')!).timeline.getSnapshot().messages[0]?.status === 'sent');
	fireEvent.click(await a.ui.findByRole('button', { name: 'Search messages' }));
	const field = await until(() => a.el.shadowRoot!.getElementById('query'));
	fireEvent.input(field, { target: { value: '의자' } });
	expect((await a.ui.findByText('의자')).localName).toBe('mark');
});
