import { create } from '@bufbuild/protobuf';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BillingFeaturesSchema, BillingStatementSchema, BillingUseSchema } from '../gen/app/billing_pb.js';
import { Anonymity, FeaturesSchema, OriginsSchema, RetentionSchema, Who } from '../gen/app/board_pb.js';
import { uuid } from '../src/api/ids.ts';
import { Start } from '../src/start.tsx';
import { acme, ann, type As, blog, type Fakes, fakes, message, room } from './fakes.ts';

function open(path: string, as: As = 'admin', change: (f: Fakes) => void = () => {}) {
	const f = fakes(as);
	change(f);
	vi.stubGlobal('fetch', f.fetch);
	window.history.replaceState(null, '', path);
	render(<Start transport={f.transport} />);
	return { f, user: userEvent.setup() };
}

const dialog = () => within(screen.getByRole('dialog'));
const link = (name: string) => screen.queryByRole('link', { name });

beforeEach(() => {
	sessionStorage.clear();
	localStorage.clear();
});

describe('what is shown to whom', () => {
	it('an administrator has the pages of their tenant', async () => {
		open('/');
		await screen.findByRole('heading', { name: 'Boards' });
		expect(window.location.pathname).toBe('/boards');
		for (const name of ['Keys', 'Participants', 'Bans and mutes', 'Roles', 'Usage', 'Staff log', 'New board']) expect(link(name)).toBeTruthy();
		expect(link('Tenants')).toBeNull();
	});
	it('a moderator has no keys, no log and no settings', async () => {
		open(`/boards/${blog}`, 'moderator');
		await screen.findByRole('heading', { name: /The blog/ });
		for (const name of ['Keys', 'Staff log', 'Settings']) expect(link(name)).toBeNull();
		for (const name of ['Rooms', 'Participants', 'Bans and mutes']) expect(link(name)).toBeTruthy();
	});
	it('a moderator who types the address of a page not theirs is told so', async () => {
		open('/keys', 'moderator');
		await screen.findByText('There is no such page');
	});
	it('a moderator closes a room but does not delete it or change its rule', async () => {
		open(`/boards/${blog}/room?name=post-1`, 'moderator');
		await screen.findByRole('button', { name: 'Close…' });
		expect(screen.queryByRole('button', { name: 'Delete…' })).toBeNull();
		expect(screen.queryByText('Settings of this room alone')).toBeNull();
	});
});

describe('boards', () => {
	it('makes one and shows how to embed it', async () => {
		const { f, user } = open('/boards/new');
		await user.click(await screen.findByRole('button', { name: 'Create the board' }));
		expect(screen.getByLabelText('Alias').getAttribute('aria-invalid')).toBe('true');
		expect(f.did).toEqual([]);

		await user.type(screen.getByLabelText('Alias'), 'lounge');
		await user.click(screen.getByLabelText('Chat'));
		expect((screen.getByLabelText('Show who is typing') as HTMLInputElement).checked).toBe(true);
		await user.type(screen.getByLabelText('Age'), '30');
		await user.click(screen.getByRole('button', { name: 'Create the board' }));

		await screen.findByRole('heading', { name: /lounge/ });
		expect(f.did[0]).toMatchObject(['add', { alias: 'lounge', preset: 2, retention: { maxAgeSeconds: 2_592_000 }, features: { typing: true, presence: true } }]);
		const id = window.location.pathname.split('/').at(-1);
		expect(screen.getByText(/<flux-chat/).textContent).toContain(`board="${id}"`);
		await user.click(screen.getByRole('button', { name: 'React' }));
		expect(screen.getByText(/useTimeline\(room\)/).textContent).toContain(`board: '${id}'`);
		expect(screen.getByText(/about 30 days/)).toBeTruthy();
		expect(screen.getByText(/A room can hold more than this for a while/)).toBeTruthy();
	});
	it('shows what the server refused, by its code', async () => {
		const { user } = open('/boards/new');
		await user.type(await screen.findByLabelText('Alias'), 'blog');
		await user.click(screen.getByRole('button', { name: 'Create the board' }));
		const alert = await screen.findByRole('alert');
		expect(alert.textContent).toContain('that alias is taken');
		expect(alert.textContent).toContain('already_exists');
	});
	it('saves what was changed, and says when somebody else was first', async () => {
		const { f, user } = open(`/boards/${blog}/settings`);
		await user.click(await screen.findByLabelText('Public reading'));
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await screen.findByText('Saved.');
		expect(f.did[0]).toMatchObject(['update', { publicRead: false }]);
		expect(Object.hasOwn(f.did[0]?.[1] as object, 'alias')).toBe(false);

		if (f.boards[0]?.dateUpdated) f.boards[0] = { ...f.boards[0], dateUpdated: { ...f.boards[0].dateUpdated, seconds: 1n } };
		await user.click(screen.getByLabelText('Public reading'));
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await screen.findByText('Somebody else changed this');
		expect(screen.getByRole('button', { name: 'Load again' })).toBeTruthy();
	});
	it('has notifications, which are sent only when they are on', async () => {
		const { f, user } = open(`/boards/${blog}/settings`);
		await user.click(await screen.findByLabelText('Tell people of what they miss'));
		await screen.findByText(/FLUX_PUSH_CONTACT/);
		const wait = screen.getByLabelText('Wait for more messages');
		await user.clear(wait);
		await user.type(wait, '61');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		expect(f.did).toEqual([]);
		await screen.findByText('A whole number, an hour at most');
		await user.clear(wait);
		await user.type(wait, '5');
		await user.click(screen.getByLabelText('Mentions and replies'));
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await screen.findByText('Saved.');
		expect(f.did[0]?.[1]).toMatchObject({ features: { notifications: true }, notifications: { level: 2, windowSeconds: 300, pauseSeconds: 600, daily: 20, snippet: false } });
	});
	it('says that conversations are not encrypted, and what staff read', async () => {
		const { f, user } = open(`/boards/${blog}/settings`);
		const from = within(await screen.findByRole('group', { name: 'Who may begin a conversation' }));
		expect(screen.queryByText('Conversations are not end-to-end encrypted')).toBeNull();
		await user.click(from.getByLabelText('Users who share a room for members'));
		await screen.findByText('Conversations are not end-to-end encrypted');
		expect((screen.getByLabelText('Only what was reported') as HTMLInputElement).checked).toBe(true);
		await user.click(within(screen.getByRole('group', { name: 'Who gets to read a room' })).getByLabelText('Members only'));
		await screen.findByText(/All rooms that do not say “open” themselves close/);
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await screen.findByText('Saved.');
		expect(f.did[0]?.[1]).toMatchObject({ memberRooms: { access: 2, create: 1, max: 20 }, direct: { from: 3, anonymous: false, maxPeople: 8, staff: 1 } });
	});
	it('has whether a room tells who is in it, which brings the count', async () => {
		const { f, user } = open(`/boards/${blog}/settings`);
		const list = within(await screen.findByRole('group', { name: 'Who is here' }));
		const count = screen.getByLabelText('Show how many are in a room') as HTMLInputElement;
		expect((list.getByLabelText('Not shown') as HTMLInputElement).checked).toBe(true);
		expect([count.checked, count.disabled]).toEqual([false, false]);
		await user.click(list.getByLabelText('Shown, and nobody can hide'));
		expect([count.checked, count.disabled]).toEqual([true, true]);
		await screen.findByText(/anybody on the internet can see who is in a room/);
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await screen.findByText('Saved.');
		expect(f.did[0]?.[1]).toMatchObject({ presenceList: 3 });
	});
	it('says who gets to see the ids of users, louder where reading is public', async () => {
		const { f, user } = open(`/boards/${blog}/settings`);
		await user.click(await screen.findByLabelText('Show your users’ ids to readers'));
		await screen.findByText('Anybody on the internet can collect these ids');
		await user.click(screen.getByLabelText('Public reading'));
		await screen.findByText('Everybody who reads the board sees these ids');
		expect(screen.queryByText('Anybody on the internet can collect these ids')).toBeNull();
		const pin = within(screen.getByRole('group', { name: 'Who may pin' }));
		expect((pin.getByLabelText('Writers and moderators') as HTMLInputElement).checked).toBe(true);
		await user.click(pin.getByLabelText('Moderators only'));
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await screen.findByText('Saved.');
		expect(f.did[0]?.[1]).toMatchObject({ userIds: true, publicRead: false, pin: 2 });
		await user.click(screen.getByRole('link', { name: 'Overview' }));
		await screen.findByText('Moderators only');
		await screen.findByText('Shown to everybody who reads');
	});
	it('says what previews and votes of anyone mean', async () => {
		const { f, user } = open(`/boards/${blog}/settings`);
		expect(((await screen.findByLabelText(/^Markdown \(default\)/)) as HTMLInputElement).checked).toBe(true);
		await user.selectOptions(await screen.findByLabelText('Previews of links'), '3');
		await screen.findByText('flux opens the linked pages');
		await screen.findByText('Linked sites learn who reads');
		await user.click(screen.getByLabelText('Through flux'));
		expect(screen.queryByText('Linked sites learn who reads')).toBeNull();
		await user.click(within(screen.getByRole('group', { name: 'Who may make polls' })).getByLabelText('Anyone'));
		await user.click(within(screen.getByRole('group', { name: 'Who may vote' })).getByLabelText('Anyone'));
		await screen.findByText(/vote as often as they like/);
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await screen.findByText('Saved.');
		expect(f.did[0]?.[1]).toMatchObject({ content: { format: 2, previews: 3, previewImages: 2, polls: 2, vote: Who.ANYONE, reactions: [] } });
	});
	it('is deleted only by its name', async () => {
		const { f, user } = open(`/boards/${blog}/settings`);
		await user.click(await screen.findByRole('button', { name: 'Delete the board…' }));
		const act = dialog().getByRole('button', { name: 'Delete the board' }) as HTMLButtonElement;
		expect(act.disabled).toBe(true);
		await user.type(dialog().getByRole('textbox'), 'blog');
		await user.click(act);
		await screen.findByText('No boards yet');
		expect(f.boards).toEqual([]);
	});
});

