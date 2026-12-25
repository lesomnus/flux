// What a customer, their moderator and the operator do in the console, in a
// browser, against the running stack of run.sh. SHOTS=dir keeps pictures of the
// main pages.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { type Browser, chromium, type Page } from 'playwright';

const messages = process.env.FLUX_CONSOLE_MESSAGE_SERVER ?? 'http://localhost:18490';
const shots = process.env.SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const complaints: string[] = [];

async function person(browser: Browser, tenant: string, alias: string): Promise<Page> {
	const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 860 } });
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	page.on('pageerror', (e) => complaints.push(`${alias}: ${e.message}`));
	page.on('console', (m) => {
		// The first Me of somebody who is not signed in is a 401, and that is said here.
		if (m.type() === 'error' && !m.text().includes('401')) complaints.push(`${alias}: ${m.text()}`);
	});
	// Somewhere inside, to see that the way in comes back to it.
	await page.goto(`https://${tenant}.flux.localhost:18443/boards?from=link`);
	await page.locator('input[name=alias]').fill(alias);
	await page.locator('input[name=password]').fill('correct horse battery staple');
	await page.locator('button[type=submit]').click();
	await page.waitForURL(`https://${tenant}.flux.localhost:18443/boards?from=link`);
	await page.getByRole('heading', { name: 'Boards' }).waitFor();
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
	const send = (room: string, v: Record<string, unknown>) => post(`/v1/boards/${board}/rooms/${encodeURIComponent(room)}/events`, { id: randomUUID(), type: 'm.message', ...v }, s.body.token);
	return { id: s.body.participant.id as string, send };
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
	await alice.getByRole('button', { name: 'Make the board' }).click();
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

	// Visitors write, by the id that the console shows.
	const jo = await visitor(board, `jo-${randomUUID()}`, 'Jo');
	const spam = await visitor(board, `spam-${randomUUID()}`, 'best-deals');
	const first = await jo.send('post-1', { body: 'What a good read. I would like to hear more about how the second part came to be.' });
	assert.equal(first.status, 200, JSON.stringify(first.body));
	await jo.send('post-1', { body: 'And a question: is there a feed?', thread: first.body.event.id });
	await spam.send('post-1', { type: 'm.reaction', target: first.body.event.id, key: '👍' });
	await spam.send('post-1', { body: 'BUY NOW cheap watches https://example.com' });
	for (const room of ['post-2', 'post-3', '2027/01/a-new-year']) await jo.send(room, { body: `About ${room}` });

	// An announcement room, set up before anybody writes: a visitor may not write in it.
	const at = `${new URL(alice.url()).origin}/boards/${board}`;
	await alice.goto(`${at}/rooms`);
	await alice.getByRole('link', { name: 'post-1' }).waitFor();
	await alice.getByRole('button', { name: 'Set up a room' }).click();
	await alice.getByRole('dialog').getByLabel('Name').fill('announcements');
	await shot(alice, 'room-set-up');
	await alice.getByRole('button', { name: 'Set it up' }).click();
	await alice.getByRole('button', { name: 'Back to what the board says' }).waitFor();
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
	await shot(mia, 'room', true);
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
	await mia.getByText('What they wrote').waitFor();
	await mia.getByRole('listitem').first().waitFor();
	await shot(mia, 'participant', true);
	console.log('ok: mia removes a message and bans who wrote it, and they are refused');

	// What staff did is in the log, by their names.
	await alice.getByRole('link', { name: 'Staff log' }).click();
	await alice.getByRole('row', { name: /mia.*Banned/i }).first().waitFor();
	await shot(alice, 'log');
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
	await olga.getByText('NATS, with other servers').waitFor();
	await shot(olga, 'deployment', true);
	console.log('ok: olga sees every tenant, closes one and reopens it, and sees the servers');

	// Dark, and narrow.
	await alice.goto(`${at}/room?name=post-1`);
	await alice.getByLabel('Colours').selectOption('dark');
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

	assert.deepEqual(complaints, []);
} catch (e) {
	for (const c of browser.contexts()) for (const p of c.pages()) if (shots) await p.screenshot({ path: `${shots}/failed-${c.pages().indexOf(p)}-${browser.contexts().indexOf(c)}.png` });
	if (complaints.length) console.error(complaints.join('\n'));
	throw e;
} finally {
	await browser.close();
}
