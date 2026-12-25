// @vitest-environment jsdom
import { createFlux, type Flux, type FluxOptions } from '@lesomnus/flux';
import { createPush, type FluxPush, type PushOptions } from '@lesomnus/flux-push';
import { FakeServer, signUserToken, until } from '@lesomnus/flux-testing';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const secret = 'a secret for tests, 32 bytes long';
let fake: FakeServer;
const open: (Flux | FluxPush)[] = [];

/** What stands in for the browser: one origin with a push service of its own. */
class Browser {
	permission: NotificationPermission = 'default';
	answer: NotificationPermission = 'granted';
	asked = 0;
	made = 0;
	scripts: string[] = [];
	sub: any = null;
	fails = false;
	readonly heard = new Set<(e: unknown) => void>();
	registration: any = null;

	install(): void {
		const browser = this;
		const pushManager = {
			getSubscription: async () => browser.sub,
			subscribe: async ({ applicationServerKey }: { applicationServerKey: Uint8Array }) => {
				if (browser.fails) throw new DOMException('no service', 'AbortError');
				const endpoint = `https://push.example/${++browser.made}`;
				return (browser.sub = {
					endpoint,
					options: { applicationServerKey: applicationServerKey.slice().buffer },
					toJSON: () => ({ endpoint, expirationTime: null, keys: { p256dh: 'p', auth: 'a' } }),
					unsubscribe: async () => ((browser.sub = null), true),
				});
			},
		};
		const container = {
			register: async (url: URL, { scope }: { scope: string }) => {
				browser.scripts.push(url.href);
				return (browser.registration = { scope, active: { state: 'activated' }, pushManager });
			},
			getRegistration: async () => browser.registration ?? undefined,
			addEventListener: (_: string, l: (e: unknown) => void) => browser.heard.add(l),
			removeEventListener: (_: string, l: (e: unknown) => void) => browser.heard.delete(l),
			startMessages: () => {},
		};
		Object.defineProperty(navigator, 'serviceWorker', { value: container, configurable: true });
		vi.stubGlobal('PushManager', class {});
		vi.stubGlobal('Notification', {
			get permission() {
				return browser.permission;
			},
			requestPermission: async () => (browser.asked++, (browser.permission = browser.answer)),
		});
	}
}
let browser: Browser;

beforeAll(async () => {
	fake = await new FakeServer({
		boards: [
			{ id: 'a', notifications: true },
			{ id: 'b', notifications: true },
			{ id: 'users', notifications: true, anonymity: 'off', write: 'users' },
			{ id: 'none' },
		],
		keys: { test: secret },
	}).start();
});
beforeEach(() => {
	browser = new Browser();
	browser.install();
});
afterEach(() => {
	for (const x of open.splice(0)) x.close();
	localStorage.clear();
	fake.pushes.clear();
	vi.unstubAllGlobals();
	Reflect.deleteProperty(navigator, 'serviceWorker');
});
afterAll(() => fake.stop());

function client(board = 'a', o: Partial<FluxOptions> = {}, p: Partial<PushOptions> = {}) {
	const flux = createFlux({ url: fake.url, board, retryDelay: 5, ...o });
	const push = createPush(flux, { serviceWorker: '/flux-push/flux-push-sw.js', url: '/posts/{room}#{event}', ...p });
	open.push(push, flux);
	return { flux, push };
}
const registered = () => [...fake.pushes.values()];

it('turns on after a click, and off', async () => {
	const { flux, push } = client('a', {}, { api: fake.url, icon: '/i.png' });
	expect(await push.status()).toBe('off');
	expect(browser.asked).toBe(0);
	expect(await push.subscribe()).toBe('on');
	expect(await push.status()).toBe('on');
	const me = flux.session.getSnapshot().participant!.id;
	expect(registered()).toEqual([{ board: 'a', endpoint: 'https://push.example/1', participant: me }]);
	const script = new URL(browser.scripts[0]!);
	expect(browser.registration.scope).toBe(`${location.origin}/flux-push/`);
	expect(Object.fromEntries(script.searchParams)).toEqual({ url: '/posts/{room}#{event}', api: fake.url, icon: `${location.origin}/i.png` });
	// Again is no second one.
	expect(await push.subscribe()).toBe('on');
	expect(browser.made).toBe(1);

	expect(await push.unsubscribe()).toBe('off');
	expect(registered()).toEqual([]);
	expect(browser.sub).toBeNull();
	expect(await push.status()).toBe('off');
});