describe('keys', () => {
	it('shows a secret once', async () => {
		const { user } = open('/keys');
		await user.click(await screen.findByRole('button', { name: 'New key' }));
		await user.click(dialog().getByLabelText(/HS256/));
		await user.click(dialog().getByRole('button', { name: 'Make the secret' }));
		expect(await screen.findByDisplayValue('fxs_once')).toBeTruthy();
		await user.click(dialog().getByRole('button', { name: 'Done' }));
		await screen.findByRole('button', { name: 'Revoke' });
		expect(screen.queryByDisplayValue('fxs_once')).toBeNull();
	});
	it('is for the boards that are chosen, or for all', async () => {
		const { f, user } = open('/keys');
		const make = async (choose: boolean) => {
			await user.click(await screen.findByRole('button', { name: 'New key' }));
			await user.click(dialog().getByLabelText(/HS256/));
			await dialog().findByText(/None is chosen, so the key is for all boards/);
			const boards = within(dialog().getByRole('group', { name: 'Boards' }));
			if (choose) {
				await user.click(boards.getAllByRole('checkbox')[0] as HTMLElement);
				await dialog().findByText(/for the board chosen here and no other/);
			}
			await user.click(dialog().getByRole('button', { name: 'Make the secret' }));
			await user.click(await dialog().findByRole('button', { name: 'Done' }));
		};
		await make(false);
		await screen.findByRole('cell', { name: 'All boards' });
		await make(true);
		expect(f.did).toMatchObject([['issue', { boards: [] }], ['issue', { boards: [blog] }]]);
		const name = f.boards[0]?.name || f.boards[0]?.alias;
		await screen.findByRole('cell', { name });
	});
	it('does not send a private key', async () => {
		const { f, user } = open('/keys');
		await user.click(await screen.findByRole('button', { name: 'New key' }));
		await user.type(dialog().getByLabelText('Public key'), '-----BEGIN PRIVATE KEY-----');
		await user.click(dialog().getByRole('button', { name: 'Add the key' }));
		expect(await dialog().findByText(/That is the private key/)).toBeTruthy();
		expect(f.did).toEqual([]);
	});
});

describe('rooms', () => {
	it('are listed, and one is made an announcement room at once', async () => {
		const { f, user } = open(`/boards/${blog}/rooms`);
		await user.click(await screen.findByRole('link', { name: 'post-1' }));
		await user.click(await screen.findByRole('button', { name: 'Make it an announcement room' }));
		await screen.findByRole('button', { name: 'Follow the board again' });
		expect(f.asked).toContain(`PATCH /boards/${blog}/rooms/post-1 {"write":"writers","react":"anyone"}`);
		expect(screen.getAllByText('Writers only').length).toBeTruthy();
	});
	it('are found by a name with a slash in it', async () => {
		open(`/boards/${blog}/room?name=news%2F2027`);
		await screen.findByRole('heading', { name: /news\/2027/ });
	});
	it('are set up before anybody writes', async () => {
		const { f, user } = open(`/boards/${blog}/rooms`);
		await user.click(await screen.findByRole('button', { name: 'Set up a room' }));
		await user.type(dialog().getByLabelText('Name'), 'notice');
		await user.click(dialog().getByRole('button', { name: 'Set up the room' }));
		await screen.findByRole('heading', { name: /notice/ });
		expect(f.rooms.at(-1)).toMatchObject({ room: 'notice', write: 'writers' });
	});
	it('are deleted only by their name', async () => {
		const { f, user } = open(`/boards/${blog}/room?name=post-1`);
		await user.click(await screen.findByRole('button', { name: 'Delete…' }));
		await user.type(dialog().getByRole('textbox'), 'post-1');
		await user.click(dialog().getByRole('button', { name: 'Delete the room' }));
		await screen.findByRole('link', { name: 'news/2027' });
		expect(f.rooms.map((r) => r.room)).toEqual(['news/2027']);
	});
});

