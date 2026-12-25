import { type Flux, FluxProvider, type LocalFile } from '@lesomnus/flux-react-native';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { Chat } from '../../../examples/react-native/src/Chat';
import { Comments } from '../../../examples/react-native/src/Comments';
import { nameOf } from '../../../examples/react-native/src/ui';
import { setup } from './harness.ts';

const t = setup();
const show = (flux: Flux, room: string, pick: () => Promise<LocalFile[]> = async () => []) =>
	render(
		<FluxProvider flux={flux}>
			<Chat room={room} pickers={{ File: pick }} />
		</FluxProvider>,
	);
const say = async (label: string, text: string, button: string) => {
	await fireEvent.changeText(await screen.findByLabelText(label), text);
	await fireEvent.press(screen.getByLabelText(button));
};

it('chat: writes, reacts, deletes', async () => {
	const { flux } = t.client();
	const { flux: other } = t.client();
	const name = freshRoom();
	await other.room(name).send('welcome');
	await show(flux, name);
	await screen.findByText('welcome');
	await say('Message', 'hello', 'Send');
	await screen.findByText('hello');
	await until(() => flux.room(name).timeline.getSnapshot().messages.every((m) => m.status === 'sent'));
	const [mine] = await screen.findAllByLabelText('👍 0');
	await fireEvent.press(mine!);
	await screen.findByLabelText('👍 1');
	await fireEvent.press(screen.getByLabelText('Delete'));
	await screen.findByText('removed');
	await fireEvent.press(screen.getByLabelText('Report'));
	await screen.findByLabelText('Reported');
});

it('chat: votes in a poll, and says who is no person', async () => {
	const { flux } = t.client({ board: 'rich' });
	const { flux: other } = t.client({ board: 'rich' });
	const name = freshRoom();
	const asked = await other.room(name).send({ body: 'Lunch?', poll: { options: ['yes', 'no'] } });
	await show(flux, name);
	await fireEvent.press(await screen.findByLabelText('yes (0)'));
	await screen.findByLabelText('yes (1)');
	await screen.findByText('1 voted');
	await until(() => flux.room(name).timeline.getSnapshot().messages[0]?.myVote);
	await other.room(name).closePoll(asked);
	await screen.findByText('1 voted, closed');
	expect(nameOf({ id: 'system:bot', kind: 'system', name: 'Anna' })).toBe('Anna (automated)');
});

it('chat: mentions whoever is suggested, and marks a mention', async () => {
	const { flux } = t.client();
	const { flux: anna } = t.client({ userToken: t.target.userToken('anna', { name: 'Anna' }) });
	const name = freshRoom();
	await anna.room(name).send('hi');
	await show(flux, name);
	await screen.findByText('Anna');
	await fireEvent.changeText(await screen.findByLabelText('Message'), 'hello @an');
	await fireEvent.press(await screen.findByLabelText('@Anna'));
	expect(screen.getByLabelText('Message').props['value']).toBe('hello @Anna ');
	await fireEvent.press(screen.getByLabelText('Send'));
	await until(() => flux.room(name).timeline.getSnapshot().messages.at(-1)?.status === 'sent');
	expect((await anna.mentions()).mentions.map((m) => m.event.body)).toEqual(['hello @Anna ']);
});

it('chat: attaches a file, and says why one is not taken', async () => {
	const { flux } = t.client({ board: t.target.files });
	const name = freshRoom();
	const uri = 'data:text/plain,hello';
	const files = [{ uri, name: 'a.txt', type: 'text/plain', size: 5 }, { uri, name: 'b.zip', type: 'application/zip', size: 5 }];
	await flux.open();
	await show(flux, name, async () => files);
	await fireEvent.press(await screen.findByLabelText('File'));
	await screen.findByText('a.txt ✓');
	await screen.findByText('b.zip Files of this kind are not taken.');
	await fireEvent.press(screen.getByLabelText('Remove b.zip'));
	await fireEvent.press(screen.getByLabelText('Send'));
	await until(() => flux.room(name).timeline.getSnapshot().messages[0]?.status === 'sent');
	await waitFor(() => expect(screen.getByRole('link').props.children).toBe('a.txt'));
});

it('chat: a message that waits, a failure, a mute, being offline', async () => {
	const held = t.client({ board: t.target.held });
	const a = await show(held.flux, freshRoom());
	await say('Message', 'please', 'Send');
	await screen.findByText('waiting for review');
	await fireEvent.press(screen.getByLabelText('Withdraw'));
	await waitFor(() => expect(screen.queryByText('waiting for review')).toBeNull());
	await a.unmount();

	const { flux, net, netInfo } = t.client({ board: t.target.strict, sendAttempts: 1 });
	const name = freshRoom();
	await show(flux, name);
	await say('Message', 'http://a.test http://b.test http://c.test', 'Send');
	expect((await screen.findAllByText('That has too many links.')).length).toBeGreaterThan(0);
	await fireEvent.press(await screen.findByLabelText('Discard'));

	if (t.target.fake) {
		t.target.fake.restrict(flux.session.getSnapshot().participant!.id, { code: 'muted' });
		await screen.findByText(/You are muted/);
	}

	net.refuseSockets = true;
	netInfo.go('none');
	await screen.findByText('You are offline.');
});

it('chat and comments: draw the markup of the board', async () => {
	const { flux } = t.client({ board: 'rich' });
	const { flux: ada } = t.client({ board: 'rich', userToken: t.target.userToken('ada', { name: 'Ada' }) });
	const name = freshRoom();
	const { sender } = await ada.room(name).send('hi');
	await ada.room(name).send(`**loud** <@${sender!.id}>`);
	const chat = await show(flux, name);
	expect(StyleSheet.flatten((await screen.findByText('loud')).props['style'])).toMatchObject({ fontWeight: 'bold' });
	await screen.findByText('@Ada');
	await chat.unmount();
	await render(
		<FluxProvider flux={flux}>
			<Comments room={name} />
		</FluxProvider>,
	);
	expect(StyleSheet.flatten((await screen.findByText('loud')).props['style'])).toMatchObject({ fontWeight: 'bold' });
	await screen.findByText('@Ada');
});

it('comments: writes, replies', async () => {
	const { flux } = t.client({ board: t.target.comments, publicRead: true });
	await render(
		<FluxProvider flux={flux}>
			<Comments room={freshRoom()} />
		</FluxProvider>,
	);
	await screen.findByText('No comments yet.');
	await say('Comment', 'first', 'Post comment');
	await screen.findByText('first');
	await fireEvent.press(await screen.findByLabelText('0 replies'));
	await say('Reply', 'second', 'Post reply');
	await screen.findByText('second');
	expect(within(await screen.findByLabelText('1 replies')).getByText('1 replies')).toBeTruthy();
	expect(flux.connection.getSnapshot().status).toBe('idle');
});