it('says why it cannot', async () => {
	expect(await client('none').push.status()).toBe('unavailable');
	expect(await client('none').push.subscribe()).toBe('unavailable');
	expect(browser.made).toBe(0);
	browser.permission = 'default';
	browser.answer = 'denied';
	const { push } = client();
	expect(await push.subscribe()).toBe('denied');
	expect(await push.status()).toBe('denied');
	browser.permission = 'default';
	browser.answer = 'default'; // closed without an answer
	expect(await push.subscribe()).toBe('off');

	vi.stubGlobal('PushManager', undefined);
	expect(await client().push.status()).toBe('unsupported');
	Object.defineProperty(navigator, 'standalone', { value: false, configurable: true });
	const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)');
	expect(await client().push.subscribe()).toBe('install');
	agent.mockRestore();
	Reflect.deleteProperty(navigator, 'standalone');
});

it('rejects when the browser cannot subscribe, and keeps nothing', async () => {
	browser.fails = true;
	const { push } = client();
	await expect(push.subscribe()).rejects.toMatchObject({ code: 'unavailable' });
	expect(await push.status()).toBe('off');
	expect(localStorage.length).toBe(1); // the seed
});

it('subscribes anew when the key of the server changed', async () => {
	const { push } = client();
	await push.subscribe();
	const was = fake.pushKey;
	fake.pushKey = Buffer.alloc(65, 4).toString('base64url');
	try {
		await push.sync();
		expect(browser.made).toBe(2);
		expect(registered().map((r) => r.endpoint)).toEqual(['https://push.example/2']);
	} finally {
		fake.pushKey = was;
	}
});

it('follows whoever the page is of', async () => {
	let user: string | null = 'ann';
	const userToken = () => user && signUserToken('test', secret, { sub: user, exp: Math.floor(Date.now() / 1000) + 600 });
	const { flux, push } = client('users', { userToken });
	await push.subscribe();
	const ann = registered()[0]!.participant;
	user = 'bob';
	await flux.renew();
	await until(() => registered()[0]?.participant !== ann && registered().length === 1);
	// Signed out, where nobody without a name is anybody: nothing comes here for bob.
	user = null;
	await flux.renew();
	expect(flux.session.getSnapshot().participant).toBeNull();
	await until(() => registered().length === 0);
	user = 'ann';
	await flux.renew();
	await until(() => registered()[0]?.participant === ann);
	expect(browser.asked).toBe(1);
});

it('does nothing for a visitor who did not turn it on, and tells the server again a day later', async () => {
	browser.permission = 'granted'; // for something else of the site
	const { flux, push } = client();
	await flux.open();
	expect(await push.status()).toBe('off');
	expect(registered()).toEqual([]);
	await push.subscribe();
	fake.pushes.clear();
	push.close();

	await client().flux.open();
	await new Promise((r) => setTimeout(r, 50));
	expect(registered()).toEqual([]); // not on each page
	const kept = JSON.parse(localStorage.getItem('flux-push:a')!);
	localStorage.setItem('flux-push:a', JSON.stringify({ ...kept, at: Date.now() - 2 * 86_400_000 }));
	browser.sub = null; // and the browser lost it meanwhile
	await client().flux.open();
	await until(() => registered()[0]?.endpoint === 'https://push.example/2' && localStorage.getItem('flux-push:a')!.includes('example/2'));

	localStorage.setItem('flux-push:a', JSON.stringify({ ...kept, at: 0 }));
	browser.permission = 'denied';
	await client().flux.open();
	await until(() => localStorage.getItem('flux-push:a') === null);
});

it('shares the browser with another board', async () => {
	const [a, b] = [client('a').push, client('b').push];
	await a.subscribe();
	await b.subscribe();
	expect(browser.made).toBe(1);
	expect(registered()).toHaveLength(2);
	await a.unsubscribe();
	expect(browser.sub).not.toBeNull();
	expect(registered().map((r) => r.board)).toEqual(['b']);
	expect(await b.status()).toBe('on');
	await b.unsubscribe();
	expect(browser.sub).toBeNull();
});

it('hears of a click, for its own board', () => {
	const [a, b] = [vi.fn(), vi.fn()];
	client('a', {}, { onOpen: a });
	client('b', {}, { onOpen: b });
	const data = { type: 'flux-push:open', url: `${location.origin}/posts/x#e`, board: 'a', room: 'x', event: 'e' };
	for (const hear of browser.heard) hear({ data });
	for (const hear of browser.heard) hear({ data: null });
	expect(a.mock.calls).toEqual([[data]]);
	expect(b).not.toHaveBeenCalled();
});