describe('richer messages', () => {
	const at = `/boards/${blog}/room?name=post-1`;
	it('show polls and links, which staff can end and take off', async () => {
		const { f, user } = open(at, 'moderator', (f) => {
			f.events.push(
				message(3, 'Lunch?', { poll: { options: ['noodles', 'rice'], multiple: false, named: false, results: 'closed', closes_at: null, closed: false, votes: [3, 1], voters: 4 } }),
				message(4, 'https://x.test', { previews: [{ url: 'https://x.test', title: 'A page', image: { url: 'https://x.test/spy.png' } }] }),
				message(5, '', { type: 'm.vote', body: null, sender: { id: 'voter', kind: 'anon', name: 'voter' }, options: [1] }),
				message(6, 'Ann joined', { sender: { id: 'system:bot', kind: 'system', name: 'Greeter' } }),
			);
		});
		const row = async (text: string) => within((await screen.findByText(text)).closest('.event') as HTMLElement);
		expect((await row('noodles')).getByText(/4 people have voted/)).toBeTruthy();
		await user.click((await row('noodles')).getByRole('button', { name: 'Close the poll' }));
		await user.click(dialog().getByRole('button', { name: 'Close the poll' }));
		await (await row('noodles')).findByText(/The poll is closed/);
		expect(document.querySelector('img')).toBeNull();
		await user.click((await row('A page')).getByRole('button', { name: 'Remove previews' }));
		await user.click(dialog().getByRole('button', { name: 'Remove previews' }));
		await screen.findByText('The previews are removed.');
		expect(f.asked.filter((v) => /close_poll|remove_previews/.test(v))).toHaveLength(2);
		// Nobody to ban, and no page of theirs.
		for (const text of ['Voted for option 2', 'Ann joined']) {
			expect((await row(text)).queryByRole('button', { name: 'Ban' })).toBeNull();
			expect((await row(text)).queryByRole('link')).toBeNull();
		}
		expect((await row('Ann joined')).getByText('Greeter')).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'Write as the site…' })).toBeNull();
	});
	it('are written as the site by administrators', async () => {
		const { f, user } = open(at);
		await user.click(await screen.findByRole('button', { name: 'Write as the site…' }));
		await user.click(dialog().getByRole('button', { name: 'Send' }));
		await dialog().findByText('Write something');
		await user.type(dialog().getByLabelText('Message'), 'We are closed today');
		await user.type(dialog().getByLabelText('Name of the sender'), 'Shop news');
		await user.click(dialog().getByRole('button', { name: 'Send' }));
		await screen.findByText('We are closed today');
		expect(f.did).toEqual([['post', { id: expect.any(String), body: 'We are closed today', as: { name: 'Shop news' } }]]);
	});
});

describe('rooms for members', () => {
	it('are closed, named and filled by administrators', async () => {
		const { f, user } = open(`/boards/${blog}/room?name=post-1`);
		await user.type(await screen.findByLabelText('Name to show'), 'Plans');
		await user.selectOptions(screen.getByLabelText('Who may read'), 'Members only');
		await user.selectOptions(screen.getByLabelText('New members read'), 'From when they joined');
		await user.click(screen.getByRole('button', { name: 'Save access and name' }));
		await screen.findByRole('heading', { name: /Plans/ });
		expect(f.asked).toContain(`PATCH /boards/${blog}/rooms/post-1 ${JSON.stringify({ access: 'members', history: 'since_join', title: 'Plans' })}`);

		await user.click(await screen.findByRole('button', { name: 'Add members…' }));
		await user.click(dialog().getByRole('button', { name: 'Add' }));
		expect(f.asked.filter((v) => v.startsWith('POST'))).toEqual([]);
		await user.type(dialog().getByLabelText('Who'), `42{enter}user:7{enter} ${ann} {enter}42`);
		await user.click(dialog().getByLabelText('As owners'));
		await user.click(dialog().getByRole('button', { name: 'Add' }));
		await screen.findByText('Added: 3');
		expect(f.asked).toContain(`POST /boards/${blog}/rooms/post-1/members ${JSON.stringify({ add: ['user:42', 'user:7', ann], role: 'owner' })}`);
		await user.click(within(await screen.findByRole('row', { name: new RegExp(ann) })).getByRole('button', { name: 'Take out' }));
		await screen.findByText('Not a member any more.');
		expect(f.asked).toContain(`POST /boards/${blog}/rooms/post-1/members ${JSON.stringify({ remove: [ann] })}`);
	});
	it('show moderators who is in them, and nothing to change', async () => {
		open(`/boards/${blog}/room?name=crew`, 'moderator', (f) => {
			f.rooms.push(room('crew', { access: 'members' }));
			f.members = [{ id: ann, kind: 'user', name: 'Ann', role: 'owner', joined_at: '2026-12-25T00:00:00Z' }];
		});
		await screen.findByRole('row', { name: /Ann.*Owner/ });
		for (const name of ['Add members…', 'Take out']) expect(screen.queryByRole('button', { name })).toBeNull();
		expect(screen.queryByLabelText('Name to show')).toBeNull();
	});
	it('that are conversations are read only when asked, and only what was reported', async () => {
		const { f, user } = open(`/boards/${blog}/room?name=~dm-x&view=log`, 'admin', (f) => {
			f.rooms.push(room('~dm-x', { access: 'members', history: 'since_join', direct: 2 }));
			f.members = [{ id: ann, kind: 'user', name: 'Ann', role: 'member', joined_at: '2026-12-25T00:00:00Z' }];
			f.events = [message(1, 'Hello'), message(2, 'You are rude'), message(3, '', { type: 'm.reaction', body: null, key: '👎' })];
			f.onlyReported = true;
		});
		await screen.findByText('Conversation of 2');
		await screen.findByRole('row', { name: /Ann/ });
		for (const name of ['Add members…', 'Take out']) expect(screen.queryByRole('button', { name })).toBeNull();
		const looks = () => f.asked.filter((v) => /\/events/.test(v));
		expect(looks()).toEqual([]);
		await user.click(screen.getByRole('button', { name: 'Show what was reported' }));
		await screen.findByText(/The rest of the conversation is not shown/);
		// A read that names a place is not in the staff log, so this one names none.
		expect(looks()).toEqual([`GET /boards/${blog}/rooms/~dm-x/events?view=messages`]);
		expect([...document.querySelectorAll('.event .body')].map((e) => e.textContent)).toEqual(['You are rude', 'Hello']);
		expect(screen.queryByRole('button', { name: 'All events' })).toBeNull();
	});
});

describe('emoji', () => {
	const png = (name: string, size = 100, type = 'image/png') => new File([new Uint8Array(size)], name, { type });
	it('are added to a board under the name of the file, and deleted', async () => {
		const { f, user } = open(`/boards/${blog}/emoji`);
		await user.upload(await screen.findByLabelText('Image'), png('Party Parrot.png', 300 * 1024));
		await screen.findByText('Larger than 256 KiB');
		await user.upload(screen.getByLabelText('Image'), png('other.png'));
		await user.click(screen.getByRole('button', { name: 'Add' }));
		await screen.findByText(':party_parrot:');
		expect(f.asked).toContain(`PUT /boards/${blog}/emoji/party_parrot`);
		await user.click(screen.getByRole('button', { name: 'Delete :party_parrot:' }));
		await user.click(dialog().getByRole('button', { name: 'Delete' }));
		await screen.findByText('The emoji is deleted.');
		expect(f.emoji).toEqual([]);
	});
	it('of all boards have their pictures from one of them', async () => {
		const { f, user } = open('/boards', 'moderator');
		await user.click(await screen.findByRole('link', { name: 'Emoji' }));
		await user.upload(await screen.findByLabelText('Image'), png('party.png'));
		await user.click(screen.getByRole('button', { name: 'Add' }));
		await screen.findByText(':party:');
		expect(document.querySelector('img.emoji')?.getAttribute('src')).toBe('https://msg.test/emoji/party');
		expect(f.asked).toContain(`PUT /tenants/${acme}/emoji/party`);
	});
});

