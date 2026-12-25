// Uses both elements in a real browser, and takes the pictures in docs/.
//
//   npm run build && npm run browser -w @lesomnus/flux-elements
//
// Playwright is not among the dependencies: PLAYWRIGHT says where it is, when it
// cannot be imported by name. FLUX_SHOTS is another directory for the pictures.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createFlux, type Flux } from '@lesomnus/flux';
import { FakeServer, signUserToken } from '@lesomnus/flux-testing';

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const shots = process.env['FLUX_SHOTS'] ?? at('../docs');
await mkdir(shots, { recursive: true });
const { chromium } = (await import(process.env['PLAYWRIGHT'] ?? 'playwright')) as any;

const secret = 'a secret for tests, 32 bytes long';
const files = { upload: 'anyone' } as const;
const fake = await new FakeServer({
	boards: [
		{ id: 'blog', preset: 'comments', publicRead: true },
		{ id: 'chat', preset: 'chat', files, search: true },
		{ id: 'members', preset: 'comments', publicRead: true, write: 'users' },
	],
	keys: { test: secret },
}).start();

let html = '';
const bundle = await readFile(at('../dist/flux-elements.iife.js'));
const site = createServer((req, res) => {
	if (req.url === '/flux.js') return void res.setHeader('Content-Type', 'text/javascript').end(bundle);
	// The strictest policy that a page with it can have.
	const csp = `default-src 'none'; script-src 'self'; style-src 'self'; connect-src ${fake.url} ${fake.url.replace('http', 'ws')}; img-src ${fake.url} blob:; require-trusted-types-for 'script'`;
	res.setHeader('Content-Security-Policy', csp).setHeader('Content-Type', 'text/html; charset=utf-8').end(html);
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const home = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;

const clients: Flux[] = [];
const who = (board: string, sub: string, name: string, roles: string[] = []) => {
	const userToken = signUserToken('test', secret, { sub, name, roles, exp: Math.floor(Date.now() / 1000) + 3600 });
	const flux = createFlux({ url: fake.url, board, userToken });
	clients.push(flux);
	return { flux, userToken };
};

const browser = await chromium.launch();
const problems: string[] = [];
async function open(body: string, o: Record<string, unknown> = {}, lang = 'en', dir = 'ltr') {
	html = `<!doctype html><html lang="${lang}" dir="${dir}"><meta charset="utf-8"><title>t</title><script src="/flux.js" data-url="${fake.url}" defer></script><body>${body}</body></html>`;
	const context = await browser.newContext({ viewport: { width: 640, height: 760 }, deviceScaleFactor: 1.5, ...o });
	const page = await context.newPage();
	page.setDefaultTimeout(8_000);
	page.on('pageerror', (e: Error) => problems.push(String(e)));
	page.on('console', (m: any) => m.type() === 'error' && !/favicon|404|403/.test(m.text()) && problems.push(m.text()));
	await page.goto(home);
	return page;
}

const texts = {
	en: {
		names: ['Ada', 'Grace', 'Linus'],
		comments: ['Thank you for writing this up. The part about retention answered what I came for.', 'Is there more on this at https://example.com/docs?', 'I tried it on our site and it took five minutes.'],
		reply: 'Yes, the second half of that page is about it.',
		chat: ['Good morning!', 'The new build is up, please have a look.', 'It is much faster than yesterday.', 'Here is what it looks like now:', '@Ada could you check the numbers?', 'On it.'],
	},
	ko: {
		names: ['김하늘', '이도윤', '박서연'],
		comments: ['정리해 주셔서 감사합니다. 보관 기간에 대한 설명이 제가 찾던 내용이에요.', '더 자세한 내용은 https://example.com/docs 에 있나요?', '저희 사이트에 붙여 봤는데 5분 걸렸어요.'],
		reply: '네, 그 문서의 뒷부분에 나와 있어요.',
		chat: ['좋은 아침이에요!', '새 빌드 올렸으니 한번 봐 주세요.', '어제보다 훨씬 빨라졌네요.', '지금은 이렇게 보여요:', '@김하늘 숫자 좀 확인해 주실래요?', '지금 볼게요.'],
	},
};

const paint = await browser.newPage({ viewport: { width: 480, height: 270 } });
await paint.setContent('<body style="margin:0;height:100vh;background:linear-gradient(135deg,#2459d3,#0a7d5a 60%,#f2c14e)">');
const png: Buffer = await paint.screenshot();
await paint.close();

for (const [lang, t] of Object.entries(texts)) {
	const [ada, grace, linus] = t.names.map((name, i) => who('blog', `${lang}${i}`, name)) as ReturnType<typeof who>[];
	const post = (w: ReturnType<typeof who> | undefined) => w!.flux.room(`post-${lang}`);
	const first = await post(grace).send(t.comments[0]!);
	const second = await post(linus).send(t.comments[1]!);
	await post(ada).send(t.comments[2]!);
	await post(grace).send({ body: t.reply, thread: second.id });
	await post(ada).react(first, '👍');
	await post(linus).react(first, '👍');
	await post(ada).react(first, '🎉');

	const [a, g, l] = t.names.map((name, i) => who('chat', `${lang}${i}`, name, i === 2 ? ['moderator'] : [])) as ReturnType<typeof who>[];
	const lobby = (w: ReturnType<typeof who> | undefined) => w!.flux.room(`lobby-${lang}`);
	await lobby(g).send(t.chat[0]!);
	const pinned = await lobby(l).send(t.chat[1]!);
	await lobby(l).pin(pinned);
	const mine = await lobby(a).send(t.chat[2]!);
	await lobby(g).react(mine, '👍');
	const file = new File([new Uint8Array(png)], 'preview.png', { type: 'image/png' });
	const notes = new File(['one\n'.repeat(900)], 'notes.txt', { type: 'text/plain' });
	const picture = lobby(l).upload(file, { width: 480, height: 270 } as object);
	await lobby(l).send({ body: t.chat[3]!, files: [picture, notes] });
	await lobby(g).send({ body: t.chat[4]!, mentions: [(await a!.flux.open()).participant!.id] });
	await lobby(a).markRead(5);
	await lobby(g).send({ body: t.chat[5]!, replyTo: mine.id });

	for (const colorScheme of ['light', 'dark']) {
		const comments = await open(`<flux-comments board="blog" room="post-${lang}" sort="old" user-token="${ada!.userToken}"></flux-comments>`, { colorScheme }, lang);
		await comments.locator('flux-comments ol > li').nth(2).waitFor();
		await comments.locator('flux-comments [id^=replies-]').click();
		await comments.locator('flux-comments .replies li').waitFor();
		await comments.locator('flux-comments').screenshot({ path: `${shots}/comments-${lang}-${colorScheme}.png` });
		await comments.context().close();

		const chat = await open(`<flux-chat board="chat" room="lobby-${lang}" user-token="${a!.userToken}"></flux-chat>`, { colorScheme }, lang);
		await chat.evaluate(() => document.querySelector('flux-chat')!.style.setProperty('--flux-height', '680px'));
		await chat.locator('flux-chat li.message').nth(5).waitFor();
		await chat.waitForFunction(() => (document.querySelector('flux-chat')!.shadowRoot!.querySelector('.files img') as HTMLImageElement)?.naturalWidth > 0);
		const sub = lobby(g).subscribe();
		await sub.ready;
		lobby(g).setTyping(true);
		await chat.waitForFunction(() => document.querySelector('flux-chat')!.shadowRoot!.querySelector('.typing')!.textContent);
		await chat.waitForFunction(() => /\d/.test(document.querySelector('flux-chat')!.shadowRoot!.querySelector('[role=status]')!.textContent!));
		await chat.locator('flux-chat').screenshot({ path: `${shots}/chat-${lang}-${colorScheme}.png` });
		sub.close();
		await chat.context().close();
	}
}

// Anonymous, by keyboard: write, react, reply, edit, delete.
{
	const page = await open('<flux-comments board="blog" room="keys"></flux-comments><flux-count board="blog" room="keys" plain></flux-count>');
	const el = page.locator('flux-comments');
	const field = el.locator('#write');
	await field.focus();
	await page.keyboard.type('first');
	await page.keyboard.press('Control+Enter');
	await el.getByText('first', { exact: true }).waitFor();
	assert.equal(await page.evaluate(() => document.querySelector('flux-comments')!.shadowRoot!.activeElement?.id), 'write');
	await page.waitForFunction(() => document.querySelector('flux-count')!.shadowRoot!.textContent === '1');
	await el.getByRole('button', { name: 'React', exact: true }).press('Enter');
	await el.getByRole('button', { name: 'React with 👍' }).press('Enter');
	await el.getByRole('button', { name: '👍, 1' }).waitFor();
	await el.getByRole('button', { name: 'Reply' }).click();
	await page.keyboard.type('second');
	await page.keyboard.press('Control+Enter');
	await el.getByText('second', { exact: true }).waitFor();
	await el.getByRole('button', { name: 'Edit' }).first().click();
	await page.keyboard.press('End');
	await page.keyboard.type(' of all');
	await page.keyboard.press('Control+Enter');
	await el.getByText('first of all').waitFor();
	await el.getByRole('button', { name: 'Delete' }).first().press('Enter');
	await page.keyboard.press('Enter'); // the focus is on the button that says yes
	await el.getByText('This was deleted.').waitFor();
	await page.reload();
	await el.getByText('This was deleted.').waitFor();
	await page.context().close();
}

// A long chat keeps its place, sticks to its end, and takes a picture that is pasted.
{
	const other = who('chat', 'other', 'Bea').flux.room('long');
	for (let i = 0; i < 130; i++) await other.send(`message ${i}`);
	const page = await open('<flux-chat board="chat" room="long"></flux-chat>');
	const el = page.locator('flux-chat');
	const place = () =>
		page.evaluate(() => {
			const log = document.querySelector('flux-chat')!.shadowRoot!.querySelector('.log')!;
			return { top: log.scrollTop, left: log.scrollHeight - log.scrollTop - log.clientHeight };
		});
	const topOf = (text: string) => el.getByText(text, { exact: true }).evaluate((e: Element) => e.getBoundingClientRect().top);
	await el.getByText('message 129', { exact: true }).waitFor();
	assert.ok((await place()).left < 2, 'it begins at the end');
	await other.send('message 130');
	await el.getByText('message 130', { exact: true }).waitFor();
	assert.ok((await place()).left < 2, 'it stays there');

	await page.evaluate(() => (document.querySelector('flux-chat')!.shadowRoot!.querySelector('.log')!.scrollTop = 30));
	const before = await topOf('message 81');
	await el.getByText('message 60', { exact: true }).waitFor({ state: 'attached' });
	assert.ok(Math.abs((await topOf('message 81')) - before) < 3, 'older messages do not move what is read');
	await other.send('news');
	await el.getByRole('button', { name: /New messages/ }).click();
	await el.getByText('news', { exact: true }).waitFor();
	assert.ok((await place()).left < 2);
	assert.equal(await el.locator('.rule.new').count(), 1);

	await el.locator('#write').focus();
	await el.getByRole('button', { name: 'Attach files' }).waitFor();
	await page.evaluate((bytes: number[]) => {
		const data = new DataTransfer();
		data.items.add(new File([new Uint8Array(bytes)], 'pasted.png', { type: 'image/png' }));
		const field = document.querySelector('flux-chat')!.shadowRoot!.getElementById('write')!;
		field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
	}, [...png]);
	await el.locator('.uploads li').waitFor();
	await el.locator('.uploads').screenshot({ path: `${shots}/../dist/uploads.png` });
	await page.keyboard.type('look');
	await page.keyboard.press('Enter');
	await page.waitForFunction(() => {
		const img = document.querySelector('flux-chat')!.shadowRoot!.querySelector('.files img') as HTMLImageElement | null;
		return img?.src.startsWith('http') && img.naturalWidth === 480;
	});
	assert.ok((await place()).left < 2, 'a picture does not push the end away');

	await el.getByRole('button', { name: 'Search messages' }).click();
	await page.keyboard.type('"message 4"');
	await el.locator('.found li').first().waitFor();
	await el.screenshot({ path: `${shots}/search-en-light.png` });
	await el.locator('.found li button', { hasText: /message 4$/ }).click();
	await el.locator('.message.flash').waitFor();
	await page.waitForFunction(() => /message 4$/.test(document.querySelector('flux-chat')!.shadowRoot!.activeElement?.querySelector('.body')?.textContent ?? ''));

	const me = await page.evaluate(() => (document.querySelector('flux-chat') as any).flux.session.getSnapshot().participant.id);
	fake.restrict(me, { code: 'muted', until: new Date(Date.now() + 3_600_000).toISOString() });
	await el.getByText(/You cannot write here until/).waitFor();
	await page.context().close();
}

// Right to left, narrow, and what a page with accounts says.
{
	const page = await open('<flux-comments board="members" room="r"></flux-comments><br><flux-chat board="chat" room="lobby-en"></flux-chat>', { viewport: { width: 340, height: 900 } }, 'ar', 'rtl');
	await page.getByText('Sign in to write here.').waitFor();
	await page.locator('flux-chat li.message').nth(5).waitFor();
	await page.waitForTimeout(300);
	const left = await page.evaluate(() => {
		const log = document.querySelector('flux-chat')!.shadowRoot!.querySelector('.log')!;
		return log.scrollHeight - log.scrollTop - log.clientHeight;
	});
	assert.ok(left < 2, 'a narrow chat is at its end');
	const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
	await page.screenshot({ path: `${shots}/../dist/rtl.png` });
	assert.ok(wide <= 0, 'nothing sticks out');
	await page.context().close();
}

assert.deepEqual(problems, []);
await browser.close();
for (const c of clients) c.close();
site.close();
await fake.stop();
console.log(`all of it works; pictures are in ${shots}`);
