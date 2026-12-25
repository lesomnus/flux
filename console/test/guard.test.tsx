import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { create } from '@bufbuild/protobuf';
import { beforeEach, expect, it, vi } from 'vitest';
import { DirectFrom, DirectSchema } from '../gen/app/board_pb.js';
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
const card = (title: string) => within(screen.getByRole('heading', { name: title }).closest('section') as HTMLElement);
const at = `/boards/${blog}/guard`;

beforeEach(() => {
	sessionStorage.clear();
	localStorage.clear();
});

it('sets one thing a board does against abuse, and goes back to the default', async () => {
	const { f, user } = open(at);
	await screen.findByRole('heading', { name: 'Slow mode' });
	// What is typed elsewhere is still there after another part was saved.
	await user.clear(card('Daily limit').getByLabelText('Messages a day'));
	await user.type(card('Daily limit').getByLabelText('Messages a day'), '200');
	await user.selectOptions(card('Slow mode').getByLabelText('Slow mode'), '30');
	await user.click(screen.getByRole('button', { name: 'Save slow mode' }));
	await card('Slow mode').findByText('Set here');
	expect(f.asked).toContain(`PATCH ${at} {"slow_mode":30}`);
	expect((card('Daily limit').getByLabelText('Messages a day') as HTMLInputElement).value).toBe('200');
	await user.click(card('Slow mode').getByRole('button', { name: /Back to the default/ }));
	await card('Slow mode').findByText('The default');
	expect(f.asked).toContain(`PATCH ${at} {"slow_mode":null}`);
	expect((card('Slow mode').getByLabelText('Slow mode') as HTMLSelectElement).value).toBe('0');
});

it('looks at what is typed before it asks', async () => {
	const { f, user } = open(at);
	await screen.findByRole('heading', { name: 'Challenge' });
	await user.click(screen.getByLabelText('Hold a text that many send'));
	await user.clear(screen.getByLabelText('How many people'));
	await user.type(screen.getByLabelText('How many people'), '1');
	await user.click(screen.getByRole('button', { name: 'Save flood detection' }));
	screen.getByText('A whole number from 2 to 20');
	await user.click(screen.getByLabelText('A captcha'));
	screen.getByText(/or anonymous visitors cannot write/);
	await user.click(screen.getByRole('button', { name: 'Save challenge' }));
	screen.getByText('Give the secret of this service.');
	expect(f.asked.some((a) => a.startsWith('PATCH'))).toBe(false);

	await user.type(screen.getByLabelText('Site key'), 'site');
	await user.type(screen.getByLabelText('Secret of the captcha'), 'shh');
	await user.click(screen.getByRole('button', { name: 'Save challenge' }));
	await waitFor(() => expect(f.asked).toContain(`PATCH ${at} {"challenge":{"kind":"captcha","provider":"turnstile","site_key":"site","secret":"shh"}}`));
});

it('shows the secret of a check once, and says when it does not answer', async () => {
	const { user } = open(at);
	await user.type(await screen.findByLabelText('URL to ask'), 'https://check.test/');
	await user.click(screen.getByRole('button', { name: 'Save your own check' }));
	await screen.findByRole('dialog');
	expect((dialog().getByLabelText('Secret') as HTMLInputElement).value).toBe('whs_once');
	await user.click(dialog().getByRole('button', { name: 'Done' }));
	await card('Your own check').findByText('Being asked');
	expect(document.body.innerHTML).not.toContain('whs_once');
});

it('a moderator sees the guard and changes none of it, but the slow mode of a room', async () => {
	const { f, user } = open(at, 'moderator', (f) => {
		f.guard.of = { ...f.guard.of, hook: { ...f.guard.of.hook, url: 'https://check.test/', down: true } };
	});
	await screen.findByText('It is not asked for now');
	expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull();
	expect((screen.getByLabelText('URL to ask') as HTMLInputElement).matches(':disabled')).toBe(true);
	await user.click(screen.getByRole('link', { name: 'Rooms' }));
	await user.click(await screen.findByRole('link', { name: 'post-1' }));
	await user.selectOptions(await screen.findByLabelText('Slow mode'), '10');
	await user.click(screen.getByRole('button', { name: 'Save slow mode' }));
	await waitFor(() => expect(f.asked.some((a) => a.startsWith('PATCH') && a.endsWith('/rooms/post-1 {"slow_mode":10}'))).toBe(true));
});