describe('moderation', () => {
	it('removes a message', async () => {
		const { f, user } = open(`/boards/${blog}/room?name=post-1`, 'moderator');
		const row = (await screen.findByText('Buy my pills')).closest('li') as HTMLElement;
		await user.click(within(row).getByRole('button', { name: 'Remove' }));
		await user.type(dialog().getByLabelText('Reason'), 'spam');
		await user.click(dialog().getByRole('button', { name: 'Remove' }));
		await waitFor(() => expect(screen.queryByText('Buy my pills')).toBeNull());
		expect(f.asked.some((a) => a.endsWith('/redact {"reason":"spam"}'))).toBe(true);
	});
	it('mutes who wrote it, in that room, for a day', async () => {
		const { f, user } = open(`/boards/${blog}/room?name=post-1`);
		const row = (await screen.findByText('Buy my pills')).closest('li') as HTMLElement;
		await user.click(within(row).getByRole('button', { name: 'Mute' }));
		await user.selectOptions(dialog().getByLabelText('For how long'), '1 day');
		await user.click(dialog().getByRole('button', { name: 'Mute' }));
		await waitFor(() => expect(f.bans).toHaveLength(1));
		expect(f.bans[0]).toMatchObject({ participant: ann, kind: 'mute', board: blog, room: 'post-1' });
		expect(Date.parse(f.bans[0]?.expires_at ?? '') - Date.now()).toBeGreaterThan(86_000_000);
	});
	it('bans a user of the site everywhere, and lifts it', async () => {
		const { f, user } = open('/bans');
		await user.click(await screen.findByRole('button', { name: 'Ban or mute…' }));
		await user.click(dialog().getByRole('button', { name: 'Ban' }));
		expect(await dialog().findByText('Say who.')).toBeTruthy();
		await user.type(dialog().getByLabelText('User id'), 'u-42');
		await user.click(dialog().getByRole('button', { name: 'Ban' }));
		await user.click(await screen.findByRole('button', { name: 'Lift' }));
		expect(f.asked).toContain(`POST /tenants/${acme}/bans {"user":"u-42","kind":"ban"}`);
		await screen.findByText('Alice');
		await user.click(dialog().getByRole('button', { name: 'Lift the ban' }));
		await screen.findByText('Nobody is banned or muted');
	});
	it('gives a user of the site a role', async () => {
		const { f, user } = open('/roles');
		await user.click(await screen.findByRole('button', { name: 'Give a role…' }));
		await user.type(dialog().getByLabelText('User id'), 'editor');
		await user.selectOptions(dialog().getByLabelText('Board'), 'The blog');
		await user.click(dialog().getByRole('button', { name: 'Give the role' }));
		await screen.findByRole('button', { name: 'Take away' });
		expect(f.asked).toContain(`POST /tenants/${acme}/grants {"user":"editor","role":"writer","board":"${blog}"}`);
	});
	it('shows a participant with what they wrote', async () => {
		open(`/participants/${ann}`);
		await screen.findByRole('heading', { name: 'spammer' });
		await screen.findByText('Buy my pills');
		expect(screen.getByRole('link', { name: 'The blog / post-1' }).getAttribute('href')).toBe(`/boards/${blog}/room?name=post-1`);
	});
});

describe('usage', () => {
	it('is charted, and is there as a table', async () => {
		const { user } = open('/usage?days=7');
		await screen.findByRole('img', { name: /Events a day: 7 days, the highest 4/ });
		await user.click(screen.getAllByRole('button', { name: 'Show table' })[0] as HTMLElement);
		expect(within(screen.getByRole('region', { name: 'Events a day, as a table' })).getAllByRole('row')).toHaveLength(8);
	});
});

describe('an import', () => {
	const line = (room: string, id: string) => JSON.stringify({ kind: 'event', board: blog, room, event: { id, type: 'm.message', ts: '2019-05-01T10:00:00Z', sender: { kind: 'anon', id: 'x' }, body: 'hi' } });
	it('takes one room of a file into a room, and says what came of it', async () => {
		const { f, user } = open(`/boards/${blog}/rooms`, 'admin', (f) => {
			if (f.boards[0]) f.boards[0].retention = create(RetentionSchema, { maxAgeSeconds: 86_400 });
		});
		await user.click(await screen.findByRole('link', { name: 'Import' }));
		await screen.findByText('This board keeps messages for 1 day');
		await user.type(screen.getByLabelText('Room'), 'post-1');
		await user.tab();
		await screen.findByText(/already has a history/);
		await user.click(screen.getByRole('button', { name: 'Import into the room' }));
		await screen.findByText('Choose a file');
		await user.upload(screen.getByLabelText('File'), new File([[line('a', '1'), line('b', '2'), line('b', '3')].join('\n')], 'x.ndjson'));
		await user.selectOptions(await screen.findByLabelText('Room in the file'), 'b: 2 events');
		await user.click(screen.getByRole('button', { name: 'Import into the room' }));
		await screen.findByRole('heading', { name: 'The import is done' });
		expect(f.asked).toContain(`POST /boards/${blog}/rooms/post-1/import 2 lines`);
		await screen.findByText(/gone within minutes/);
		expect(screen.getByRole('link', { name: 'Open the room post-1' })).toBeTruthy();
	});
	it('is told that a file is another system’s', async () => {
		const { user } = open(`/boards/${blog}/import`);
		await user.upload(await screen.findByLabelText('File'), new File(['<?xml version="1.0"?>'], 'disqus.ndjson'));
		await screen.findByText(/^Line 1 is not what an export has/);
	});
	it('is not for moderators', async () => {
		open(`/boards/${blog}/import`, 'moderator');
		await screen.findByText('There is no such page');
	});
});

describe('analytics', () => {
	it('are charted, with tables, and a room leads to its page', async () => {
		const { user } = open('/analytics?days=7');
		await screen.findByRole('img', { name: /Messages a day: 7 days, the highest 50/ });
		expect(screen.getByText('60% by anonymous visitors')).toBeTruthy();
		expect(screen.getByRole('img', { name: /the most 50 in one hour/ })).toBeTruthy();
		const people = screen.getByRole('figure', { name: 'People who wrote a day' });
		await user.click(within(people).getByRole('button', { name: 'Show table' }));
		expect(within(people).getAllByRole('row').at(-1)?.textContent).toMatch(/311$/);
		expect(within(screen.getByRole('table', { name: 'Messages that waited for approval' })).getByRole('row', { name: /Approved/ }).textContent).toContain('75%');
		expect((await screen.findByRole('link', { name: '=cmd()' })).getAttribute('href')).toBe(`/boards/${blog}/room?name=%3Dcmd()`);
		expect((await screen.findByRole('link', { name: 'Ann' })).getAttribute('href')).toBe(`/participants/${ann}`);
	});
	it('are saved as they are shown', async () => {
		const saved: Blob[] = [];
		URL.createObjectURL = (v) => (saved.push(v as Blob), 'blob:x');
		URL.revokeObjectURL = () => {};
		const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
		const { user } = open(`/boards/${blog}/analytics?days=7`);
		await user.click(await screen.findByRole('button', { name: 'Save as CSV: By day' }));
		await user.click(await screen.findByRole('button', { name: 'Save as CSV: Busiest rooms' }));
		click.mockRestore();
		const [days, rooms] = await Promise.all(saved.map((v) => v.text()));
		expect(days?.split('\r\n')).toHaveLength(9);
		expect(days).toContain('day,messages,anonymous_messages,');
		expect(rooms).toContain(`${blog},'=cmd(),40,2`);
	});
	it('say when nothing was counted yet', async () => {
		open('/analytics', 'moderator', (f) => {
			f.counted = null;
		});
		await screen.findByText(/^Nothing is counted yet/);
	});
	it('rank the tenants for the operator, and for nobody else', async () => {
		open('/activity', 'operator');
		const row = await screen.findByRole('row', { name: /1,234/ });
		expect((await within(row).findByRole('link', { name: 'Acme' })).getAttribute('href')).toBe(`/tenants/${acme}/analytics`);
		cleanup();
		open('/activity');
		await screen.findByText('There is no such page');
	});
});

