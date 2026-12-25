// @vitest-environment jsdom
import { createFlux, type Flux } from '@lesomnus/flux';
import { FluxProvider } from '@lesomnus/flux-react';
import { freshRoom, startTarget, type TestTarget } from '@lesomnus/flux-testing';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { Chat } from '../../../examples/chat/src/Chat.tsx';
import { Comments } from '../../../examples/comments/src/Comments.tsx';

let target: TestTarget;
const open: Flux[] = [];
beforeAll(async () => {
	target = await startTarget();
	Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
	cleanup();
	for (const f of open.splice(0)) f.close();
});
afterAll(() => target?.stop());

const client = (board: string) => {
	const flux = createFlux({ url: target.url, board, seed: crypto.randomUUID(), publicRead: true, WebSocket });
	open.push(flux);
	return flux;
};

it('comments: write, react, reply', async () => {
	const flux = client(target.comments);
	render(
		<FluxProvider flux={flux}>
			<Comments room={freshRoom()} />
		</FluxProvider>,
	);
	fireEvent.change(await screen.findByLabelText('Comment'), { target: { value: 'first' } });
	fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
	await screen.findByText('first');
	fireEvent.click(await screen.findByRole('button', { name: '👍 0' }));
	expect((await screen.findByRole('button', { name: '👍 1' })).getAttribute('aria-pressed')).toBe('true');

	fireEvent.click(screen.getByRole('button', { name: '0 replies' }));
	fireEvent.change(await screen.findByLabelText('Reply'), { target: { value: 'second' } });
	fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
	await screen.findByText('second');
	await screen.findByRole('button', { name: '1 replies' });
	expect(flux.connection.getSnapshot().status).toBe('idle');
});

it('chat: two people talk', async () => {
	const name = freshRoom();
	const views = [0, 1].map(() => {
		const { container } = render(
			<FluxProvider flux={client(target.chat)}>
				<Chat room={name} />
			</FluxProvider>,
		);
		return within(container);
	});
	const [a, b] = views as [ReturnType<typeof within>, ReturnType<typeof within>];
	await a.findByText('live, about 2 here');
	fireEvent.change(a.getByLabelText('Message'), { target: { value: 'hello' } });
	await b.findByText(/typing…/);
	fireEvent.click(a.getByRole('button', { name: 'Send' }));
	await b.findByText(/hello/);
	await waitFor(() => expect(b.queryByText(/typing…/)).toBeNull());
	fireEvent.click(b.getByRole('button', { name: '👍 0' }));
	await a.findByRole('button', { name: '👍 1' });
});
