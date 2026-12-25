import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Start } from '../src/start.tsx';
import { acme, ann, type As, blog, type Fakes, fakes, message } from './fakes.ts';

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

describe('review', () => {
	const held = (id: number, body: string, cause: 'policy' | 'links' | 'filter' = 'policy') => ({ id, board: blog, room: 'post-1', cause, event: message(id, body, { held: true, seq: 0 }) });

	it('approves some at once and rejects one with a reason, saying why each waits', async () => {
		const { f, user } = open('/held', 'moderator', (f) => {
			f.held = [held(11, 'Hello'), held(12, 'See https://x.test', 'links'), held(13, 'Rude word', 'filter')];
		});
		await screen.findByText('Hello');
		for (const why of ['Held by the settings', 'Has a link', 'Has a blocked word']) expect(screen.getByText(why)).toBeTruthy();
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
			f.pins = [message(7, 'Read this first')];
		});
		await screen.findByText('Read this first');
		await user.selectOptions(screen.getByLabelText('Moderation'), 'Hold every message');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() => expect(f.asked).toContain(`PATCH /boards/${blog}/rooms/post-1 {"write":null,"react":null,"moderation":"hold_all"}`));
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
				{ action: '/flux.TenantService/Close', domain: 1, objectId: bytesOf(acme), actorId: bytesOf(blog), actorTenantId: bytesOf(blog), fields: [] },
			];
		});
		const row = await screen.findByRole('row', { name: /The blog/ });
		await within(row).findByText('Alice');
		within(row).getByText('Public reading, Moderation');
		screen.getByRole('row', { name: /operator/i });
	});
});