describe('the operator', () => {
	it('sees the tenants and opens one', async () => {
		const { user } = open('/', 'operator');
		await user.click(await within(await screen.findByRole('region', { name: 'Tenants' })).findByRole('link', { name: 'Acme' }));
		await screen.findByRole('button', { name: 'Close…' });
		expect(window.location.pathname).toBe(`/tenants/${acme}`);
		await user.click(within(screen.getByRole('navigation', { name: 'Acme' })).getByRole('link', { name: 'Boards' }));
		expect((await screen.findByRole('link', { name: 'The blog' })).getAttribute('href')).toBe(`/tenants/${acme}/boards/${blog}`);
	});
	it('closes a tenant and opens it again', async () => {
		const { f, user } = open(`/tenants/${acme}`, 'operator');
		await user.click(await screen.findByRole('button', { name: 'Close…' }));
		await user.type(dialog().getByRole('textbox'), 'acme');
		await user.click(dialog().getByRole('button', { name: 'Close the tenant' }));
		await user.click(await screen.findByRole('button', { name: 'Reopen…' }));
		await user.click(dialog().getByRole('button', { name: 'Reopen the tenant' }));
		await screen.findByRole('button', { name: 'Close…' });
		expect(f.did.map(([what]) => what)).toEqual(['close']);
	});
	it('replaces the anonymous secret only after reading what that does', async () => {
		const { f, user } = open(`/tenants/${acme}`, 'operator');
		await user.click(await screen.findByRole('button', { name: 'Replace the secret…' }));
		expect(dialog().getByText(/Every anonymous visitor of the tenant becomes somebody else/)).toBeTruthy();
		const act = dialog().getByRole('button', { name: 'Replace the secret' }) as HTMLButtonElement;
		expect(act.disabled).toBe(true);
		await user.type(dialog().getByRole('textbox'), 'acme');
		await user.click(act);
		await waitFor(() => expect(f.did.map(([what]) => what)).toEqual(['rotate']));
	});
	it('sees the process', async () => {
		open('/deployment', 'operator');
		await screen.findByText('Within this process alone');
	});
});

describe('the pass', () => {
	it('is asked for again when the message server refuses one', async () => {
		const { f, user } = open(`/boards/${blog}/rooms`);
		await screen.findByRole('link', { name: 'post-1' });
		f.passes = ['fxp_2'];
		await user.click(screen.getByRole('button', { name: 'Name' }));
		await screen.findByRole('link', { name: 'post-1' });
		expect(screen.queryByRole('alert')).toBeNull();
	});
});

it('says so when there is no message server', async () => {
	open('/bans', 'admin', (f) => {
		const real = f.fetch;
		f.fetch = async (url, init) => (String(url) === '/console.json' ? new Response('{"messageServer":"","roster":"","signIn":true}', { headers: { 'content-type': 'application/json' } }) : real(url, init));
	});
	await screen.findByText('No message server');
	expect(link('Participants')).toBeNull();
});

describe('review', () => {
	const held = (id: number, body: string, cause: 'policy' | 'links' | 'filter' = 'policy') => ({ id, board: blog, room: 'post-1', cause, event: message(id, body, { held: true, seq: 0 }) });

	it('approves some at once and rejects one with a reason, saying why each waits', async () => {
		const { f, user } = open('/held', 'moderator', (f) => {
			f.held = [held(11, 'Hello'), held(12, 'See https://x.test', 'links'), held(13, 'Rude word', 'filter')];
		});
		await screen.findByText('Hello');
		for (const why of ['Held by the settings', 'Has a link', 'Has a blocked word']) expect(within(document.querySelector('ol.events') as HTMLElement).getByText(why)).toBeTruthy();
		expect(within(screen.getByRole('navigation')).getByTitle('3 to look at').textContent).toBe('3');

		const picks = screen.getAllByRole('checkbox', { name: /Select the message/ });
		await user.click(picks[0] as HTMLElement);
		await user.click(picks[1] as HTMLElement);
		await user.click(screen.getByRole('button', { name: 'Approve selected' }));
		await waitFor(() => expect(screen.queryByText('Hello')).toBeNull());
		expect(f.asked).toContain(`POST /tenants/${acme}/held/approve {"ids":[11,12]}`);

		await user.click(screen.getByRole('button', { name: 'Reject' }));
		await user.type(dialog().getByLabelText('Reason'), 'rude');
		await user.click(dialog().getByRole('button', { name: 'Reject' }));
		await screen.findByText('Nothing is waiting');
		expect(f.asked).toContain(`POST /tenants/${acme}/held/reject {"ids":[13],"reason":"rude"}`);
		await waitFor(() => expect(screen.queryByTitle(/to look at/)).toBeNull());
	});
	it('says so when a colleague was faster', async () => {
		const { f, user } = open('/held', 'moderator', (f) => {
			f.held = [held(11, 'Hello')];
		});
		await screen.findByText('Hello');
		f.held = [];
		await user.click(screen.getByRole('button', { name: 'Approve' }));
		await screen.findByText('One message could not be decided on');
		await screen.findByText('Nothing is waiting');
	});
	it('lists reports by message, and dismisses them', async () => {
		const { f, user } = open('/reports', 'moderator', (f) => {
			f.reports = [{ board: blog, room: 'post-1', count: 2, first_at: '2026-12-25T00:00:00Z', last_at: '2026-12-25T00:00:00Z', reports: [{ participant: ann, name: 'Jo', reason: 'An advert', at: '2026-12-25T00:00:00Z' }, { participant: `${ann}2`, name: null, reason: '', at: '2026-12-25T00:00:00Z' }], event: message(2, 'Buy my pills', { held: true }) }];
		});
		await screen.findByText('Buy my pills');
		for (const said of ['2 reports', 'Hidden by reports', 'An advert', 'No reason given']) expect(screen.getByText(said)).toBeTruthy();
		await user.click(screen.getByRole('button', { name: 'Dismiss…' }));
		dialog().getByText(/shown again/);
		await user.click(dialog().getByRole('button', { name: 'Dismiss the reports' }));
		await screen.findByText('No open reports');
		expect(f.asked.some((a) => a.endsWith('/dismiss {}'))).toBe(true);
	});
	it('keeps a blocklist, and refuses what the server would', async () => {
		const { f, user } = open(`/boards/${blog}/blocklist`, 'moderator');
		const words = await screen.findByLabelText(/one a line/);
		const add = screen.getByRole('button', { name: 'Add to the blocklist' });
		await user.type(words, 'a*b*c*d*e*f');
		await user.click(add);
		screen.getByText(/More than 4/);
		await user.clear(words);
		await user.type(words, '바보\nfree*money\n바보');
		await user.click(screen.getByLabelText('Reject'));
		await user.click(add);
		await screen.findByText('Blocklist (2 of 500)');
		expect(f.asked).toContain(`POST /boards/${blog}/filters {"patterns":["바보","free*money"],"action":"reject"}`);
		await user.selectOptions(screen.getByLabelText('What to do about 바보'), 'Mask');
		await waitFor(() => expect(f.filters.find((v) => v.pattern === '바보')?.action).toBe('mask'));
		await user.click(await screen.findByRole('button', { name: 'Delete free*money' }));
		await screen.findByText('Blocklist (1 of 500)');
	});
	it('has a board moderate, and a room of its own mind', async () => {
		const { f, user } = open(`/boards/${blog}/settings`);
		await user.click(await screen.findByLabelText('Hold anonymous messages'));
		await user.type(screen.getByLabelText('Reports that hide a message'), '3');
		await user.type(screen.getByLabelText('Same text from one participant'), 'twice');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		expect(f.did).toEqual([]);
		await user.clear(screen.getByLabelText('Same text from one participant'));
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() => expect(f.did.length).toBe(1));
		// Empty would make the board unavailable at the message server.
		expect(f.did[0]?.[1]).toMatchObject({ moderation: { mode: 2, reports: 1, hideAfter: 3, maxLinks: 0, repeat: 'off' } });
	});
	it('overrides the moderation of a room, and shows its pins', async () => {
		const { f, user } = open(`/boards/${blog}/room?name=post-1`, 'admin', (f) => {
			f.rooms[0]!.pins = [message(7, 'Read this first')];
		});
		await screen.findByText('Read this first');
		await user.selectOptions(screen.getByLabelText('Moderation'), 'Hold every message');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() => expect(f.asked).toContain(`PATCH /boards/${blog}/rooms/post-1 {"write":null,"react":null,"moderation":"hold_all"}`));
		// What a change answers has no pins, and they are not gone by it.
		await screen.findByText('Saved.');
		expect(screen.getByText('Read this first')).toBeTruthy();
	});
});

