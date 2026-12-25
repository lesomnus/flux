import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Start } from '../src/start.tsx';
import { acme, ann, type As, blog, type Fakes, fakes } from './fakes.ts';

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
		expect(screen.queryByText('Who may write and react in this room')).toBeNull();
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
