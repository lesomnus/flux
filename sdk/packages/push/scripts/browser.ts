// Tries flux-push in a real browser: a page, the service worker as it is shipped, and a
// push message. Build first (`npm run build`).
//
//   npm run browser -w @lesomnus/flux-push
//
// The browser is asked for a real subscription, which takes the internet and a push
// service that knows the browser; what comes of that is printed. The rest does not need it: DevTools
// hands the worker its message, in Chromium only. The headless Chromium of Playwright has no
// push service and no notifications, so what the worker asks to show is only written down there.
//
// With FLUX_TEST_URL, a message server with the board `notified` of test-server/, it goes all
// the way when the browser gets a subscription: somebody writes, and the push service brings it.
//
// PLAYWRIGHT, BROWSER and BROWSER_PATH are as in packages/elements/scripts/site.ts.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFlux } from '@lesomnus/flux';
import { FakeServer } from '@lesomnus/flux-testing';

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const name = (process.env['BROWSER'] ?? 'chromium') as 'chromium' | 'firefox' | 'webkit';
const real = process.env['FLUX_TEST_URL'];
const fake = real ? null : await new FakeServer({ boards: [{ id: 'notified', preset: 'chat', publicRead: true, notifications: true }] }).start();
const url = real ?? fake!.url;

const page = `<!doctype html><meta charset="utf-8"><title>t</title><button>Notify me</button><output></output>
<script type="importmap">{ "imports": { "@lesomnus/flux": "/core/index.js" } }</script>
<script type="module">
import { createFlux } from '@lesomnus/flux';
import { createPush } from '/push/index.js';
const flux = createFlux({ url: ${JSON.stringify(url)}, board: 'notified' });
window.flux = flux;
window.push = createPush(flux, { serviceWorker: '/flux-push/flux-push-sw.js', url: '/posts/{room}#{event}'${real ? '' : `, api: ${JSON.stringify(url)}`} });
document.querySelector('button').onclick = async () => {
	const out = document.querySelector('output');
	try { out.value = await window.push.subscribe(); } catch (e) { out.value = 'failed: ' + e.message + ' (' + (e.cause?.message ?? '') + ')'; }
};
</script>`;
// Before the worker as it is shipped goes a listener that tells what came, and how showing it went.
const spy = `{
const tell = (what) => fetch('/told', { method: 'POST', body: JSON.stringify(what) });
self.addEventListener('push', (e) => e.waitUntil(tell({ came: e.data && e.data.text() })));
const show = self.registration.showNotification.bind(self.registration);
self.registration.showNotification = (title, o) =>
	show(title, o).then(() => tell({ title, body: o.body }), (e) => tell({ title, body: o.body, error: String(e) }));
}
`;
const told: { came?: string; title?: string; body?: string; error?: string }[] = [];
const site = createServer(async (req, res) => {
	const path = new URL(req.url!, 'http://x').pathname;
	if (path === '/told') {
		let raw = '';
		for await (const c of req) raw += c;
		told.push(JSON.parse(raw));
		return void res.writeHead(204).end();
	}
	const file = /^\/(core|push)\/([\w.-]+\.js)$/.exec(path);
	const body =
		path === '/flux-push/flux-push-sw.js' ? spy + (await readFile(at('../flux-push-sw.js'), 'utf8')) : file ? await readFile(at(`../../${file[1]}/dist/${file[2]}`)) : page;
	res.setHeader('Content-Type', body === page ? 'text/html; charset=utf-8' : 'text/javascript').end(body);
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const home = `http://localhost:${(site.address() as AddressInfo).port}`;

const failures: string[] = [];
const check = (what: string, ok: boolean, got?: unknown) => {
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `: ${JSON.stringify(got)}`}`);
	if (!ok) failures.push(what);
};
async function until<T>(fn: () => Promise<T>, ms = 20_000): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await fn();
		if (v || Date.now() > end) return v;
		await new Promise((r) => setTimeout(r, 100));
	}
}

const playwright = (await import(process.env['PLAYWRIGHT'] ?? 'playwright')) as any;
// With a profile of its own: Chromium has no notifications in a private window, which any
// other context of Playwright is.
const profile = await mkdtemp(join(tmpdir(), 'flux-push-'));
const context = await playwright[name].launchPersistentContext(profile, {
	...(process.env['BROWSER_PATH'] ? { executablePath: process.env['BROWSER_PATH'] } : {}),
	...(name === 'firefox'
		? {
				firefoxUserPrefs: {
					// Playwright turns push off.
					'dom.push.enabled': true,
					'dom.push.connection.enabled': true,
					'dom.push.serverURL': 'wss://push.services.mozilla.com/',
					'permissions.default.desktop-notification': 1,
				},
			}
		: {}),
});
try {
	console.log(`${name} ${context.browser()?.version() ?? ''}`);
	if (name !== 'webkit') await context.grantPermissions(['notifications'], { origin: home });
	const tab = await context.newPage();
	tab.on('pageerror', (e: Error) => failures.push(String(e)));
	await tab.goto(`${home}/posts/first`);
	const status = () => tab.evaluate('window.push.status()');
	console.log('status before:', await status());
	const usable = await tab.evaluate(`'PushManager' in window && typeof Notification !== 'undefined'`);
	if (usable) {
		await tab.click('button');
		const said = await until(() => tab.evaluate(`document.querySelector('output').value`));
		console.log('a real subscription:', said || 'no answer');
		if (said === 'on') check('status is on', (await status()) === 'on', await status());
		if (said === 'on' && real) {
			await tab.evaluate(`window.flux.room('first').follow()`);
			const other = createFlux({ url: real, board: 'notified', seed: crypto.randomUUID(), name: 'Bob' });
			await other.room('first').send('through the push service');
			other.close();
			const shown = await until(async () => told.find((n) => n.title), 60_000);
			check('a message came by way of the real push service, and the worker could read it', shown?.body === 'through the push service', told);
			// A machine without a desktop has nothing to show it with.
			console.log('showing it:', shown?.error ?? 'worked');
		}
		if (name === 'chromium') {
			// The worker is there, whatever became of the subscription.
			const cdp = await context.newCDPSession(tab);
			let registration = '';
			cdp.on('ServiceWorker.workerRegistrationUpdated', (e: any) => {
				for (const r of e.registrations) if (r.scopeURL.endsWith('/flux-push/')) registration = r.registrationId;
			});
			await cdp.send('ServiceWorker.enable');
			await until(async () => registration);
			// The headless Chromium has no notifications: what the worker asks to show is written down.
			const worker = context.serviceWorkers().find((w: any) => w.url().includes('flux-push-sw'));
			await worker.evaluate(`self.shown = []; self.registration.showNotification = async (title, o) => void self.shown.push({ title, ...o })`);
			const last = (n: number) => until(async () => ((await worker.evaluate('self.shown')) as any[])[n - 1], 5_000);
			const deliver = (data: object) =>
				cdp.send('ServiceWorker.deliverPushMessage', { origin: home, registrationId: registration, data: JSON.stringify(data) });
			await deliver({ v: 1, board: 'notified', room: 'first', event: 'e1', seq: 1, reason: 'reply', count: 2, from: 'Ann', text: 'hello' });
			const one = await last(1);
			check('the worker shows a message', one?.title === 'Ann replied to you' && one.body === 'hello\nand 1 more message', one);
			if (fake) {
				const flux = createFlux({ url, board: 'notified', seed: crypto.randomUUID(), name: 'Eve' });
				const sent = await flux.room('public').send('read from the server');
				flux.close();
				await deliver({ v: 1, board: 'notified', room: 'public', event: sent.id, seq: 1, reason: 'follow', count: 1 });
				const read = await last(2);
				check('the worker reads the text on a public board', read?.title === 'New message from Eve' && read.body === 'read from the server', read);
			}
			// A click cannot be made either: the worker is told of one.
			await worker.evaluate(`{
				const e = new ExtendableEvent('notificationclick');
				e.notification = { close() {}, data: self.shown[0].data };
				self.dispatchEvent(e);
			}`);
			check('a click brings the open page to the message', await until(async () => tab.url() === `${home}/posts/first#e1`, 5_000), tab.url());
		}
		await tab.evaluate('window.push.unsubscribe()');
		check('it is not on any more', (await status()) !== 'on', await status());
		check('the browser has no subscription', await tab.evaluate(`navigator.serviceWorker.getRegistration('/flux-push/').then((r) => r?.pushManager.getSubscription()).then((s) => !s)`));
	} else {
		console.log('this browser has no Push API');
	}
} finally {
	await context.close();
	await rm(profile, { recursive: true, force: true });
	site.close();
	await fake?.stop();
}
if (failures.length > 0) {
	console.error(failures.join('\n'));
	process.exit(1);
}