describe('webhooks', () => {
	it('adds one, shows its secret once, and sends a test', async () => {
		const { f, user } = open('/webhooks');
		await user.click(await screen.findByRole('button', { name: 'New webhook' }));
		await user.click(dialog().getByRole('button', { name: 'Add the webhook' }));
		dialog().getByText('An address beginning with https://.');
		await user.type(dialog().getByLabelText('URL'), 'https://acme.test/flux');
		await user.click(dialog().getByLabelText('New messages'));
		await user.click(dialog().getByRole('button', { name: 'Add the webhook' }));
		expect((await dialog().findByLabelText('Secret') as HTMLInputElement).value).toBe('whs_once');
		expect(f.asked).toContain(`POST /tenants/${acme}/webhooks {"url":"https://acme.test/flux","kinds":["message.held","report.opened","message.created"]}`);
		await user.click(dialog().getByRole('button', { name: 'Done' }));
		await user.click(await screen.findByRole('link', { name: 'https://acme.test/flux' }));
		await user.click(await screen.findByRole('button', { name: 'Send a test' }));
		await screen.findByText('answered 500');
		await user.click(screen.getByRole('button', { name: 'Turn off' }));
		await screen.findByText(/nothing is sent/);
		screen.getByText(/createHmac\('sha256', secret\)/);
	});
	it('are not a moderator’s', async () => {
		open('/webhooks', 'moderator');
		await screen.findByText('There is no such page');
	});
});

describe('the change history', () => {
	it('says who changed which settings of what', async () => {
		const bytesOf = (v: string) => Uint8Array.from((v.replaceAll('-', '').match(/../g) ?? []).map((x) => Number.parseInt(x, 16)));
		const alice = bytesOf('01a2ab09-0000-8000-8002-000000000001');
		open('/changes', 'admin', (f) => {
			f.audits = [
				{ action: '/flux.BoardService/Update', domain: 7, objectId: bytesOf(blog), actorId: alice, actorTenantId: bytesOf(acme), fields: [10, 20] },
				{ action: 'payday.entitle.apply', domain: 11, objectId: bytesOf(blog), actorId: new Uint8Array(16), actorTenantId: new Uint8Array(16), fields: [] },
				{ action: '/flux.TenantService/Close', domain: 1, objectId: bytesOf(acme), actorId: bytesOf(blog), actorTenantId: bytesOf(blog), fields: [] },
			];
		});
		const row = await screen.findByRole('row', { name: /The blog/ });
		await within(row).findByText('Alice');
		within(row).getByText('Public reading, Moderation');
		screen.getByRole('row', { name: /operator/i });
		screen.getByRole('row', { name: /The system A grant of the plan changed The plan/ });
	});
});

describe('files', () => {
	it('are turned on for a board, with a warning about strangers', async () => {
		const { f, user } = open(`/boards/${blog}/settings`);
		await user.click(await screen.findByLabelText('Let messages carry files'));
		const types = screen.getByLabelText('Allowed types');
		await user.clear(types);
		await user.type(types, '*/png');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		expect(types.getAttribute('aria-invalid')).toBe('true');
		expect(f.did).toEqual([]);

		await user.clear(types);
		await user.type(types, 'image/*');
		const upload = within(screen.getByRole('group', { name: 'Who may upload' }));
		expect(screen.queryByText('Strangers can fill your storage')).toBeNull();
		await user.click(upload.getByLabelText(/^Anyone/));
		expect(screen.getByText('Strangers can fill your storage')).toBeTruthy();
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await screen.findByText('Saved.');
		expect(f.did[0]).toMatchObject(['update', { features: { files: true }, files: { maxBytes: 10n * 2n ** 20n, maxCount: 10, types: ['image/*'], upload: Who.ANYONE } }]);
	});
	it('are listed with a message, and a picture is loaded when asked for', async () => {
		const { user } = open(`/boards/${blog}/room?name=post-1`, 'admin', (f) => {
			f.events[0]!.files = [
				{ id: 'f1', name: 'cat.png', type: 'image/png', size: 2048, url: 'https://msg.test/f1' },
				{ id: 'f2', name: 'old.pdf', type: 'application/pdf', size: 10 },
			];
		});
		expect((await screen.findByRole('link', { name: 'cat.png' })).getAttribute('href')).toBe('https://msg.test/f1');
		expect(link('old.pdf')).toBeNull();
		expect(screen.getByText(/so this one cannot be opened/)).toBeTruthy();
		expect(screen.queryByRole('img', { name: 'cat.png' })).toBeNull();
		await user.click(screen.getByRole('button', { name: 'Show cat.png' }));
		fireEvent.error(screen.getByRole('img', { name: 'cat.png' }));
		await screen.findByText(/cannot be shown on this page/);
	});
});

