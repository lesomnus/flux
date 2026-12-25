// Opens the pages of examples/ssr and examples/next-style in a browser, with JavaScript and
// without: the comments are there at once, nothing is read twice, and nothing moves.
//
//   npm run build && npm run ssr -w @lesomnus/flux-elements
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createFlux } from '@lesomnus/flux';
import { renderComments } from '@lesomnus/flux-server';
import { browser, browserName, close, fake, problems } from './site.ts';

/** Google calls 0.1 good. */
const SHIFT = 0.01;

process.env['FLUX_URL'] = fake.url;
process.env['FLUX_BOARD'] = 'blog';
process.env['PORT'] = '0';

const [ada, grace] = ['Ada', 'Grace'].map((name) => createFlux({ url: fake.url, board: 'blog', seed: name, name }));
const post = ada!.room('hello');
await post.send('The oldest one.');
const first = await post.send('See https://example.com/docs for more.\nIt has two lines.');
await grace!.room('hello').send({ body: '<b>A reply</b>', thread: first.id });
await grace!.room('hello').react(first, '👍');
await grace!.room('second').send('Elsewhere');
// The clients of the visitors that wrote are not among those who read.
ada!.close();
grace!.close();

const start = async (path: string) => {
	const { server } = (await import(path)) as { server: Server };
	if (!server.listening) await new Promise((r) => server.once('listening', r));
	return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
};
const plain = await start('../../../examples/ssr/src/server.ts');
const next = await start('../../../examples/next-style/serve.ts');

/** Has the page say how far its content moved, which only Chromium does. */
const watch = () => {
	const w = window as any;
	w.moved = 0;
	new PerformanceObserver((l) => {
		for (const e of l.getEntries() as any[]) w.moved += e.value;
	}).observe({ type: 'layout-shift', buffered: true });
};

async function visit(url: string, o: Record<string, unknown> = {}, before?: (page: any) => Promise<void>) {
	const context = await browser.newContext({ viewport: { width: 640, height: 900 }, ...o });
	const page = await context.newPage();
	page.setDefaultTimeout(8_000);
	page.on('pageerror', (e: Error) => problems.push(`${url}: ${e}`));
	page.on('console', (m: any) => m.type() === 'error' && !/favicon|404/.test(m.text()) && problems.push(`${url}: ${m.text()}`));
	if (browserName === 'chromium' && o['javaScriptEnabled'] !== false) await page.addInitScript(watch);
	await before?.(page);
	await page.goto(url);
	return page;
}
/** What browsers ask of flux from here on. */
const listen = () => {
	const from = fake.requests.length;
	return () => fake.requests.slice(from).filter((r) => !r.startsWith('OPTIONS'));
};
const moved = async (page: any, what: string) => {
	if (browserName !== 'chromium') return;
	await page.waitForTimeout(300);
	const n = (await page.evaluate('window.moved')) as number;
	console.log(`${what}: a layout shift of ${n.toFixed(4)}`);
	assert.ok(n < SHIFT, `${what} moved by ${n}`);
};
const texts = (page: any, selector: string) => page.locator(selector).evaluateAll((els: Element[]) => els.map((e) => e.textContent));
const said = ['See https://example.com/docs for more.\nIt has two lines.', '<b>A reply</b>', 'The oldest one.'];

// Without JavaScript.
{
	const page = await visit(`${plain.url}/posts/hello`, { javaScriptEnabled: false });
	assert.deepEqual(await texts(page, 'flux-comments .body'), said);
	assert.ok(await page.locator('flux-comments .body').first().isVisible());
	assert.equal(await page.locator('flux-comments h2').textContent(), '3 comments');
	for (const gone of ['form', 'select', '#acts-x', 'button:not(.chip)']) {
		for (const el of await page.locator(`flux-comments ${gone}`).all()) assert.ok(!(await el.isVisible()), `${gone} is of no use here`);
	}
	assert.ok(await page.locator('flux-comments .chip').isVisible());
	const hue = await page.locator('flux-comments .avatar').first().evaluate((e: Element) => getComputedStyle(e).getPropertyValue('--hue'));
	assert.match(hue, /^\d+$/);
	await page.goto(plain.url);
	assert.deepEqual(await texts(page, 'flux-count'), ['3 comments', '1 comment']);
	await page.goto(`${next.url}/posts/hello`);
	assert.deepEqual(await texts(page, 'main section > ol > li > p'), [said[0], said[2]]);
	await page.context().close();
	console.log('without JavaScript: everything is there');
}

