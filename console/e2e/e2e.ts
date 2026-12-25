// What a customer, their moderator and the operator do in the console, in a
// browser, against the running stack of run.sh. SHOTS=dir keeps pictures of the
// main pages.

import assert from 'node:assert/strict';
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
	return { id: s.body.participant.id as string, upload, send, read, pins, report };
}

const browser = await chromium.launch();
try {
	const alice = await person(browser, 'acme', 'alice');

	// What a run before this one left, on a stack that is kept.
	await alice.evaluate(async () => {
		const call = async (method: string, body: unknown) => (await fetch(`/flux.${method}`, { method: 'POST', headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' }, body: JSON.stringify(body) })).json();
		for (const b of (await call('BoardService/List', {})).items ?? []) if (b.alias === 'journal') await call('BoardService/Erase', { id: b.id });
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
	await shot(alice, 'board', true);
	await alice.getByRole('navigation').getByRole('link', { name: 'Boards' }).first().click();
	await alice.getByRole('row', { name: /The journal/ }).waitFor();
	await shot(alice, 'boards');
	console.log('ok: alice makes a board and sees it listed');

	// The board changes, and a second change on top of the first is not refused.
	await alice.goto(`${new URL(alice.url()).origin}/boards/${board}/settings`);
	await alice.getByLabel('Number of events').fill('5000');
	await alice.getByRole('button', { name: 'Save' }).click();
	await alice.getByText('Saved.').waitFor();
	await alice.getByLabel('Number of events').fill('6000');
	await alice.getByLabel('Description').fill('Under the articles');
	await alice.getByRole('button', { name: 'Save' }).click();
	await alice.getByText('Under the articles').first().waitFor();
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
		await context.close();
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
	await alice.getByRole('button', { name: 'Save' }).click();
	await alice.getByText('Saved.').waitFor();
	await alice.reload();
	await alice.getByLabel('Size of one file').waitFor();
	assert.deepEqual(
		[await alice.getByLabel('Size of one file').inputValue(), await alice.getByLabel('Files in one message').inputValue(), await alice.getByLabel('Allowed types').inputValue(), await alice.getByRole('group', { name: 'Who may upload' }).getByLabel(/^Anyone/).isChecked(), await alice.getByLabel('Search', { exact: true }).isChecked()],
		['2', '3', 'image/*\ntext/plain', true, true],
	);
	await shot(alice, 'board-files', true);
	console.log('ok: she turns on files and search, and finds them as she left them');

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
	const shown = await jo.send('post-1', { body: '회의실의자를 새로 바꾼 모습입니다. This is how it looks now.', files: [{ id: up.body.file.id }] });
	assert.equal(shown.status, 200, JSON.stringify(shown.body));

	// An announcement room, set up before anybody writes: a visitor may not write in it.
	const at = `${new URL(alice.url()).origin}/boards/${board}`;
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
	await alice.getByRole('button', { name: 'Make the secret' }).click();
	assert.match(await alice.getByLabel('Secret', { exact: true }).inputValue(), /^fxs_/);
	await alice.getByRole('button', { name: 'Done' }).click();
	await alice.getByRole('row', { name: /The web backend/ }).waitFor();
	await shot(alice, 'keys', true);
	console.log('ok: she gives a role and issues a key');

	// The moderator removes, mutes and bans, and has no more than that.
	const mia = await person(browser, 'acme', 'mia');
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

	await row.getByRole('button', { name: 'Remove' }).click();
	await mia.getByLabel('Reason').fill('spam');
	await mia.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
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
	await alice.getByRole('button', { name: 'Save' }).click();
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
	assert.ok((await jo.read('post-3')).some((e) => e.body?.startsWith('May I')), 'an approved message is not read');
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
	await alice.getByRole('button', { name: 'Save' }).click();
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

	// A plan that is too small: told first, read-only once far over, and good again when it is raised.
	const call = (page: Page, method: string, body: unknown) => page.evaluate(async ([method, body]) => (await fetch(`/flux.${method}`, { method: 'POST', headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' }, body: JSON.stringify(body) })).json(), [method, body] as const);
	const acmeId = (await call(alice, 'StaffService/Me', {})).tenant as string;
	await call(olga, 'TenantPlanService/Assign', { tenant: { id: acmeId } });
	for (const p of (await call(olga, 'PlanService/List', {})).items ?? []) await call(olga, 'PlanService/Erase', { id: p.id });
	for (const b of (await call(alice, 'BoardService/List', {})).items ?? []) if (b.alias === 'corner') await call(alice, 'BoardService/Erase', { id: b.id });
	await alice.goto(`${new URL(alice.url()).origin}/boards/new`);
	await alice.getByLabel('Alias').fill('corner');
	await alice.getByLabel('Name', { exact: true }).fill('The corner');
	await alice.getByLabel('Public reading').check();
	await alice.getByRole('button', { name: 'Create the board' }).click();
	await alice.getByRole('heading', { name: /The corner/ }).waitFor();
	const corner = alice.url().split('/').at(-1) ?? '';
	const cornerAt = `${new URL(alice.url()).origin}/boards/${corner}`;
	const max = await visitor(corner, `max-${randomUUID()}`, 'Max');
	assert.equal((await max.send('talk', { body: 'Hello' })).status, 200);

	// Usage is written every 10 s and read every 3 s, so what it says at rest is all there is.
	let used = -1;
	for (let i = 0; i < 20; i++) {
		const now = Number((await call(alice, 'UsageService/Get', {})).monthEvents?.used ?? 0);
		if (now > 0 && now === used) break;
		used = now;
		await alice.waitForTimeout(12_000);
	}
	const quota = Math.floor(used / 1.1);
	await olga.getByRole('link', { name: 'Plans', exact: true }).click();
	await olga.getByText('No plans yet').waitFor();
	await olga.getByRole('link', { name: 'New plan' }).click();
	await olga.getByLabel('Alias').fill('small');
	await olga.getByLabel('Name', { exact: true }).fill('Small');
	await olga.getByLabel('Description').fill('For one blog with some readers.');
	await olga.getByLabel('Events this month').fill(String(quota));
	await olga.getByLabel('Stored messages', { exact: true }).fill('1');
	await olga.getByLabel('Stored files', { exact: true }).fill('5');
	await olga.getByRole('textbox', { name: 'Boards' }).fill('5');
	await olga.getByLabel('Make a tenant that is far over read-only').check();
	for (const f of ['Files', 'Webhooks']) await olga.getByLabel(f, { exact: true }).uncheck();
	await shot(olga, 'plan-new', true);
	await olga.getByRole('button', { name: 'Create the plan' }).click();
	await olga.getByRole('region', { name: 'Tenants and their usage' }).getByRole('link', { name: 'acme' }).click();
	await olga.getByLabel('Plan', { exact: true }).selectOption({ label: 'Small' });
	await olga.getByRole('button', { name: 'Assign the plan' }).click();
	await olga.getByText('Saved.').waitFor();
	await alice.goto(`${cornerAt}/settings`);
	await alice.getByText('You are over a limit of your plan').waitFor();
	assert.ok(await alice.getByLabel('Let messages carry files').isDisabled());
	assert.ok(!(await alice.getByLabel('Search', { exact: true }).isDisabled()));
	await shot(alice, 'plan-over', true);
	await alice.getByRole('link', { name: 'Webhooks' }).click();
	assert.ok(await alice.getByRole('button', { name: 'New webhook' }).isDisabled());
	assert.equal((await max.send('talk', { body: 'Still here' })).status, 200, 'a tenant that is only over was refused');
	console.log('ok: olga makes a small plan, and alice is told that she is over it while all goes on');

	await alice.goto(`${new URL(alice.url()).origin}/start?board=${corner}`);
	const corners = alice.locator('.tried flux-comments');
	await corners.getByText('No comments yet').waitFor();
	const until = async (want: number, what: string) => {
		let v = await max.send('talk', { body: 'And on' });
		for (let i = 0; i < 60 && v.status !== want; i++) {
			await alice.waitForTimeout(1500);
			v = await max.send('talk', { body: 'And on' });
		}
		assert.equal(v.status, want, `${what}: ${JSON.stringify(v.body)}`);
		return v.body;
	};
	for (let i = 0; i < Math.min(15, Math.ceil(quota * 0.5)); i++) await max.send('talk', { body: `Message ${i}` });
	const stop = await until(403, 'a tenant far over was never refused');
	assert.deepEqual([stop.error.code, stop.error.reason], ['restricted', 'quota']);
	await corners.getByLabel('Write a comment').fill('Can I write?');
	await corners.getByRole('button', { name: 'Post', exact: true }).click();
	await alice.getByRole('alert').getByText('Read-only for now', { exact: true }).waitFor();
	// The browser says as well that the post was refused, which is what was wanted.
	const said = complaints.findIndex((c) => c.startsWith('alice') && c.includes('403'));
	assert.ok(said >= 0);
	complaints.splice(said, 1);
	await corners.getByText('You can read here, but not write.').waitFor();
	await shot(alice, 'plan-refused', true);
	assert.ok((await max.read('talk')).length > 0, 'a restricted board is not read');
	await alice.goto(`${new URL(alice.url()).origin}/plan`);
	await alice.getByText('Your boards are read-only').waitFor();
	await alice.getByRole('meter', { name: 'Events this month' }).waitFor();
	await shot(alice, 'plan', true);
	await alice.goto(`${cornerAt}/room?name=talk`);
	await alice.getByRole('listitem').filter({ hasText: 'Still here' }).getByRole('button', { name: 'Remove' }).click();
	await alice.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
	await alice.getByRole('listitem').filter({ hasText: 'Still here' }).waitFor({ state: 'detached' });
	await olga.getByRole('link', { name: 'Plans', exact: true }).click();
	await olga.getByRole('row', { name: /acme.*Far over a limit.*Read-only/ }).waitFor();
	await shot(olga, 'plans', true);
	const [csv] = await Promise.all([
		olga.waitForEvent('download'),
		(async () => {
			await olga.getByLabel('Month (UTC)').selectOption({ index: 0 });
			await olga.getByRole('button', { name: 'Download CSV' }).click();
		})(),
	]);
	assert.match(readFileSync(await csv.path(), 'utf8'), /^month,tenant,alias.*\r\n(.*\r\n)*.*,acme,[^,]*,small,\d+/);
	await olga.getByRole('link', { name: 'Tenants' }).first().click();
	await olga.getByRole('row', { name: /acme.*Far over a limit/ }).waitFor();
	await shot(olga, 'tenants');
	await olga.getByRole('region', { name: 'Tenants' }).getByRole('link', { name: 'acme' }).click();
	await olga.getByRole('img', { name: /Events a day/ }).waitFor();
	await shot(olga, 'tenant', true);
	for (const [who, pages] of [['alice', [['ko-plan', '/plan']]], ['olga', [['ko-plans', '/plans'], ['ko-plan-new', '/plans/new'], ['ko-tenant', new URL(olga.url()).pathname]]]] as const) {
		const page = await person(browser, who === 'alice' ? 'acme' : 'ops', who, 'ko-KR');
		for (const width of [1280, 390]) {
			await page.setViewportSize({ width, height: 860 });
			for (const [name, path] of pages) {
				await page.goto(new URL(path, page.url()).href);
				await page.locator('main h1').waitFor();
				await page.waitForLoadState('networkidle');
				await shot(page, width === 390 ? `${name}-narrow` : name, true);
				const wide = await page.evaluate(() => document.documentElement.scrollWidth);
				assert.ok(wide <= width, `${path} is ${wide} wide in a window of ${width}`);
				assert.equal(await page.getByRole('alert').count(), 0, `${path} has something to complain of`);
			}
		}
		await page.context().close();
	}
	console.log('ok: far over it the board is read-only, the tag says so, and alice still removes a message');

	await olga.getByRole('link', { name: 'Plans', exact: true }).click();
	await olga.getByRole('link', { name: 'Small' }).click();
	await olga.getByLabel('Events this month').fill('100000');
	await olga.getByRole('button', { name: 'Save' }).click();
	await olga.getByRole('row', { name: /acme.*Within the plan/ }).waitFor();
	await until(200, 'the plan was raised and writes are still refused');
	await alice.goto(`${new URL(alice.url()).origin}/start?board=${corner}`);
	await corners.getByLabel('Write a comment').fill('Now I can');
	await corners.getByRole('button', { name: 'Post', exact: true }).click();
	await alice.getByText('It arrived').waitFor();
	assert.equal(await alice.getByText(/a limit of your plan/).count(), 0);
	await call(olga, 'TenantPlanService/Assign', { tenant: { id: acmeId } });
	await call(alice, 'BoardService/Erase', { id: Buffer.from(corner.replaceAll('-', ''), 'hex').toString('base64') });
	console.log('ok: olga raises the plan and visitors write again');

	// Korean, from the browser's own choice, and no page of it wider than its window.
	const korean = await person(browser, 'acme', 'alice', 'ko-KR');
	assert.equal(await korean.evaluate(() => document.documentElement.lang), 'ko');
	await jo.send('post-3', { body: '좋은 글 잘 읽었습니다. 다음 편은 언제 올라오나요?' });
	const pages: [string, string][] = [['ko-boards', '/boards'], ['ko-board', `/boards/${board}`], ['ko-board-settings', `/boards/${board}/settings`], ['ko-rooms', `/boards/${board}/rooms`], ['ko-blocklist', `/boards/${board}/blocklist`], ['ko-room', `/boards/${board}/room?name=post-1`], ['ko-keys', '/keys'], ['ko-held', '/held'], ['ko-reports', '/reports'], ['ko-participants', '/participants'], ['ko-bans', '/bans'], ['ko-roles', '/roles'], ['ko-usage', '/usage'], ['ko-log', '/log'], ['ko-changes', '/changes'], ['ko-staff', '/staff'], ['ko-webhooks', '/webhooks'], ['ko-search', '/search?q=의자'], ['ko-data', '/data'], ['ko-start', `/start?board=${board}`], ['ko-participant', `/participants/${jo.id}`]];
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
