// What a customer, their moderator and the operator do in the console, in a
// browser, against the running stack of run.sh. SHOTS=dir keeps pictures of the
// main pages.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Browser, chromium, type Page } from 'playwright';

const messages = process.env.FLUX_CONSOLE_MESSAGE_SERVER ?? 'http://localhost:18490';
const shots = process.env.SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

// Messages are found by this, as what waits outlives the board of a run before.
const run = new Date().toISOString().slice(11, 19);

const complaints: string[] = [];

async function person(browser: Browser, tenant: string, alias: string, locale = 'en-US'): Promise<Page> {
	const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 860 }, locale });
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	page.on('pageerror', (e) => complaints.push(`${alias}: ${e.message}`));
	page.on('console', (m) => {
		// The first Me of somebody who is not signed in is a 401, and that is said here.
		// The other is Chromium's when any network of this machine comes or goes, as those of Docker do.
		if (m.type() === 'error' && !m.text().includes('401') && !m.text().includes('ERR_NETWORK_CHANGED')) complaints.push(`${alias}: ${m.text()}`);
	});
	// Somewhere inside, to see that the way in comes back to it.
	await page.goto(`https://${tenant}.flux.localhost:18443/boards?from=link`);
	await page.locator('input[name=alias]').fill(alias);
	await page.locator('input[name=password]').fill('correct horse battery staple');
	await page.locator('button[type=submit]').click();
	await page.waitForURL(`https://${tenant}.flux.localhost:18443/boards?from=link`);
	await page.getByRole('heading', { name: locale.startsWith('ko') ? '보드' : 'Boards' }).waitFor();
	console.log(`ok: ${alias} signs in and is back where the link led`);
	return page;
}

async function shot(page: Page, name: string, fullPage = false) {
	if (!shots) return;
	await page.mouse.move(0, 0);
	await page.evaluate(() => window.scrollTo(0, 0));
	await page.waitForTimeout(200);
	await page.screenshot({ path: `${shots}/${name}.png`, fullPage });
}

/** What anybody reads in a room, without a session. */
async function anybody(board: string, room: string): Promise<string[]> {
	const { events = [] } = (await (await fetch(`${messages}/v1/boards/${board}/rooms/${encodeURIComponent(room)}/events`)).json()) as { events?: { body: string | null }[] };
	return events.map((e) => e.body ?? '');
}

/** The browser says of a request that it was refused, which was wanted. */
function excuse(who: string, status: string) {
	const said = complaints.findIndex((c) => c.startsWith(who) && c.includes(status));
	assert.ok(said >= 0, `${who} was never refused with ${status}`);
	complaints.splice(said, 1);
}