it('shadow bans on a board and never in a room, and finds what they sent', async () => {
	const { f, user } = open(`/boards/${blog}/room?name=post-1`, 'moderator', (f) => {
		f.rooms = [room('post-1')];
		f.events = [message(2, 'Buy my pills')];
		f.held = [{ id: 7, board: blog, room: 'post-1', cause: 'shadow', event: message(7, 'Psst', { held: true, seq: 0 }) }];
	});
	await user.click(await screen.findByRole('button', { name: 'Ban' }));
	await user.click(dialog().getByLabelText('Shadow ban'));
	expect(dialog().queryByLabelText(/This room/)).toBeNull();
	dialog().getByText(/every message server is upgraded/);
	await user.click(dialog().getByRole('button', { name: 'Shadow ban' }));
	await waitFor(() => expect(f.bans[0]).toMatchObject({ kind: 'shadow', board: blog, room: null }));

	await user.click(screen.getByRole('link', { name: /Waiting messages/ }));
	await screen.findByText('Nothing is waiting');
	await user.selectOptions(screen.getByLabelText('Why'), 'shadow');
	await screen.findByText('Psst');
	expect(f.asked.some((a) => a.includes('/held?') && a.includes('cause=shadow'))).toBe(true);
	screen.getByText(/Nobody waits for you here/);
});

it('removes everything of a participant and bans them once', async () => {
	const { f, user } = open(`/participants/${ann}`, 'moderator', (f) => {
		f.steps = 2;
	});
	await user.click(await screen.findByRole('button', { name: 'Remove everything…' }));
	const act = () => dialog().getByRole('button', { name: 'Remove everything' }) as HTMLButtonElement;
	expect(act().disabled).toBe(true);
	await user.click(dialog().getByLabelText('Ban'));
	await user.type(dialog().getByLabelText(/^Type/), 'spammer');
	await user.click(act());
	await dialog().findByText('Removed so far: 300.');
	await screen.findByText(/^Removed\. .*: 600\.$/);
	const purges = f.asked.filter((a) => a.includes('/purge'));
	expect(purges).toEqual([`POST /tenants/${acme}/participants/${ann}/purge {"ban":{"kind":"ban"}}`, `POST /tenants/${acme}/participants/${ann}/purge {}`]);
});

it('starts a conversation where a board has such', async () => {
	const { f, user } = open(`/participants/${ann}`, 'admin', (f) => {
		for (const b of f.boards) b.direct = create(DirectSchema, { from: DirectFrom.USERS });
	});
	await user.click(await screen.findByRole('button', { name: 'Start a conversation…' }));
	await user.click(dialog().getByRole('button', { name: 'Start the conversation' }));
	dialog().getByText('A conversation takes two people at least.');
	await user.type(dialog().getByLabelText('With whom'), 'u-7');
	await user.click(dialog().getByRole('button', { name: 'Start the conversation' }));
	await waitFor(() => expect(window.location.search).toBe('?name=~dm-1'));
	expect(f.asked).toContain(`POST /boards/${blog}/direct {"people":["${ann}","user:u-7"]}`);
});

it('has the log say what the guard became, and who said that a check is away', async () => {
	open('/log', 'admin', (f) => {
		const line = { at: '2026-12-25T00:00:00Z', by_name: null, room: null, participant: null, event: null, board: blog };
		f.log = [
			{ ...line, id: 1, by: 'staff/x', action: 'set_guard', detail: { slow_mode: 30, flood: { writers: 3, seconds: 60 }, hook: null } },
			{ ...line, id: 3, by: 'staff/x', action: 'set_guard', detail: { newcomers: { minutes: 60, links: 'reject', messages: 'allow' }, challenge: { kind: 'pow' } } },
			{ ...line, id: 2, by: 'flux', action: 'hook_down', detail: { error: 'timed out', on_failure: 'hold' } },
		] as typeof f.log;
	});
	const row = await screen.findByRole('row', { name: /Changed the guard.*Slow mode/ });
	expect(row.textContent).toContain('Slow mode: One message every 30 seconds, Flood detection: (People: 3, Seconds: 60), Own check: The default');
	screen.getByRole('row', { name: /Links: Refuse, Messages: Publish\), Challenge: \(Kind: Proof of work\)/ });
	expect(screen.getByRole('row', { name: /Own check stopped answering/ }).textContent).toMatch(/flux.*Without an answer: Hold for approval/);
});