// With it. The server reads, and the browser does not.
{
	const asked = listen();
	let served: string[] = [];
	const page = await visit(`${plain.url}/posts/hello`, {}, async (p) => {
		// Somebody writes before the script is there.
		await p.route('**/flux-elements.iife.js', async (route: any) => {
			served = asked();
			await p.locator('flux-comments textarea').fill('typed early');
			await p.evaluate(() => {
				const w = window as any;
				w.was = [...document.querySelector('flux-comments')!.shadowRoot!.querySelectorAll('*')].filter((e) => !['STYLE', 'NOSCRIPT'].includes(e.tagName));
			});
			await route.continue();
		});
	});
	await page.waitForFunction(() => document.querySelector('flux-comments')!.matches(':defined'));
	await page.waitForFunction(() => document.querySelector('flux-comments')!.shadowRoot!.querySelector('style') === null);
	await moved(page, 'the element');
	assert.equal(served.length, 3, `the server reads the room, a page and a thread: ${served}`);
	assert.deepEqual(asked(), served, 'the browser read what it had');
	assert.deepEqual(await texts(page, 'flux-comments .body'), said);
	const kept = await page.evaluate(() => {
		const now = new Set(document.querySelector('flux-comments')!.shadowRoot!.querySelectorAll('*'));
		return ((window as any).was as Element[]).filter((e) => !now.has(e)).map((e) => e.outerHTML);
	});
	assert.deepEqual(kept, [], 'elements were made anew');
	assert.equal(await page.locator('flux-comments textarea').inputValue(), 'typed early');

	// Put in by a script, as a framework does when it goes to another page, the template is none
	// that a browser reads. What is next to it still is.
	const html = /<flux-comments.*<\/flux-comments>/s.exec(await (await fetch(`${plain.url}/posts/hello`)).text())![0];
	const inserted = await page.evaluate(async (html: string) => {
		const div = document.createElement('div');
		div.innerHTML = html;
		document.body.append(div);
		await new Promise((r) => setTimeout(r, 300));
		const bodies = [...div.firstElementChild!.shadowRoot!.querySelectorAll('.body')].map((e) => e.textContent);
		div.remove();
		return bodies;
	}, html);
	assert.deepEqual(inserted, said);
	assert.equal(asked().length, 6, 'that is the server, once more');

	// And it works as ever.
	await page.locator('flux-comments [part~=submit]').first().click();
	await page.locator('flux-comments .body', { hasText: 'typed early' }).waitFor();
	await page.locator('flux-comments h2', { hasText: '4 comments' }).waitFor();
	await page.locator('flux-comments [id^=replies-]').click();
	assert.equal(await page.locator('flux-comments .replies').count(), 0);

	// Now the visitor is known, and has something of their own there: it is read again.
	const again = listen();
	await page.reload();
	await page.locator('flux-comments .badge', { hasText: /you/i }).waitFor();
	await moved(page, 'the element, for a visitor who was here before');
	assert.ok(again().some((r) => r.startsWith('POST /v1/session')));
	await page.context().close();
}

// Markup, a poll and a preview are drawn alike by both.
{
	const flux = createFlux({ url: fake.url, board: 'rich', seed: 'Ada', name: 'Ada' });
	const room = flux.room('rich');
	const m = await room.send('**bold** ||secret||\n\n- one\n- two\n\n```\ncode\n```\nhttps://example.com/a');
	fake.preview('rich', 'rich', m.id, [{ url: 'https://example.com/a', title: 'A page', description: 'About it.' }]);
	const asked = await room.send({ body: 'Lunch?', poll: { options: ['yes', 'no'] } });
	await room.vote(asked, 0);
	flux.close();
	const { html } = await renderComments({ url: fake.url, board: 'rich', room: 'rich' });
	const server = createServer((_, res) => {
		res.setHeader('Content-Type', 'text/html').end(`<!doctype html><meta charset="utf-8"><title>t</title>${html}<script src="${plain.url}/flux-elements.iife.js" defer></script>`);
	});
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	const page = await visit(url, {}, async (p) => {
		await p.route('**/flux-elements.iife.js', async (route: any) => {
			await p.evaluate(() => {
				(window as any).was = [...document.querySelector('flux-comments')!.shadowRoot!.querySelectorAll('.message *')];
			});
			await route.continue();
		});
	});
	await page.waitForFunction(() => document.querySelector('flux-comments')!.shadowRoot!.querySelector('style') === null);
	await moved(page, 'markup and a poll');
	const kept = await page.evaluate(() => {
		const was = (window as any).was as Element[];
		return { was: was.length, gone: was.filter((e) => !e.isConnected).map((e) => e.outerHTML) };
	});
	assert.ok(kept.was > 30, String(kept.was));
	assert.deepEqual(kept.gone, [], 'elements were made anew');
	assert.equal(await page.locator('.body strong').textContent(), 'bold');
	assert.equal(await page.locator('.option').first().textContent(), 'yes1 · 100%');
	await page.locator('.option', { hasText: 'no' }).click();
	await page.locator('.option[aria-pressed=true]', { hasText: 'no' }).waitFor();
	await page.context().close();
	server.close();
}

{
	const asked = listen();
	const page = await visit(`${plain.url}/`);
	await page.locator('flux-count span').first().waitFor();
	await moved(page, 'the list with counts');
	assert.deepEqual(await texts(page, 'flux-count span').catch(() => []), ['4 comments', '1 comment']);
	assert.equal(asked().length, 2, 'the server counts with one call, and the browser with one');
	await page.context().close();
}

{
	let served = -1;
	const asked = listen();
	const page = await visit(`${next.url}/posts/hello`, {}, async (p) => {
		await p.route('**/entry-client.tsx', (route: any) => {
			served = asked().length;
			return route.continue();
		});
	});
	await page.locator('textarea').fill('from React');
	await page.waitForFunction(() => Object.keys(document.querySelector('textarea')!).some((k) => k.startsWith('__react')));
	await moved(page, 'React');
	assert.equal(served, 4, 'the server reads the room, a page, a thread and the counts');
	assert.equal(asked().length, served, `the browser read what it had: ${asked()}`);
	await page.context().close();
}

plain.server.close();
next.server.close();
await close();
assert.deepEqual(problems, []);
console.log('ok');
process.exit(0);