async function visitor(board: string, seed: string, name: string) {
	const post = async (path: string, body: unknown, token?: string) => {
		const res = await fetch(messages + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
		return { status: res.status, body: await res.json() };
	};
	const s = await post('/v1/session', { board, seed, name });
	assert.equal(s.status, 200, JSON.stringify(s.body));
	const upload = async (room: string, name: string, type: string, bytes: Uint8Array<ArrayBuffer>) => {
		const u = await post(`/v1/boards/${board}/rooms/${encodeURIComponent(room)}/files`, { name, type, size: bytes.length }, s.body.token);
		if (u.status !== 200) return u;
		const res = await fetch(new URL(u.body.upload.url, messages), { method: u.body.upload.method ?? 'PUT', headers: u.body.upload.headers, body: bytes });
		assert.ok(res.ok, `${res.status} ${await res.text()}`);
		return u;
	};
	const send = (room: string, v: Record<string, unknown>) => post(`/v1/boards/${board}/rooms/${encodeURIComponent(room)}/events`, { id: randomUUID(), type: 'm.message', ...v }, s.body.token);
	const read = async (room: string) => ((await (await fetch(`${messages}/v1/boards/${board}/rooms/${encodeURIComponent(room)}/events`)).json()) as { events: { id: string; body: string | null }[] }).events;
	const pins = async (room: string) => ((await (await fetch(`${messages}/v1/boards/${board}/rooms/${encodeURIComponent(room)}`)).json()) as { pins?: { id: string }[] }).pins ?? [];
	const report = (room: string, event: string, reason: string) => post(`/v1/boards/${board}/rooms/${encodeURIComponent(room)}/events/${event}/report`, { reason }, s.body.token);
	const notifications = async () => {
		const res = await fetch(`${messages}/v1/boards/${board}/notifications`, { headers: { authorization: `Bearer ${s.body.token}` } });
		return { status: res.status, body: await res.json() };
	};
	const converse = (people: string[]) => post(`/v1/boards/${board}/direct`, { people }, s.body.token);
	return { id: s.body.participant.id as string, converse, notifications, upload, send, read, pins, report };
}

/** What an operator of levyan types there. */
function levyan(...args: string[]): string {
	const [cmd, ...first] = (process.env.LEVYAN_ADMIN ?? '').split(' ');
	assert.ok(cmd, 'LEVYAN_ADMIN: how levyan-admin is run');
	return execFileSync(cmd, [...first, ...args], { encoding: 'utf8' });
}

/** Counts now what the message server would count within a minute. */
function rollup() {
	const [cmd, ...args] = (process.env.FLUX_ROLLUP ?? '').split(' ');
	assert.ok(cmd, 'FLUX_ROLLUP: how `flux rollup` is run');
	console.log(`    ${execFileSync(cmd, args, { encoding: 'utf8' }).trim()}`);
}

const browser = await chromium.launch();
try {
	const alice = await person(browser, 'acme', 'alice');

	// What a run before this one left, on a stack that is kept.
	await alice.evaluate(async () => {
		const call = async (method: string, body: unknown) => (await fetch(`/flux.${method}`, { method: 'POST', headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' }, body: JSON.stringify(body) })).json();
		for (const b of (await call('BoardService/List', {})).items ?? []) if (b.alias === 'journal' || b.alias === 'corner') await call('BoardService/Erase', { id: b.id });
		for (const k of (await call('OperatorKeyService/List', {})).items ?? []) if (k.name === 'The web backend') await call('OperatorKeyService/Erase', { id: k.id });
	});

	// A board, made and listed.
	await alice.getByRole('link', { name: 'New board' }).click();
	await alice.getByLabel('Alias').fill('journal');
	await alice.getByLabel('Name', { exact: true }).fill('The journal');
	await alice.getByLabel('Description').fill('Comments under the articles');
	await alice.getByLabel('Public reading').check();
	await alice.getByLabel('Age', { exact: true }).fill('90');
	await shot(alice, 'board-new', true);
	await alice.getByRole('button', { name: 'Create the board' }).click();
	await alice.getByRole('heading', { name: /The journal/ }).waitFor();
	const board = alice.url().split('/').at(-1) ?? '';
	assert.match(board, /^[0-9a-f-]{36}$/);
	const at = `${new URL(alice.url()).origin}/boards/${board}`;
	await shot(alice, 'board', true);
	await alice.getByRole('navigation').getByRole('link', { name: 'Boards' }).first().click();
	await alice.getByRole('row', { name: /The journal/ }).waitFor();
	await shot(alice, 'boards');
	console.log('ok: alice makes a board and sees it listed');

	// The board changes, and a second change on top of the first is not refused.
	await alice.goto(`${new URL(alice.url()).origin}/boards/${board}/settings`);
	await alice.getByLabel('Number of events').fill('5000');
	await alice.getByRole('button', { name: 'Save', exact: true }).click();
	await alice.getByText('Saved.').waitFor();
	await alice.getByLabel('Number of events').fill('6000');
	await alice.getByLabel('Description').fill('Under the articles');
	await alice.getByRole('group', { name: 'Who may pin' }).getByLabel('Moderators only').check();
	await alice.getByRole('button', { name: 'Save', exact: true }).click();
	await alice.getByText('Under the articles').first().waitFor();
	assert.equal(await alice.getByRole('group', { name: 'Who may pin' }).getByLabel('Moderators only').isChecked(), true);
	assert.equal(await alice.getByRole('alert').count(), 0);
	console.log('ok: she changes its settings, twice');

	// The first steps, up to a message that is written in the real tag and that she sees.
	await alice.goto(`${new URL(alice.url()).origin}/boards/${board}`);
	await alice.getByRole('link', { name: 'Try it step by step' }).click();
	const tag = alice.locator('.tried flux-comments');
	await tag.getByText('No comments yet').waitFor();
	await tag.getByLabel('Write a comment').fill('Hello from the console!');
	await tag.getByRole('button', { name: 'Post', exact: true }).click();
	await alice.getByText('It arrived').waitFor();
	await alice.getByRole('list', { name: 'It arrived' }).getByRole('listitem').filter({ hasText: 'Test visitor' }).getByText('Hello from the console!').waitFor();
	await shot(alice, 'start', true);
	console.log('ok: she writes in <flux-comments> as a visitor and sees the message arrive');

	// Slow mode, as a visitor meets it in the tag.
	const walk = alice.url();
	await alice.goto(`${at}/guard`);
	await alice.getByLabel('Slow mode', { exact: true }).selectOption({ label: 'One message every 5 minutes' });
	await alice.getByRole('button', { name: 'Save slow mode' }).click();
	await alice.getByText('Set here', { exact: true }).waitFor();
	await alice.getByLabel('New for, in minutes').fill('60');
	await alice.getByRole('button', { name: 'Save newcomers' }).click();
	await alice.getByText('Set here', { exact: true }).nth(1).waitFor();
	await alice.getByLabel('Proof of work').check();
	await shot(alice, 'guard', true);
	await alice.goto(walk);
	for (const said of ['The first is fine', 'The second is too soon']) {
		await tag.getByLabel('Write a comment').fill(said);
		// A tag that counts down says that the button is disabled, and takes the click all the same.
		await tag.getByRole('button', { name: 'Post', exact: true }).click({ force: true });
		if (said.startsWith('The first')) await tag.getByRole('listitem').getByText(said).waitFor();
	}
	await tag.getByText(/too fast|write again in/).first().waitFor();
	await shot(alice, 'slow-refused', true);
	assert.ok(!(await anybody(board, 'try-it')).some((b) => b.includes('too soon')));
	if (complaints.some((c) => c.includes('429'))) excuse('alice', '429');
	await alice.goto(`${at}/guard`);
	for (const what of ['Slow mode', 'Newcomers']) await alice.getByRole('button', { name: `Back to the default: ${what}` }).click();
	await alice.waitForFunction(() => [...document.querySelectorAll('.badge')].every((b) => b.textContent !== 'Set here'));
	await alice.goto(walk);
	console.log('ok: she turns slow mode on, a visitor who writes twice is told to wait, and she turns it off');

	const mia = await person(browser, 'acme', 'mia');
	// The snippet as it is, on somebody else's site.
	const snippet = await alice.locator('pre', { hasText: '<flux-comments room=' }).innerText();
	const site = createServer((_, res) => res.setHeader('content-type', 'text/html; charset=utf-8').end(`<!doctype html><html lang="en"><title>a site</title><h1>A post</h1>${snippet}`));
	await new Promise<void>((done) => site.listen(0, '127.0.0.1', done));
	try {
		const context = await browser.newContext({ ignoreHTTPSErrors: true, locale: 'en-US' });
		const page = await context.newPage();
		page.setDefaultTimeout(15_000);
		page.on('pageerror', (e) => complaints.push(`site: ${e.message}`));
		await page.goto(`http://127.0.0.1:${(site.address() as AddressInfo).port}/`);
		await page.getByLabel('Write a comment').fill('From the site');
		await page.getByRole('button', { name: 'Post', exact: true }).click();
		await page.getByText('Posted.').waitFor();
		await page.reload();
		await page.getByRole('listitem').getByText('From the site').waitFor();

		// Mia shadow bans them: they go on, and nobody else reads it.
		const place = /<flux-comments room="([^"]+)"/.exec(snippet)?.[1] ?? '';
		const other = await (await browser.newContext({ ignoreHTTPSErrors: true, locale: 'en-US' })).newPage();
		other.setDefaultTimeout(15_000);
		await mia.goto(`${at}/room?name=${place}`);
		const theirs = mia.getByRole('listitem').filter({ hasText: 'From the site' });
		await theirs.getByRole('button', { name: 'Ban' }).click();
		await mia.getByRole('dialog').getByLabel('Shadow ban').check();
		await shot(mia, 'shadow', true);
		await mia.getByRole('dialog').getByRole('button', { name: 'Shadow ban' }).click();
		await mia.getByText('Shadow banned.').waitFor();
		await page.getByLabel('Write a comment').fill('Does anybody hear me?');
		await page.getByRole('button', { name: 'Post', exact: true }).click();
		for (let i = 0; i < 2; i++) {
			await page.getByRole('listitem').getByText('Does anybody hear me?').waitFor();
			if (!i) await page.reload();
		}
		await other.goto(page.url());
		await other.getByRole('listitem').getByText('From the site').waitFor();
		assert.equal(await other.getByText('Does anybody hear me?').count(), 0);
		await mia.getByRole('link', { name: /Waiting messages/ }).click();
		await mia.getByLabel('Why').selectOption({ label: 'From a shadow ban' });
		const psst = mia.getByRole('listitem').filter({ hasText: 'Does anybody hear me?' });
		await psst.waitFor();
		await shot(mia, 'held-shadow');

		// And then everything of theirs goes.
		await mia.goto(`${at}/room?name=${place}`);
		await theirs.locator(`a[href*="/participants/"]`).first().click();
		await mia.getByText('Shadow banned', { exact: true }).waitFor();
		await mia.getByRole('button', { name: 'Remove everything…' }).click();
		const all = mia.getByRole('dialog');
		await all.getByLabel('Ban', { exact: true }).check();
		await all.getByLabel(/^Type/).fill(await all.locator('label code').innerText());
		await shot(mia, 'remove-all', true);
		await all.getByRole('button', { name: 'Remove everything' }).click();
		await mia.getByText(/^Removed\. Events in all, .*: 1\.$/).waitFor();
		await mia.getByText('Banned', { exact: true }).first().waitFor();
		await mia.getByText('From the site').waitFor({ state: 'detached' });
		await mia.goto(`${at.replace(/\/boards\/.*/, '')}/held?cause=shadow&board=${board}`);
		await mia.getByText('Nothing by shadow-banned participants').waitFor();
		await other.waitForTimeout(2000); // for as long as a page of a public room may be given out
		await other.reload();
		await other.getByLabel('Write a comment').waitFor();
		await other.waitForTimeout(1000);
		assert.equal(await other.getByText('From the site').count(), 0);
		assert.ok(!(await anybody(board, place)).includes('From the site'));
		await other.context().close();
		await context.close();
		console.log('ok: only a shadow-banned visitor sees what they send, and mia removes all of it and bans them');
	} finally {
		site.close();
	}
	console.log('ok: the snippet works as it was copied, on a page of another origin');

	// A chat has the other tag, and needs a socket.
	const noLounge = () => alice.evaluate(async () => {
		const call = async (method: string, body: unknown) => (await fetch(`/flux.${method}`, { method: 'POST', headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' }, body: JSON.stringify(body) })).json();
		for (const b of (await call('BoardService/List', {})).items ?? []) if (b.alias === 'lounge') await call('BoardService/Erase', { id: b.id });
	});
	await noLounge();
	await alice.goto(`${new URL(alice.url()).origin}/boards/new`);
	await alice.getByLabel('Alias').fill('lounge');
	await alice.getByLabel('Name', { exact: true }).fill('The lounge');
	await alice.getByRole('group', { name: 'Type' }).getByLabel(/^Chat/).check();
	await alice.getByRole('button', { name: 'Create the board' }).click();
	await alice.getByRole('heading', { name: /The lounge/ }).waitFor();
	await alice.getByRole('link', { name: 'Try it step by step' }).click();
	const chat = alice.locator('.tried flux-chat');
	await chat.getByLabel('Write a message').fill('Anybody here?');
	await chat.getByLabel('Write a message').press('Enter');
	await alice.getByText('It arrived').waitFor();
	await chat.getByRole('log').getByText('Anybody here?').waitFor();
	await shot(alice, 'start-chat', true);
	assert.equal(await alice.getByRole('alert').count(), 0);
	await alice.routeWebSocket(/\/v1\/ws$/, (ws) => ws.close());
	await alice.reload();
	await alice.getByRole('alert').getByText(/WebSocket .* does not stay open/).waitFor();
	await alice.unrouteAll();
	await noLounge();
	console.log('ok: a chat is tried in <flux-chat>, and the page says so when it has no socket');

	// Files and search, which are read back as they were saved.
	await alice.goto(`${new URL(alice.url()).origin}/boards/${board}/settings`);
	await alice.getByLabel('Let messages carry files').check();
	await alice.getByRole('group', { name: 'Who may upload' }).getByLabel(/^Anyone/).check();
	await alice.getByText('Strangers can fill your storage').waitFor();
	await alice.getByLabel('Size of one file').fill('2');
	await alice.getByLabel('Files in one message').fill('3');
	await alice.getByLabel('Allowed types').fill('image/*\ntext/plain');
	await alice.getByLabel('Search', { exact: true }).check();
	await alice.getByLabel('Tell people of what they miss').check();
	await alice.getByLabel('Wait for more messages').fill('5');
	await alice.getByLabel('Mentions and replies').check();
	await alice.getByRole('group', { name: 'Formatting' }).getByLabel('Markdown').check();
	await alice.getByLabel('Previews of links').selectOption('1');
	await alice.getByText('Linked sites learn who reads').waitFor();
	await alice.getByLabel('No pictures').check();
	await alice.getByRole('group', { name: 'Who may make polls' }).getByLabel('Anyone').check();
	await alice.getByRole('group', { name: 'Who may vote' }).getByLabel('Anyone').check();
	await alice.getByRole('group', { name: 'Who may begin a conversation' }).getByLabel('Signed-in users').check();
	await alice.getByText('Conversations are not end-to-end encrypted').waitFor();
	await alice.getByLabel('Let anonymous visitors take part').check();
	await alice.getByRole('button', { name: 'Save', exact: true }).click();
	await alice.getByText('Saved.').waitFor();
	await alice.reload();
	await alice.getByLabel('Size of one file').waitFor();
	assert.deepEqual(
		[await alice.getByLabel('Size of one file').inputValue(), await alice.getByLabel('Files in one message').inputValue(), await alice.getByLabel('Allowed types').inputValue(), await alice.getByRole('group', { name: 'Who may upload' }).getByLabel(/^Anyone/).isChecked(), await alice.getByLabel('Search', { exact: true }).isChecked()],
		['2', '3', 'image/*\ntext/plain', true, true],
	);
	assert.deepEqual([await alice.getByLabel('Tell people of what they miss').isChecked(), await alice.getByLabel('Wait for more messages').inputValue(), await alice.getByLabel('Mentions and replies').isChecked()], [true, '5', true]);
	await shot(alice, 'board-files', true);
	assert.deepEqual([await alice.getByLabel('Previews of links').inputValue(), await alice.getByRole('group', { name: 'Who may vote' }).getByLabel('Anyone').isChecked()], ['1', true]);
	console.log('ok: she turns on files, search, notifications and polls, and finds them as she left them');

	// Visitors write, by the id that the console shows.
	const jo = await visitor(board, `jo-${randomUUID()}`, 'Jo');
	const spam = await visitor(board, `spam-${randomUUID()}`, 'best-deals');
	const first = await jo.send('post-1', { body: 'What a good read. I would like to hear more about how the second part came to be.' });
	assert.equal(first.status, 200, JSON.stringify(first.body));
	await jo.send('post-1', { body: 'And a question: is there a feed?', thread: first.body.event.id });
	await spam.send('post-1', { type: 'm.reaction', target: first.body.event.id, key: '👍' });
	await spam.send('post-1', { body: 'BUY NOW cheap watches https://example.com' });
	for (const room of ['post-2', 'post-3', '2027/01/a-new-year']) await jo.send(room, { body: `About ${room}` });

	// The message server reads the board again after a while, and then takes a picture.
	const picture = new Uint8Array(await alice.screenshot({ clip: { x: 0, y: 0, width: 480, height: 270 } }));
	let up = await jo.upload('post-1', 'console.png', 'image/png', picture);
	for (let i = 0; i < 60 && up.status !== 200; i++) {
		await alice.waitForTimeout(1500);
		up = await jo.upload('post-1', 'console.png', 'image/png', picture);
	}
	assert.equal(up.status, 200, JSON.stringify(up.body));
	const told = await jo.notifications();
	assert.deepEqual([told.status, told.body.default], [200, 'mentions'], JSON.stringify(told));
	const shown = await jo.send('post-1', { body: '회의실의자를 새로 바꾼 모습입니다. This is how it looks now.', files: [{ id: up.body.file.id }] });
	assert.equal(shown.status, 200, JSON.stringify(shown.body));

	// An announcement room, set up before anybody writes: a visitor may not write in it.
	await alice.goto(`${at}/rooms`);
	await alice.getByRole('link', { name: 'post-1' }).waitFor();
	await alice.getByRole('button', { name: 'Set up a room' }).click();
	await alice.getByRole('dialog').getByLabel('Name').fill('announcements');
	await shot(alice, 'room-set-up');
	await alice.getByRole('button', { name: 'Set up the room' }).click();
	await alice.getByRole('button', { name: 'Follow the board again' }).waitFor();
	const refused = await jo.send('announcements', { body: 'hello?' });
	assert.equal(refused.status, 403, JSON.stringify(refused.body));
	await alice.goto(`${at}/rooms`);
	await alice.getByRole('row', { name: /announcements/ }).waitFor();
	await shot(alice, 'rooms');
	console.log('ok: she sets up an announcement room, and a visitor may not write in it');

	// A poll that two visitors vote in, and that she closes; a message of the site; an emoji of the board.
	const poll = await jo.send('lunch', { body: 'Lunch?', poll: { options: ['noodles', 'rice'] } });
	assert.equal(poll.status, 200, JSON.stringify(poll.body));
	for (const [who, option] of [[jo, 0], [spam, 0]] as const) assert.equal((await who.send('lunch', { type: 'm.vote', target: poll.body.event.id, options: [option] })).status, 200);
	await alice.goto(`${at}/room?name=lunch`);
	await alice.getByText('2 people have voted').waitFor();
	await alice.getByRole('button', { name: 'Close the poll' }).click();
	await alice.getByRole('dialog').getByRole('button', { name: 'Close the poll' }).click();
	await alice.getByText('2 people have voted. The poll is closed.').waitFor();
	assert.equal((await jo.send('lunch', { type: 'm.vote', target: poll.body.event.id, options: [1] })).status, 403);
	await alice.getByRole('button', { name: 'Write as the site…' }).click();
	await alice.getByLabel('Message', { exact: true }).fill('The kitchen opens at noon');
	await alice.getByLabel('Name of the sender').fill('Kitchen');
	await alice.getByRole('button', { name: 'Send', exact: true }).click();
	await alice.getByRole('listitem').filter({ hasText: 'The kitchen opens at noon' }).filter({ hasText: 'Kitchen' }).filter({ hasText: 'The site' }).waitFor();
	await shot(alice, 'poll', true);
	await alice.goto(`${at}/emoji`);
	await alice.getByLabel('Image').setInputFiles({ name: 'party.png', mimeType: 'image/png', buffer: Buffer.from(await alice.screenshot({ clip: { x: 0, y: 0, width: 64, height: 64 } })) });
	await alice.getByRole('button', { name: 'Add', exact: true }).click();
	await alice.getByText(':party:', { exact: true }).waitFor();
	await alice.waitForFunction(() => document.querySelector<HTMLImageElement>('img.emoji')?.naturalWidth === 64);
	await shot(alice, 'emoji', true);
	assert.equal((await jo.send('lunch', { type: 'm.reaction', target: poll.body.event.id, key: ':party:' })).status, 200);
	await alice.getByRole('link', { name: 'Staff log' }).click();
	for (const row of [/Closed a poll/, /Wrote as the site/, /Added an emoji.*Name: party/]) await alice.getByRole('row', { name: row }).first().waitFor();
	console.log('ok: she closes a poll, writes as the site and adds an emoji, and the log has it');

	// A room for members, that one visitor is let in to; a conversation, of which staff read what was reported.
	await alice.goto(`${at}/rooms`);
	await alice.getByRole('button', { name: 'Set up a room' }).click();
	await alice.getByRole('dialog').getByLabel('Name').fill('crew');
	await alice.getByRole('dialog').getByLabel('Members only').check();
	await alice.getByRole('button', { name: 'Set up the room' }).click();
	await alice.getByRole('button', { name: 'Add members…' }).click();
	await alice.getByLabel('Who', { exact: true }).fill(`${jo.id}\nnobody-yet`);
	await alice.getByRole('dialog').getByRole('button', { name: 'Add', exact: true }).click();
	await alice.getByRole('row', { name: /^Jo/ }).waitFor();
	await alice.getByRole('row', { name: /Never here/ }).waitFor();
	assert.equal((await jo.send('crew', { body: 'Only we read this' })).status, 200);
	const outside = await spam.send('crew', { body: 'let me in' });
	assert.deepEqual([outside.status, outside.body.error?.code], [403, 'not_member']);
	await alice.getByLabel('Name to show').fill('The crew');
	await alice.getByRole('button', { name: 'Save access and name' }).click();
	await alice.getByRole('heading', { name: 'The crew' }).waitFor();
	await alice.getByRole('button', { name: 'Refresh' }).click();
	await alice.getByText('Only we read this').waitFor();
	await shot(alice, 'room-members', true);
	await alice.getByRole('row', { name: /^Jo/ }).getByRole('button', { name: 'Take out' }).click();
	await alice.getByText('Not a member any more.').waitFor();
	assert.equal((await jo.send('crew', { body: 'still here?' })).body.error?.code, 'not_member');

	const talk = await jo.converse([spam.id]);
	assert.equal(talk.status, 200, JSON.stringify(talk.body));
	await jo.send(talk.body.room, { body: 'Please stop selling watches' });
	const threat = await spam.send(talk.body.room, { body: 'Or else what?' });
	assert.equal(threat.status, 200, JSON.stringify(threat.body));
	await alice.goto(`${at}/rooms`);
	await alice.getByRole('button', { name: 'Conversations' }).click();
	await alice.getByRole('row', { name: /Conversation of 2/ }).getByRole('link').click();
	await alice.getByRole('row', { name: /best-deals/ }).waitFor();
	await alice.getByRole('button', { name: 'Show what was reported' }).click();
	await alice.getByText('No message of this conversation has an open report').waitFor();
	assert.equal((await jo.report(talk.body.room, threat.body.event.id, 'abuse')).status, 200);
	await alice.getByRole('button', { name: 'Refresh' }).click();
	await alice.getByText('Or else what?').waitFor();
	await shot(alice, 'conversation', true);
	await alice.getByRole('link', { name: 'Staff log' }).click();
	for (const row of [/Looked into a conversation/, /Changed the members/]) await alice.getByRole('row', { name: row }).first().waitFor();
	rollup();
	await alice.goto(`${at}/analytics`);
	await alice.getByRole('link', { name: 'post-1' }).first().waitFor();
	assert.equal(await alice.getByText('~dm-').count(), 0);
	// Staff find the conversation that the two have, from the page of one.
	await alice.goto(`${new URL(at).origin}/participants/${jo.id}`);
	await alice.getByRole('button', { name: 'Start a conversation…' }).click();
	const talking = alice.getByRole('dialog');
	await talking.getByLabel('Board').selectOption({ label: 'The journal' });
	await talking.getByLabel('With whom').fill(spam.id);
	await shot(alice, 'talk');
	await talking.getByRole('button', { name: 'Start the conversation' }).click();
	await alice.getByText('They have this one already.').waitFor();
	assert.equal(new URL(alice.url()).searchParams.get('name'), talk.body.room);
	console.log('ok: she lets a visitor in to a room and out again, and reads of a conversation what was reported');
	await alice.goto(`${at}/rooms`);

	// A name with slashes in it survives a reload.
	await alice.getByRole('link', { name: '2027/01/a-new-year' }).click();
	await alice.getByText('About 2027/01/a-new-year').waitFor();
	await alice.reload();
	await alice.getByText('About 2027/01/a-new-year').waitFor();

	// A role for a user of the site who was never here.
	await alice.getByRole('link', { name: 'Roles', exact: true }).click();
	await alice.getByRole('button', { name: 'Give a role…' }).click();
	await alice.getByLabel('User id').fill('editor-7');
	await alice.getByRole('dialog').getByLabel('Board').selectOption({ label: 'The journal' });
	await alice.getByRole('button', { name: 'Give the role' }).click();
	await alice.getByRole('row', { name: /The journal/ }).first().waitFor();
	await shot(alice, 'roles');

	// A key, whose secret is shown.
	await alice.getByRole('link', { name: 'Keys', exact: true }).click();
	await alice.getByRole('button', { name: 'New key' }).click();
	await alice.getByLabel('Name', { exact: true }).fill('The web backend');
	await alice.getByLabel(/HS256/).check();
	await alice.getByRole('dialog').getByLabel('The journal', { exact: true }).check();
	await alice.getByRole('button', { name: 'Make the secret' }).click();
	assert.match(await alice.getByLabel('Secret', { exact: true }).inputValue(), /^fxs_/);
	await alice.getByRole('button', { name: 'Done' }).click();
	await alice.getByRole('row', { name: /The web backend/ }).getByText('The journal').waitFor();
	await shot(alice, 'keys', true);
	console.log('ok: she gives a role and issues a key');

	// The moderator removes, mutes and bans, and has no more than that.
	assert.equal(await mia.getByRole('link', { name: 'Keys', exact: true }).count(), 0);
	assert.equal(await mia.getByRole('link', { name: 'New board' }).count(), 0);
	assert.equal(await mia.getByRole('link', { name: 'Staff log' }).count(), 0);
	await mia.goto(`${at}/room?name=post-1`);
	const row = mia.getByRole('listitem').filter({ hasText: 'BUY NOW' });
	await row.waitFor();
	const pictured = mia.getByRole('listitem').filter({ hasText: 'This is how it looks now' });
	await pictured.getByRole('link', { name: 'console.png' }).waitFor();
	await pictured.getByRole('button', { name: 'Show console.png' }).click();
	await pictured.getByRole('img', { name: 'console.png' }).waitFor();
	await mia.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>('.files img')].every((i) => i.complete && i.naturalWidth === 480));
	await mia.getByRole('listitem').filter({ hasText: 'What a good read' }).getByRole('button', { name: 'Pin', exact: true }).click();
	const pinned = mia.getByRole('list', { name: 'Pinned messages' }).getByRole('listitem').filter({ hasText: 'What a good read' });
	await pinned.waitFor();
	assert.deepEqual((await jo.pins('post-1')).map((e) => e.id), [first.body.event.id]);
	await shot(mia, 'room', true);
	await pinned.getByRole('button', { name: 'Unpin' }).click();
	await pinned.waitFor({ state: 'detached' });
	assert.deepEqual(await jo.pins('post-1'), []);
	console.log('ok: mia sees a picture that a visitor sent, and pins a message and unpins it');

	// Search, by a piece of a word.
	await mia.getByRole('link', { name: 'Search', exact: true }).click();
	await mia.getByLabel('Words').fill('의자 now');
	await mia.getByLabel('Board').selectOption({ label: 'The journal' });
	await mia.getByRole('button', { name: 'Search' }).click();
	await mia.locator('mark', { hasText: '의자' }).waitFor();
	await shot(mia, 'search', true);
	await mia.goto(`${at}/room?name=post-1`);
	console.log('ok: mia finds it by a piece of a word');

	await row.getByRole('button', { name: 'Remove', exact: true }).click();
	await mia.getByLabel('Reason').fill('spam');
	await mia.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
	await row.waitFor({ state: 'detached' });
	await mia.getByRole('listitem').filter({ hasText: 'best-deals' }).getByRole('button', { name: 'Ban' }).click();
	await mia.getByLabel(/This whole board/).check();
	await mia.getByLabel('For how long').selectOption({ label: '7 days' });
	await mia.getByLabel('Reason').fill('spam');
	await shot(mia, 'ban');
	await mia.getByRole('dialog').getByRole('button', { name: 'Ban' }).click();
	await mia.getByRole('dialog').waitFor({ state: 'detached' });
	const banned = await spam.send('post-1', { body: 'BUY NOW again' });
	assert.equal(banned.body.error?.code, 'banned', JSON.stringify(banned));
	await mia.getByRole('link', { name: 'Bans and mutes' }).click();
	await mia.getByRole('row', { name: /best-deals.*The journal/ }).first().waitFor();
	await shot(mia, 'bans');
	await mia.getByRole('link', { name: 'best-deals' }).first().click();
	await mia.getByRole('heading', { name: 'What they wrote' }).waitFor();
	await mia.getByRole('listitem').first().waitFor();
	await shot(mia, 'participant', true);
	console.log('ok: mia removes a message and bans who wrote it, and they are refused');

	// A room of its own mind: what a visitor writes in it waits, and is read once approved.
	await alice.goto(`${at}/room?name=post-3`);
	await alice.getByLabel('Moderation').selectOption({ label: 'Hold every message' });
	await alice.getByRole('button', { name: 'Save', exact: true }).click();
	await alice.getByText('Saved.').waitFor();
	const waits = await jo.send('post-3', { body: `May I say something here? ${run}` });
	assert.equal(waits.body.event?.held, true, JSON.stringify(waits.body));
	await jo.send('post-3', { body: `And this, which nobody should read ${run}` });
	assert.ok(!(await jo.read('post-3')).some((e) => e.body?.startsWith('May I')), 'a message that waits is read');
	await mia.getByRole('link', { name: /Waiting messages/ }).click();
	const waiting = mia.getByRole('listitem').filter({ hasText: `May I say something here? ${run}` });
	await waiting.getByText('Held by the settings').waitFor();
	await shot(mia, 'held');
	await waiting.getByRole('button', { name: 'Approve' }).click();
	await waiting.waitFor({ state: 'detached' });
	// The first page of a public room is given out for a second as it was.
	let read = false;
	for (let i = 0; i < 10 && !read; i++) {
		if (i) await mia.waitForTimeout(500);
		read = (await jo.read('post-3')).some((e) => e.body?.startsWith('May I'));
	}
	assert.ok(read, 'an approved message is not read');
	const second = mia.getByRole('listitem').filter({ hasText: `which nobody should read ${run}` });
	await second.getByRole('button', { name: 'Reject' }).click();
	await mia.getByRole('dialog').getByLabel('Reason').fill('off topic');
	await mia.getByRole('dialog').getByRole('button', { name: 'Reject' }).click();
	await second.waitFor({ state: 'detached' });
	console.log('ok: a message waits, mia approves it and a reader sees it, and another is rejected');

	// The board holds words and hides what is reported, which the control plane tells the message server.
	await alice.goto(`${at}/settings`);
	await alice.getByLabel('Reports that hide a message').fill('1');
	await alice.getByLabel('Hold every message').check();
	await alice.getByRole('button', { name: 'Save', exact: true }).click();
	await alice.getByText('Saved.').waitFor();
	let whole = { body: {} as { event?: { held?: boolean } } };
	for (let i = 0; i < 60 && !whole.body.event?.held; i++) {
		if (i) await alice.waitForTimeout(1500);
		whole = await jo.send('post-2', { body: `Is it moderated yet? ${i}` });
	}
	assert.equal(whole.body.event?.held, true, 'the board of the control plane never held a message');
	await shot(alice, 'board-settings', true);
	const reader = await visitor(board, `reader-${randomUUID()}`, 'Sam');
	const reported = await reader.report('post-1', first.body.event.id, 'I do not agree with this at all');
	assert.ok(reported.status < 300, JSON.stringify(reported));
	await mia.getByRole('link', { name: /^Reports/ }).click();
	const about = mia.getByRole('listitem').filter({ hasText: 'What a good read' }).filter({ hasText: 'The journal' });
	await about.getByText('I do not agree with this at all').waitFor();
	await about.getByText('Hidden by reports').waitFor();
	await shot(mia, 'reports');
	await about.getByRole('button', { name: 'Dismiss…' }).click();
	await mia.getByRole('dialog').getByRole('button', { name: 'Dismiss the reports' }).click();
	await about.waitFor({ state: 'detached' });
	console.log('ok: a board holds messages by its settings, and a report hides one until mia dismisses it');

	await mia.goto(`${at}/blocklist`);
	await mia.getByLabel(/one a line/).fill('바보\nfree*money');
	await mia.getByRole('button', { name: 'Add to the blocklist' }).click();
	await mia.getByRole('row', { name: /free\*money/ }).waitFor();
	await shot(mia, 'blocklist', true);

	await alice.getByRole('link', { name: 'Webhooks' }).click();
	await alice.getByRole('button', { name: 'New webhook' }).click();
	await alice.getByLabel('URL').fill('https://flux.invalid/hook');
	await alice.getByRole('button', { name: 'Add the webhook' }).click();
	assert.ok((await alice.getByLabel('Secret', { exact: true }).inputValue()).length >= 16);
	await alice.getByRole('button', { name: 'Done' }).click();
	await alice.getByRole('link', { name: 'https://flux.invalid/hook' }).first().click();
	await alice.getByRole('button', { name: 'Send a test' }).click();
	await alice.getByRole('row', { name: /Test.*Failed/ }).waitFor();
	await shot(alice, 'webhook', true);
	await alice.getByRole('button', { name: 'Delete…' }).click();
	await alice.getByRole('button', { name: 'Delete the webhook' }).click();
	await alice.getByRole('heading', { name: 'Webhooks' }).waitFor();
	console.log('ok: the blocklist and the webhooks');

	// What staff did is in the log, by their names.
	await alice.getByRole('link', { name: 'Staff log' }).click();
	await alice.getByRole('row', { name: /mia.*Banned/i }).first().waitFor();
	await shot(alice, 'log');
	await alice.getByRole('row', { name: /mia.*Approved/i }).first().waitFor();
	await alice.getByRole('link', { name: 'Change history' }).click();
	await alice.getByRole('row', { name: /alice.*The journal.*Moderation/i }).first().waitFor();
	await shot(alice, 'changes');
	await alice.getByRole('link', { name: 'Participants' }).click();
	await alice.getByRole('row', { name: /Jo/ }).first().waitFor();
	await alice.getByRole('link', { name: 'Staff', exact: true }).click();
	await alice.getByRole('cell', { name: 'mia' }).first().waitFor();
	// Usage is written every 10 seconds.
	await alice.getByRole('link', { name: 'Usage', exact: true }).click();
	for (let i = 0; i < 20 && (await alice.getByRole('img', { name: /Events a day.*highest 0/ }).count()); i++) {
		await alice.waitForTimeout(1000);
		await alice.reload();
		await alice.getByRole('img', { name: /Events a day/ }).waitFor();
	}
	assert.equal(await alice.getByRole('img', { name: /Events a day.*highest 0/ }).count(), 0);
	await shot(alice, 'usage', true);
	console.log('ok: the log names who did it, and usage is counted');

	// The same messages, counted by day, by hour and by room.
	rollup();
	await alice.getByRole('link', { name: 'Analytics', exact: true }).click();
	await alice.getByRole('img', { name: /Messages a day: 30 days, the highest [1-9]/ }).waitFor();
	await alice.getByRole('img', { name: /Messages by day of the week and hour, the most [1-9]/ }).waitFor();
	const busiest = alice.getByRole('region', { name: 'Busiest rooms' });
	await busiest.getByRole('row', { name: /post-1.*The journal/ }).waitFor();
	await shot(alice, 'analytics', true);
	const save = async (what: string) => {
		const [file] = await Promise.all([alice.waitForEvent('download'), alice.getByRole('button', { name: `Save as CSV: ${what}` }).click()]);
		return { name: file.suggestedFilename(), rows: readFileSync(await file.path(), 'utf8').replace(/^\ufeff/, '').trimEnd().split('\r\n').map((l) => l.split(',')) };
	};
	const daily = await save('By day');
	assert.match(daily.name, /^flux-acme-\d{4}-\d\d-\d\d-\d{4}-\d\d-\d\d\.csv$/);
	assert.equal(daily.rows.length, 31);
	assert.deepEqual(daily.rows[0]?.slice(0, 2), ['day', 'messages']);
	const total = daily.rows.slice(1).reduce((n, r) => n + Number(r[1]), 0);
	assert.ok(total >= 8, `${total} messages`);
	const about1 = (await save('Busiest rooms')).rows.find((r) => r[0] === board && r[1] === 'post-1');
	assert.ok(Number(about1?.[2]) >= 4, String(about1));
	const chart = alice.getByRole('figure', { name: 'Messages a day' });
	await chart.getByRole('button', { name: 'Show table' }).click();
	assert.equal(await chart.getByRole('row').count(), 31);
	await alice.goto(`${at}/analytics?days=7`);
	await alice.getByRole('img', { name: /Messages a day: 7 days, the highest [1-9]/ }).waitFor();
	await alice.getByRole('region', { name: 'Busiest rooms' }).getByRole('link', { name: 'post-1' }).click();
	await alice.getByRole('listitem').filter({ hasText: 'What a good read' }).first().waitFor();
	console.log(`ok: she sees ${total} messages in the analytics of all boards and of one, and saves them as CSV`);

	// Somebody wants what is known of them, and then to be forgotten.
	await alice.goto(`${new URL(alice.url()).origin}/participants/${spam.id}`);
	const [file] = await Promise.all([alice.waitForEvent('download'), alice.getByRole('button', { name: 'Export', exact: true }).click()]);
	await alice.getByText(/The export is complete/).waitFor();
	const lines = readFileSync(await file.path(), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l) as { kind: string });
	assert.equal(lines.at(-1)?.kind, 'end');
	assert.ok(lines.length > 2, 'the export has nothing in it');
	await alice.getByRole('button', { name: 'Erase…' }).click();
	const erase = alice.getByRole('dialog').getByRole('button', { name: 'Erase this person' });
	assert.ok(await erase.isDisabled());
	await alice.getByRole('dialog').getByRole('textbox').fill('best-deals');
	await shot(alice, 'erase');
	await erase.click();
	await alice.getByText(/^Erased, \d+ events in all/).waitFor({ timeout: 60_000 });
	await alice.goto(`${at}/room?name=post-1`);
	await alice.getByRole('listitem').filter({ hasText: 'What a good read' }).first().waitFor();
	assert.equal(await alice.getByText('best-deals').count(), 0);
	await alice.getByRole('link', { name: 'Staff log' }).click();
	await alice.getByRole('row', { name: /alice.*Erased a participant/i }).first().waitFor();
	await alice.getByRole('link', { name: 'Data', exact: true }).click();
	const [all] = await Promise.all([alice.waitForEvent('download'), alice.getByRole('button', { name: 'Export', exact: true }).click()]);
	assert.match(readFileSync(await all.path(), 'utf8'), /"kind":"end"[^\n]*\n$/);
	await shot(alice, 'data', true);
	console.log('ok: she exports what a participant wrote and erases them, and exports everything');

	// One room of that goes into another, with who wrote it and when, and only once.
	await alice.goto(`${at}/rooms`);
	await alice.getByRole('link', { name: 'Import', exact: true }).click();
	await alice.getByText(/This board keeps messages for 90 days/).waitFor();
	for (const [imported, there] of [[true, false], [false, true]]) {
		await alice.getByLabel('Room', { exact: true }).fill('moved');
		await alice.getByLabel('File', { exact: true }).setInputFiles({ name: 'export.ndjson', mimeType: 'application/x-ndjson', buffer: readFileSync(await all.path()) });
		const which = alice.getByLabel('Room in the file');
		await which.selectOption({ label: await which.locator('option', { hasText: /^post-1: / }).first().innerText() });
		await alice.getByRole('button', { name: 'Import into the room' }).click();
		await alice.getByRole('heading', { name: 'The import is done' }).waitFor();
		const stat = async (label: string) => Number(await alice.locator('.stat', { hasText: label }).locator('.value').innerText());
		assert.equal((await stat('Imported')) > 5, imported);
		assert.equal((await stat('Already there')) > 5, there);
		assert.equal(await stat('Without their message'), 0);
		if (imported) await shot(alice, 'import', true);
		if (imported) await alice.reload();
	}
	await alice.getByRole('link', { name: 'Open the room moved' }).click();
	await alice.getByRole('listitem').filter({ hasText: 'What a good read' }).filter({ hasText: 'Jo' }).first().waitFor();
	await alice.getByRole('link', { name: 'Staff log' }).click();
	await alice.getByRole('row', { name: /alice.*Imported history.*moved/ }).first().waitFor();
	console.log('ok: she imports a room of the export into a new one, and once more without writing anything twice');

	// The operator sees everybody, closes a tenant and reopens it.
	const olga = await person(browser, 'ops', 'olga');
	await olga.goto('https://ops.flux.localhost:18443/');
	await olga.getByRole('region', { name: 'Tenants' }).getByRole('link', { name: 'acme' }).waitFor();
	await shot(olga, 'tenants');
	await olga.getByRole('region', { name: 'Tenants' }).getByRole('link', { name: 'acme' }).click();
	await olga.getByRole('button', { name: 'Close…' }).waitFor();
	await olga.getByRole('img', { name: /Events a day/ }).waitFor();
	await shot(olga, 'tenant', true);
	await olga.getByRole('button', { name: 'Close…' }).click();
	await olga.getByRole('dialog').getByRole('textbox').fill('acme');
	await olga.getByRole('button', { name: 'Close the tenant' }).click();
	await olga.getByRole('button', { name: 'Reopen…' }).click();
	await olga.getByRole('button', { name: 'Reopen the tenant' }).click();
	await olga.getByRole('button', { name: 'Close…' }).waitFor();
	await olga.getByRole('button', { name: 'Replace the secret…' }).click();
	await shot(olga, 'rotate');
	await olga.getByRole('dialog').getByRole('textbox').fill('acme');
	await olga.getByRole('dialog').getByRole('button', { name: 'Replace the secret' }).click();
	await olga.getByRole('dialog').waitFor({ state: 'detached' });
	await olga.getByRole('link', { name: 'Boards' }).click();
	await olga.getByRole('link', { name: 'The journal' }).click();
	await olga.getByRole('link', { name: 'Rooms', exact: true }).click();
	await olga.getByRole('link', { name: 'post-2' }).waitFor();
	await olga.getByRole('link', { name: 'Usage and servers' }).click();
	await olga.getByText('NATS, shared with other servers').waitFor();
	await shot(olga, 'deployment', true);
	console.log('ok: olga sees every tenant, closes one and reopens it, and sees the servers');

	await olga.getByRole('link', { name: 'Activity of tenants' }).click();
	await olga.getByRole('region', { name: 'Busiest tenants' }).getByRole('link', { name: 'acme' }).waitFor();
	await shot(olga, 'activity', true);
	await olga.getByRole('region', { name: 'Busiest tenants' }).getByRole('link', { name: 'acme' }).click();
	await olga.getByRole('img', { name: /Messages a day/ }).waitFor();
	console.log('ok: olga sees which tenants are busy, and opens the analytics of one');

	// What a tenant uses and is to pay, on the smallest plan and when nobody pays.
	const call = (page: Page, method: string, body: unknown) => page.evaluate(async ([method, body]) => (await fetch(`/flux.${method}`, { method: 'POST', headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' }, body: JSON.stringify(body) })).json(), [method, body] as const);
	const eventually = async (what: string, is: () => Promise<boolean>) => {
		for (let i = 0; i < 40; i++) {
			if (await is()) return;
			await alice.waitForTimeout(1500);
		}
		assert.fail(what);
	};
	const origin = new URL(alice.url()).origin;
	const me = Buffer.from((await call(alice, 'StaffService/Me', {})).tenant as string, 'base64').toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
	const standing = async () => (await call(alice, 'BillingService/Get', {})).standing;
	await eventually('nothing was read', async () => Number((await standing()).monthEvents?.used ?? 0) > 10);
	levyan('plan', 'assign', '--workspace', me, '--yes', 'flux', 'free');
	await eventually('the plan is not in effect', async () => !(await standing()).features.files);
	await call(alice, 'BoardService/Add', { alias: 'corner', name: 'The corner', publicRead: true });
	const corner = Buffer.from((await call(alice, 'BoardService/List', {})).items.find((b: { alias: string }) => b.alias === 'corner').id as string, 'base64').toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
	await alice.goto(`${origin}/boards/${corner}/settings`);
	await alice.getByText('Your plan does not include this.').first().waitFor();
	assert.ok(await alice.getByLabel('Let messages carry files').isDisabled());
	assert.ok(!(await alice.getByLabel('Search', { exact: true }).isDisabled()));
	levyan('grant', 'add', '--workspace', me, '--limit', '10', '--yes', 'flux', 'flux.quota.events');
	await eventually('the quota is not in effect', async () => (await standing()).monthEvents.quota === '10');
	await alice.goto(`${origin}/billing`);
	await alice.getByText('You have reached a limit of your plan').waitFor();
	await alice.getByRole('heading', { name: 'Plan: Free' }).waitFor();
	await alice.getByText('This month so far').waitFor();
	await shot(alice, 'billing', true);
	console.log('ok: alice sees her plan, what she uses and what it comes to');

	// She has the page open while it happens.
	await alice.goto(`${origin}/start?board=${corner}`);
	const corners = alice.locator('.tried flux-comments');
	await corners.getByLabel('Write a comment').fill('Can I write?');
	levyan('grant', 'add', '--workspace', me, '--on', '--yes', 'flux', 'flux.readonly');
	const max = await visitor(corner, `max-${randomUUID()}`, 'Max');
	let last = await max.send('talk', { body: 'And on' });
	await eventually('it is not read-only', async () => {
		last = await max.send('talk', { body: 'And on' });
		return last.status === 403;
	});
	assert.deepEqual([last.body.error.code, last.body.error.reason], ['restricted', 'billing']);
	await corners.getByRole('button', { name: 'Post', exact: true }).click();
	await alice.getByRole('alert').getByText('Read-only for now', { exact: true }).waitFor();
	// The browser says as well that the post was refused, which is what was wanted.
	excuse('alice', '403');
	await shot(alice, 'billing-refused', true);
	await alice.reload();
	await corners.getByText(/^Writing is paused on this site/).first().waitFor();
	await olga.getByRole('link', { name: 'Billing of tenants' }).click();
	await olga.getByRole('row', { name: /acme.*Read-only/ }).waitFor();
	await shot(olga, 'accounts', true);
	for (const [tenant, who, name, path] of [['acme', 'alice', 'ko-billing', '/billing'], ['ops', 'olga', 'ko-accounts', '/accounts']] as const) {
		const page = await person(browser, tenant, who, 'ko-KR');
		for (const width of [1280, 390]) {
			await page.setViewportSize({ width, height: 860 });
			await page.goto(new URL(path, page.url()).href);
			await page.locator('.stats, table').first().waitFor();
			await page.waitForLoadState('networkidle');
			await shot(page, width === 390 ? `${name}-narrow` : name, true);
			const wide = await page.evaluate(() => document.documentElement.scrollWidth);
			assert.ok(wide <= width, `${path} is ${wide} wide in a window of ${width}`);
		}
		await page.context().close();
	}
	for (const line of levyan('grant', 'ls', '--workspace', me, 'flux').split('\n')) if (/\toperator\t/.test(line)) levyan('grant', 'end', '--yes', line.split(/\s/)[0] as string);
	levyan('plan', 'assign', '--workspace', me, '--yes', 'flux', 'pro');
	await eventually('it is still read-only', async () => (await max.send('talk', { body: 'And on' })).status === 200);
	await alice.goto(`${origin}/start?board=${corner}`);
	await corners.getByLabel('Write a comment').fill('Now I can');
	await corners.getByRole('button', { name: 'Post', exact: true }).click();
	await alice.getByText('It arrived').waitFor();
	await call(alice, 'BoardService/Erase', { id: Buffer.from(corner.replaceAll('-', ''), 'hex').toString('base64') });
	console.log('ok: read-only while nobody pays, and not any more after');

	// Korean, from the browser's own choice, and no page of it wider than its window.
	const korean = await person(browser, 'acme', 'alice', 'ko-KR');
	assert.equal(await korean.evaluate(() => document.documentElement.lang), 'ko');
	await jo.send('post-3', { body: '좋은 글 잘 읽었습니다. 다음 편은 언제 올라오나요?' });
	const pages: [string, string][] = [['ko-boards', '/boards'], ['ko-board', `/boards/${board}`], ['ko-board-settings', `/boards/${board}/settings`], ['ko-rooms', `/boards/${board}/rooms`], ['ko-guard', `/boards/${board}/guard`], ['ko-blocklist', `/boards/${board}/blocklist`], ['ko-room', `/boards/${board}/room?name=post-1`], ['ko-import', `/boards/${board}/import?name=post-1`], ['ko-emoji', `/boards/${board}/emoji`], ['ko-lunch', `/boards/${board}/room?name=lunch`], ['ko-keys', '/keys'], ['ko-held', '/held'], ['ko-reports', '/reports'], ['ko-participants', '/participants'], ['ko-bans', '/bans'], ['ko-roles', '/roles'], ['ko-analytics', '/analytics'], ['ko-board-analytics', `/boards/${board}/analytics`], ['ko-usage', '/usage'], ['ko-log', '/log'], ['ko-changes', '/changes'], ['ko-staff', '/staff'], ['ko-webhooks', '/webhooks'], ['ko-search', '/search?q=의자'], ['ko-data', '/data'], ['ko-start', `/start?board=${board}`], ['ko-participant', `/participants/${jo.id}`]];
	for (const width of [1280, 390]) {
		await korean.setViewportSize({ width, height: 860 });
		for (const [name, path] of pages) {
			await korean.goto(new URL(path, korean.url()).href);
			await korean.locator('main h1').waitFor();
			await korean.waitForLoadState('networkidle');
			if (await korean.getByRole('alert').count()) {
				await korean.reload();
				await korean.waitForLoadState('networkidle');
			}
			await shot(korean, width === 390 ? `${name}-narrow` : name, true);
			const wide = await korean.evaluate(() => document.documentElement.scrollWidth);
			assert.ok(wide <= width, `${path} is ${wide} wide in a window of ${width}`);
			assert.equal(await korean.getByRole('alert').count(), 0, `${path} has something to complain of`);
		}
	}
	await korean.setViewportSize({ width: 1280, height: 860 });
	await korean.goto(new URL('/webhooks', korean.url()).href);
	await korean.getByLabel('언어').selectOption('en');
	await korean.getByRole('heading', { name: 'Webhooks' }).waitFor();
	await korean.reload();
	await korean.getByRole('heading', { name: 'Webhooks' }).waitFor();
	console.log('ok: in Korean by itself, nothing overflows, and English is remembered');

	// Dark, and narrow.
	await alice.goto(`${at}/room?name=post-1`);
	await alice.getByLabel('Theme').selectOption('dark');
	await alice.getByRole('listitem').first().waitFor();
	await shot(alice, 'dark');
	await alice.goto(`${new URL(alice.url()).origin}/analytics`);
	await alice.getByRole('img', { name: /Messages a day/ }).waitFor();
	await shot(alice, 'dark-analytics', true);
	await alice.goto(`${at}/room?name=post-1`);
	await alice.getByRole('listitem').first().waitFor();
	await alice.setViewportSize({ width: 390, height: 800 });
	assert.ok((await alice.evaluate(() => document.documentElement.scrollWidth)) <= 390, 'the page is wider than a phone');
	await shot(alice, 'narrow');

	// Deleting the board, and leaving.
	await alice.setViewportSize({ width: 1280, height: 860 });
	await alice.goto(`${at}/settings`);
	await alice.getByRole('button', { name: 'Delete the board…' }).click();
	await alice.getByRole('dialog').getByRole('textbox').fill('journal');
	await alice.getByRole('dialog').getByRole('button', { name: 'Delete the board' }).click();
	await alice.getByRole('heading', { name: 'Boards' }).waitFor();
	await alice.getByRole('row', { name: /demo/ }).waitFor();
	assert.equal(await alice.getByRole('row', { name: /The journal/ }).count(), 0);
	await alice.getByRole('button', { name: 'Sign out' }).click();
	await alice.locator('input[name=alias]').waitFor();
	console.log('ok: she deletes the board and signs out');

	// A customer has left: everything of theirs goes. Last, as nothing is left to look at.
	await olga.getByRole('link', { name: 'Tenants' }).first().click();
	await olga.getByRole('region', { name: 'Tenants' }).getByRole('link', { name: 'acme' }).click();
	await olga.getByRole('button', { name: 'Remove messages…' }).click();
	const tenant = olga.url().split('/').at(-1) ?? '';
	await olga.getByRole('dialog').getByRole('textbox').fill(tenant);
	await shot(olga, 'purge');
	await olga.getByRole('dialog').getByRole('button', { name: 'Remove everything' }).click();
	await olga.getByText(/^Everything is removed\./).waitFor({ timeout: 90_000 });
	console.log('ok: olga removes the messages of a tenant');

	assert.deepEqual(complaints, []);
} catch (e) {
	for (const c of browser.contexts()) for (const p of c.pages()) if (shots) await p.screenshot({ path: `${shots}/failed-${c.pages().indexOf(p)}-${browser.contexts().indexOf(c)}.png` });
	if (complaints.length) console.error(complaints.join('\n'));
	throw e;
} finally {
	await browser.close();
}
