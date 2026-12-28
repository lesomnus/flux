// What the scripts that use a browser share: a fake flux, a page with the built script
// under a strict policy, and the browser.
//
// Playwright is not among the dependencies: PLAYWRIGHT says where it is, when it cannot be
// imported by name. BROWSER is `chromium`, `firefox` or `webkit`, and BROWSER_PATH another
// program to start for it.
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { FakeServer, signUserToken } from '@lesomnus/flux-testing';

export const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));
export const browserName = (process.env['BROWSER'] ?? 'chromium') as 'chromium' | 'firefox' | 'webkit';

const secret = 'a secret for tests, 32 bytes long';
const files = { upload: 'anyone' } as const;
export const fake = await new FakeServer({
	boards: [
		{ id: 'blog', preset: 'comments', publicRead: true, notifications: true },
		{ id: 'chat', preset: 'chat', files, search: true, notifications: true },
		{ id: 'rich', preset: 'comments', publicRead: true, content: { format: 'markdown', previews: 3, polls: { create: 'anyone', vote: 'anyone' } } },
		{ id: 'talk', preset: 'chat', files, content: { format: 'markdown', previews: 3, polls: { create: 'anyone', vote: 'anyone' } } },
		{ id: 'circle', preset: 'chat', roomList: true, search: true, memberRooms: { create: 'anyone' }, direct: { from: 'users' } },
		{ id: 'seen', preset: 'chat', userIds: true, presenceList: 'optional' },
		{ id: 'pow', preset: 'comments', publicRead: true, guard: { challenge: { kind: 'pow', difficulty: 21 } } },
		{ id: 'quick', preset: 'comments', publicRead: true, guard: { challenge: { kind: 'pow', difficulty: 12 } } },
		{ id: 'captcha', preset: 'chat', guard: { challenge: { kind: 'captcha', provider: 'turnstile', siteKey: 'site' } } },
		{ id: 'slow', preset: 'chat', guard: { slowMode: 20 } },
		{ id: 'members', preset: 'comments', publicRead: true, write: 'users' },
		{ id: 'known', preset: 'comments', publicRead: true, userIds: true },
	],
	keys: { test: secret },
}).start();

export const token = (sub: string, name: string, roles: string[] = []) =>
	signUserToken('test', secret, { sub, name, roles, exp: Math.floor(Date.now() / 1000) + 3600 });

let html = '';
/** Changes the script before it is served, to try what an older browser would do. */
export const script = { change: (js: string) => js, files: ['flux-elements.iife.js'], /** For `img-src`, next to flux itself. */ images: '' };
/** What the pages loaded of it, in the order they did. */
export const loaded: string[] = [];
const site = createServer(async (req, res) => {
	const file = /^\/(flux-elements\.[\w.]+)/.exec(req.url!)?.[1];
	if (file) {
		loaded.push(file);
		const js = await readFile(at(`../dist/${file}`), 'utf8').catch(() => null);
		if (js === null) return void res.writeHead(404).end();
		return void res.setHeader('Content-Type', 'text/javascript').end(script.change(js));
	}
	// The profiles of the site: a picture of everybody but of who has none.
	const person = /^\/people\/(\w+)\.svg$/.exec(req.url!)?.[1];
	if (person === 'ghost') return void res.writeHead(404).end();
	if (person) return void res.setHeader('Content-Type', 'image/svg+xml').end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect width="64" height="48" fill="#0a7d5a"/></svg>');
	// The strictest policy that a page with it can have.
	const csp = `default-src 'none'; script-src 'self'; style-src 'self'; connect-src ${fake.url} ${fake.url.replace('http', 'ws')}; img-src ${fake.url} blob: ${script.images}; require-trusted-types-for 'script'`;
	res.setHeader('Content-Security-Policy', csp).setHeader('Content-Type', 'text/html; charset=utf-8').end(html);
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const home = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;

const playwright = (await import(process.env['PLAYWRIGHT'] ?? 'playwright')) as any;
const executablePath = process.env['BROWSER_PATH'];
export const browser = await playwright[browserName].launch(executablePath ? { executablePath } : {});

/** What pages said was wrong. */
export const problems: string[] = [];
/** 403 and 404 are provoked. In WebKit the style that Playwright adds for a screenshot is refused. */
const expected = /favicon|404|403|Refused to apply a stylesheet/;
export async function open(body: string, o: Record<string, unknown> = {}, lang = 'en', dir = 'ltr') {
	html = `<!doctype html><html lang="${lang}" dir="${dir}"><meta charset="utf-8"><title>t</title>${script.files.map((f) => `<script src="/${f}" data-url="${fake.url}" defer></script>`).join('')}<body>${body}</body></html>`;
	const context = await browser.newContext({ viewport: { width: 640, height: 760 }, deviceScaleFactor: 1.5, ...o });
	const page = await context.newPage();
	page.setDefaultTimeout(8_000);
	page.on('pageerror', (e: Error) => problems.push(String(e)));
	page.on('console', (m: any) => m.type() === 'error' && !expected.test(m.text()) && problems.push(m.text()));
	await page.goto(home);
	return page;
}

export async function close(): Promise<void> {
	await browser.close();
	site.close();
	await fake.stop();
}