describe('pins', () => {
	it('are set and taken away by staff', async () => {
		const { f, user } = open(`/boards/${blog}/room?name=post-1`, 'moderator');
		await user.click((await screen.findAllByRole('button', { name: 'Pin' }))[0] as HTMLElement);
		const list = within(await screen.findByRole('list', { name: 'Pinned messages' }));
		expect(f.asked.some((v) => /events\/[^/]+\/pin$/.test(v))).toBe(true);
		await user.click(list.getByRole('button', { name: 'Unpin' }));
		await waitFor(() => expect(screen.queryByRole('list', { name: 'Pinned messages' })).toBeNull());
	});
	it('come with a warning about bans where visitors are new each session', async () => {
		const { user } = open(`/boards/${blog}/room?name=post-1`, 'moderator', (f) => {
			f.boards[0]!.anonymity = Anonymity.SESSION;
		});
		await screen.findByText(/bans and mutes barely hold/);
		await user.click((await screen.findAllByRole('button', { name: 'Ban' }))[0] as HTMLElement);
		expect(dialog().getByText(/bans and mutes barely hold/)).toBeTruthy();
	});
});

describe('personal data', () => {
	const url = { create: vi.fn((_: Blob) => 'blob:x'), revoke: vi.fn() };
	beforeEach(() => {
		url.create.mockClear();
		URL.createObjectURL = url.create as never;
		URL.revokeObjectURL = url.revoke;
		HTMLAnchorElement.prototype.click = vi.fn();
	});
	it('is exported whole, and said when it is not', async () => {
		const { f, user } = open(`/participants/${ann}`);
		await user.click(await screen.findByRole('button', { name: 'Export' }));
		await screen.findByText(/The export is complete/);
		f.lines.pop();
		await user.click(screen.getByRole('button', { name: 'Export' }));
		await screen.findByText('The export is not complete');
		expect(url.create).toHaveBeenCalledTimes(2);
	});
	it('is erased by typing the name, for as many calls as it takes', async () => {
		const { f, user } = open(`/participants/${ann}`);
		await user.click(await screen.findByRole('button', { name: 'Erase…' }));
		const act = dialog().getByRole('button', { name: 'Erase this person' }) as HTMLButtonElement;
		expect(act.disabled).toBe(true);
		await user.type(dialog().getByRole('textbox'), 'spammer');
		await user.click(act);
		await screen.findByText('Erased so far: 1,000.');
		await screen.findByText('Erased, 2,000 events in all.');
		expect(f.asked.filter((v) => v.endsWith('/erase'))).toHaveLength(2);
	});
	it('stops being erased when the dialog is closed', async () => {
		const { f, user } = open(`/participants/${ann}`, 'admin', (f) => {
			f.steps = 100;
		});
		await user.click(await screen.findByRole('button', { name: 'Erase…' }));
		await user.type(dialog().getByRole('textbox'), 'spammer');
		await user.click(dialog().getByRole('button', { name: 'Erase this person' }));
		await screen.findByText('Erased so far: 1,000.');
		await user.click(dialog().getByRole('button', { name: 'Cancel' }));
		const calls = () => f.asked.filter((v) => v.endsWith('/erase')).length;
		const n = calls();
		await new Promise((r) => setTimeout(r, 700));
		expect(calls()).toBe(n);
	});
	it('is not a moderator’s to take or erase', async () => {
		open(`/participants/${ann}`, 'moderator');
		await screen.findByText('What they wrote');
		expect(screen.queryByRole('button', { name: 'Export' })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Erase…' })).toBeNull();
		expect(link('Data')).toBeNull();
	});
	it('of the whole tenant is exported from its own page', async () => {
		const { f, user } = open('/data');
		await user.click(await screen.findByRole('button', { name: 'Export' }));
		await screen.findByText(/The export is complete/);
		expect(f.asked).toContain(`POST /tenants/${acme}/export`);
	});
	it('of a tenant is removed by the operator, by its id', async () => {
		const { f, user } = open(`/tenants/${acme}`, 'operator');
		await user.click(await screen.findByRole('button', { name: 'Remove messages…' }));
		expect(dialog().getByText('The tenant is still open')).toBeTruthy();
		await user.type(dialog().getByRole('textbox'), acme);
		await user.click(dialog().getByRole('button', { name: 'Remove everything' }));
		await screen.findByText('Everything is removed.');
		expect(f.asked.filter((v) => v.startsWith(`DELETE /tenants/${acme}/data`))).toHaveLength(2);
	});
});

it('looks a user of the site up by their id, also before they wrote', async () => {
	const { f, user } = open('/participants');
	await user.selectOptions(await screen.findByLabelText('Search by'), 'user');
	await user.type(screen.getByRole('searchbox'), 'user-42');
	await user.click(screen.getByRole('button', { name: 'Search' }));
	await screen.findByText('Nothing is known of this participant');
	await user.click(screen.getByRole('button', { name: 'Ban or mute…' }));
	await user.click(dialog().getByRole('button', { name: 'Ban' }));
	await waitFor(() => expect(f.asked).toContain(`POST /tenants/${acme}/bans {"user":"user-42","kind":"ban"}`));
});

describe('search', () => {
	const hit = (body: string, matches: [number, number][]) => ({ board: blog, room: 'post-1', event: message(5, body), matches });
	const on = (f: Fakes) => {
		f.boards[0]!.features = create(FeaturesSchema, { search: true });
	};

	it('marks what it found, goes on after an empty page, and says what is still missing', async () => {
		const { f, user } = open('/search', 'moderator', (f) => {
			on(f);
			f.found = [
				{ results: [], complete: false, next: 'c1' },
				{ results: [hit('😀 회의실의자를 옮겼어요', [[6, 8]])], complete: true },
			];
		});
		await user.type(await screen.findByLabelText('Words'), '의자');
		await user.selectOptions(screen.getByLabelText('Board'), 'The blog');
		await user.type(screen.getByLabelText('Room'), 'post-1');
		await user.click(screen.getByRole('button', { name: 'Search' }));
		await screen.findByText('Nothing found so far');
		expect(screen.getByText('Older messages are still being indexed')).toBeTruthy();
		await user.click(screen.getByRole('button', { name: 'Load more' }));
		expect((await screen.findByText('의자')).tagName).toBe('MARK');
		expect(screen.queryByText('Older messages are still being indexed')).toBeNull();
		expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
		expect(decodeURIComponent(f.asked.findLast((v) => v.includes('/search')) ?? '')).toBe(`GET /tenants/${acme}/search?q=의자&board=${blog}&room=post-1&cursor=c1`);
	});
	it('says to name a board when it took too long', async () => {
		open('/search?q=a', 'moderator', on);
		await screen.findByText(/Choose one board, or look for a longer word/);
	});
	it('says so when no board has it', async () => {
		open('/search');
		await screen.findByText('None of your boards has search');
	});
	it('is turned on for a board, which says what it costs', async () => {
		const { f, user } = open(`/boards/${blog}/settings`);
		expect((await screen.findByText(/460 bytes more/)).textContent).toMatch(/Older ones are added over time/);
		await user.click(screen.getByLabelText('Search'));
		expect(screen.getByText(/names of rooms, to anybody/)).toBeTruthy();
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await screen.findByText('Saved.');
		expect(f.did[0]).toMatchObject(['update', { features: { search: true } }]);
	});
});

describe('the first steps', () => {
	beforeAll(() => customElements.define('flux-comments', class extends HTMLElement {}));

	it('lead from nothing to a message that arrived, once', async () => {
		const { f, user } = open('/', 'admin', (f) => {
			f.boards = [];
			f.events = [];
		});
		await screen.findByRole('heading', { name: 'Getting started' });
		await user.type(screen.getByLabelText('Name'), 'My Blog!');
		await user.click(screen.getByRole('button', { name: 'Create the board' }));
		const snippet = (await screen.findByText(/<flux-comments room=/)).textContent;
		expect(snippet).toContain(`src="${window.location.origin}/flux-elements.iife.js"`);
		expect(snippet).toContain('data-url="https://msg.test"');
		expect(snippet).toContain(`data-board="${uuid(f.boards[0]!.id)}"`);
		expect(f.did[0]).toMatchObject(['add', { alias: 'my-blog', name: 'My Blog!', publicRead: true }]);
		await user.click(screen.getByRole('button', { name: 'React' }));
		expect(screen.getByText(/useMessages\(room/)).toBeTruthy();
		// The tag itself is tried in e2e/; here it only says that something was sent.
		const tag = await waitFor(() => {
			const at = document.querySelector('flux-comments');
			if (!at) throw new Error('no tag yet');
			return at;
		});
		expect(tag.getAttribute('url')).toBe('https://msg.test');
		expect(tag.getAttribute('room')).toBe('try-it');
		const event = message(1, 'Hello from the tag!');
		f.events.push(event);
		fireEvent(tag, new CustomEvent('flux-message', { detail: { event: { ...event, held: false }, mine: true } }));
		await screen.findByText('It arrived');
		await screen.findByText('Hello from the tag!');
		await user.click(screen.getByRole('link', { name: 'Done' }));
		await screen.findByRole('heading', { name: 'Boards' });
	});
	it('can be skipped, and are not for a moderator', async () => {
		const { user } = open('/', 'admin', (f) => {
			f.boards = [];
		});
		await user.click(await screen.findByRole('link', { name: 'Skip' }));
		await screen.findByText('No boards yet');
		expect(link('Show me the first steps')).toBeTruthy();
	});
	it('say why a visitor from here cannot try the board', async () => {
		open(`/start?board=${blog}`, 'admin', (f) => {
			f.boards[0]!.origins = create(OriginsSchema, { items: ['https://a.example'] });
		});
		await screen.findByText(/only takes visitors from the sites in its settings/);
		expect(document.querySelector('flux-comments')).toBeNull();
	});
});

describe('billing', () => {
	const uses = (f: Fakes, used: bigint) => Object.assign(f.standing, { monthEvents: create(BillingUseSchema, { used, quota: 100n }) });

	it('says nothing while all is well', async () => {
		open('/boards');
		await screen.findByRole('heading', { name: 'Boards' });
		expect(screen.queryByText(/limit of your plan/)).toBeNull();
		expect(screen.getByRole('link', { name: 'Plan and usage' })).toBeTruthy();
	});
	it('is not there where nobody bills', async () => {
		open('/billing', 'admin', (f) => {
			f.billing = false;
			f.standing.features = create(BillingFeaturesSchema, {});
		});
		await screen.findByText('There is no such page');
		expect(screen.queryByRole('link', { name: 'Plan and usage' })).toBeNull();
	});
	it('tells administrators on every page that they are over, and moderators nothing', async () => {
		open('/keys', 'admin', (f) => uses(f, 120n));
		await screen.findByText('You have reached a limit of your plan');
		expect(screen.getByText(/Events this month: 120%/).textContent).toContain('Nothing is blocked');
	});
	it('a moderator has no page of it', async () => {
		open('/billing', 'moderator', (f) => uses(f, 120n));
		await screen.findByText('There is no such page');
		expect(screen.queryByText('You have reached a limit of your plan')).toBeNull();
	});
	it('shows what the month comes to and the statements before', async () => {
		open('/billing', 'admin', (f) => {
			uses(f, 85n);
			const month = (total: bigint, id = '') =>
				create(BillingStatementSchema, { id, currency: 'KRW', zone: 'Asia/Seoul', total, dateStart: { seconds: 1_796_050_800n }, dateEnd: { seconds: 1_798_729_200n }, lines: [{ meter: 'flux.event_bytes', unit: 'By', usage: '1048576.5', included: '0', billable: '1048576.5', amount: String(total) }] });
			f.bill = { reachable: true, planName: 'Pro', planDesc: 'For a busy site.', current: month(12_300n), statements: [month(4500n, 's1')] };
		});
		await screen.findByRole('heading', { name: 'Plan: Pro' });
		expect(screen.getByRole('meter', { name: 'Events this month' }).getAttribute('aria-valuenow')).toBe('85');
		expect(screen.getAllByText('₩12,300').length).toBe(2);
		expect(screen.getAllByText('₩4,500').length).toBe(2);
		// A month of Seoul, which begins in November in UTC.
		expect(screen.getByText(/^Dec 1, 2026 – Dec 31, 2026, before tax/)).toBeTruthy();
		expect(screen.getAllByText('1 MiB').length).toBeGreaterThan(0);
	});
	it('shows what flux knows while levyan is away', async () => {
		open('/billing', 'admin', (f) => {
			f.bill = { reachable: false };
			f.standing.readonly = true;
		});
		await screen.findByText('Billing cannot be reached');
		expect(screen.getByText('Your boards are read-only')).toBeTruthy();
		expect(screen.getByText('What you use')).toBeTruthy();
		expect(screen.queryByText('Earlier statements')).toBeNull();
	});
	it('does not let a board turn on what is not granted, and lets it keep what is on', async () => {
		const { user } = open(`/boards/${blog}/settings`, 'admin', (f) => {
			f.standing.features = create(BillingFeaturesSchema, {});
			if (f.boards[0]) f.boards[0].features = create(FeaturesSchema, { search: true });
		});
		await waitFor(() => expect((screen.getByLabelText('Let messages carry files') as HTMLInputElement).disabled).toBe(true));
		expect(screen.getAllByText('Your plan does not include this.').length).toBe(3);
		expect((screen.getByLabelText('Hold every message') as HTMLInputElement).disabled).toBe(true);
		const search = screen.getByLabelText('Search') as HTMLInputElement;
		await user.click(search);
		expect([search.checked, search.disabled]).toEqual([false, false]);
	});
	it('has no new webhook where none are granted', async () => {
		open('/webhooks', 'admin', (f) => {
			f.standing.features = create(BillingFeaturesSchema, {});
		});
		await waitFor(() => expect((screen.getByRole('button', { name: 'New webhook' }) as HTMLButtonElement).disabled).toBe(true));
	});
	it('shows the operator every tenant, and what to ask of levyan', async () => {
		open('/accounts', 'operator', (f) => {
			uses(f, 120n);
			f.standing.readonly = true;
		});
		const row = (await screen.findByRole('link', { name: 'Acme' })).closest('tr') as HTMLElement;
		expect(within(row).getByText('Read-only')).toBeTruthy();
		expect(within(row).getByText('Limit reached')).toBeTruthy();
		expect(screen.getByText(/levyan-admin plan ls flux/)).toBeTruthy();
	});
});
