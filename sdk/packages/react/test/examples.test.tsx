// @vitest-environment jsdom
import { createFlux, type Flux } from '@lesomnus/flux';
import { FluxProvider } from '@lesomnus/flux-react';
import { freshRoom, startTarget, type TestTarget } from '@lesomnus/flux-testing';
import { configure, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { App, Chat } from '../../../examples/chat/src/Chat.tsx';
import { Boundary } from '../../../examples/comments/src/Boundary.tsx';
import { Comments } from '../../../examples/comments/src/Comments.tsx';
import { Posts } from '../../../examples/comments/src/Posts.tsx';

// What is waited for comes, but on a busy machine not within the second that is usual here.
configure({ asyncUtilTimeout: 8_000 });

let target: TestTarget;
const open: Flux[] = [];
beforeAll(async () => {
	target = await startTarget();
	// Vitest's own cannot read what jsdom calls a Blob.
	URL.createObjectURL = () => 'blob:preview';
	URL.revokeObjectURL = () => {};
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

it('posts: counts the comments of all with one request', async () => {
	const posts = ['a', 'b', 'c'].map((x) => ({ id: freshRoom(x), title: `Post ${x}` }));
	await client(target.comments).room(posts[1]!.id).send('hi');
	render(
		<FluxProvider flux={client(target.comments)}>
			<Posts posts={posts} />
		</FluxProvider>,
	);
	await screen.findByText('1 comments');
	expect(screen.getAllByText('0 comments')).toHaveLength(2);
	fireEvent.click(screen.getByRole('button', { name: 'Post b' }));
	await screen.findByText('hi');
});

it('chat: channels with badges, mentions and pins', async () => {
	const [here, there] = [freshRoom('here'), freshRoom('there')];
	const token = target.userToken(`mod-${here}`, { name: 'Mo', roles: ['moderator'] });
	const flux = createFlux({ url: target.url, board: target.chat, userToken: token, WebSocket });
	const other = client(target.chat);
	open.push(flux);
	await flux.room(there).send('first');
	await flux.room(here).send('pin me');
	render(
		<FluxProvider flux={flux}>
			<App first={here} />
		</FluxProvider>,
	);
	fireEvent.click(await screen.findByRole('button', { name: 'pin' }));
	await screen.findByText(/📌 pin me/);
	await other.room(there).send({ body: '@Mo look', mentions: [flux.session.getSnapshot().participant!.id] });
	await screen.findByRole('button', { name: new RegExp(`${there}.*1 new`) });
	fireEvent.click(await screen.findByRole('button', { name: new RegExp(`mentioned you in # ${there}`) }));
	await screen.findByText(/@Mo look/);
	await waitFor(() => expect(screen.queryByText(/mentioned you/)).toBeNull());
});

it('chat: attaches what is picked, dropped and pasted', async () => {
	const name = freshRoom();
	const flux = client(target.files);
	const { container } = render(
		<FluxProvider flux={flux}>
			<Chat room={name} />
		</FluxProvider>,
	);
	const file = (n: string) => new File(['x'], n, { type: 'text/plain' });
	fireEvent.change(await screen.findByLabelText('Attach'), { target: { files: [file('picked.txt')] } });
	fireEvent.drop(container.querySelector('main')!, { dataTransfer: { files: [file('dropped.txt')] } });
	fireEvent.paste(screen.getByLabelText('Message'), { clipboardData: { files: [file('pasted.txt')] } });
	await waitFor(() => expect(within(screen.getByLabelText('Attachments')).getAllByRole('listitem')).toHaveLength(3));
	fireEvent.click(screen.getByLabelText('Remove dropped.txt'));
	fireEvent.click(screen.getByRole('button', { name: 'Send' }));
	const link = await screen.findByRole('link', { name: 'picked.txt' });
	await waitFor(() => expect(screen.getByRole('link', { name: 'picked.txt' }).getAttribute('href')).toContain(target.url));
	expect(link).toBeTruthy();
	expect(screen.queryByText(/dropped/)).toBeNull();
	expect(screen.queryByLabelText('Attachments')).toBeNull();
});

it('chat: search, and a mute that closes the form', async () => {
	const name = freshRoom();
	const flux = client(target.search);
	render(
		<FluxProvider flux={flux}>
			<Chat room={name} />
		</FluxProvider>,
	);
	fireEvent.change(await screen.findByLabelText('Message'), { target: { value: '회의실의자' } });
	fireEvent.click(screen.getByRole('button', { name: 'Send' }));
	await screen.findByText(/회의실의자/);
	await waitFor(() => expect(flux.room(name).timeline.getSnapshot().messages[0]!.status).toBe('sent'));
	fireEvent.change(await screen.findByLabelText('Search'), { target: { value: '의자' } });
	expect((await within(await screen.findByRole('list', { name: 'Found' })).findByText('의자')).tagName).toBe('MARK');
	if (!target.fake) return;
	target.fake.restrict(flux.session.getSnapshot().participant!.id, { code: 'muted' });
	await screen.findByText(/You are muted/);
	expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
});

it('a boundary shows something else in place of what cannot be drawn', () => {
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	const { container } = render(
		<Boundary fallback={<p>The comments cannot be shown.</p>}>
			<Comments room="no provider" />
		</Boundary>,
	);
	expect(container.textContent).toBe('The comments cannot be shown.');
	log.mockRestore();
});
