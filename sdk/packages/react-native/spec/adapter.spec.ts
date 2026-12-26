import { createNativeFlux, deviceFile, forgetVisitor } from '@lesomnus/flux-react-native';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { FakeAppState, FakeNetInfo, FakeStorage, pause, setup } from './harness.ts';

const t = setup();
const sessions = (net: { requests: string[] }) => net.requests.filter((r) => r.endsWith('/v1/session')).length;
const status = (f: { connection: { getSnapshot(): { status: string } } }) => f.connection.getSnapshot().status;

describe('the app state', () => {
	it('closes the socket in the background, fills the gap in the foreground', async () => {
		const { flux, app, net } = t.client();
		const { flux: other } = t.client();
		const name = freshRoom();
		const room = flux.room(name);
		await room.subscribe().ready;

		app.go('inactive');
		await pause(60);
		expect(status(flux)).toBe('open');

		app.go('background');
		expect(status(flux)).toBe('open'); // for a moment, as when a picker covers the app
		await until(() => status(flux) === 'waiting');
		await until(() => net.sockets.size === 0);
		const opened = net.opened;
		const missed = await other.room(name).send('missed');
		await pause(300);
		expect(net.opened).toBe(opened);

		app.go('active');
		await until(() => room.timeline.getSnapshot().messages.some((m) => m.id === missed.id));
		expect(net.opened).toBe(opened + 1);
	});

	it('keeps the socket for a short absence', async () => {
		const { flux, app, net } = t.client({ backgroundGrace: 200 });
		await flux.room(freshRoom()).subscribe().ready;
		app.go('background');
		await pause(20);
		app.go('active');
		await pause(250);
		expect(status(flux)).toBe('open');
		expect(net.opened).toBe(1);
	});

	it('opens a new socket when the system had stopped the app, timers and all', async () => {
		const { flux, app, net } = t.client({ backgroundGrace: 60_000 });
		await flux.room(freshRoom()).subscribe().ready;
		app.go('background');
		const now = jest.spyOn(Date, 'now');
		const real = now.getMockImplementation() ?? (() => performance.timeOrigin + performance.now());
		now.mockImplementation(() => real() + 600_000);
		app.go('active');
		now.mockRestore();
		await until(() => net.opened === 2 && status(flux) === 'open');
	});

	it('renews a session that ended meanwhile', async () => {
		if (!t.target.fake) return; // a session of the real server lasts an hour
		const { flux, app, net } = t.client();
		t.target.fake.sessionTtl = 1_500;
		const room = flux.room(freshRoom());
		await room.subscribe().ready;
		const before = sessions(net);
		app.go('background');
		await until(() => status(flux) === 'waiting');
		await pause(1_600);
		expect(sessions(net)).toBe(before);
		t.target.fake.sessionTtl = 3_600_000;
		app.go('active');
		await until(() => status(flux) === 'open');
		expect(sessions(net)).toBe(before + 1);
		await room.send('still me');
	});

	it('opens nothing for an app that was started in the background', async () => {
		const app = new FakeAppState();
		app.currentState = 'background';
		const { flux, net } = t.client({ appState: app });
		const s = flux.room(freshRoom()).subscribe();
		await pause(100);
		expect(net.opened).toBe(0);
		await flux.room(freshRoom()).send('a push handler can still write');
		app.go('active');
		await s.ready;
	});

	it('listens to nothing once it is closed', async () => {
		const { flux, app, netInfo } = t.client();
		expect([app.listeners.size, netInfo.listeners.size]).toEqual([1, 1]);
		flux.close();
		expect([app.listeners.size, netInfo.listeners.size]).toEqual([0, 0]);
	});
});

describe('the network', () => {
	it('tries nothing while offline, and at once when online', async () => {
		const { flux, net, netInfo } = t.client();
		await flux.room(freshRoom()).subscribe().ready;
		netInfo.go('none');
		expect(status(flux)).toBe('waiting');
		const opened = net.opened;
		await pause(500);
		expect(net.opened).toBe(opened);
		netInfo.go('cellular');
		await until(() => status(flux) === 'open');
	});

	it('changes the socket with the network', async () => {
		const { flux, net, netInfo } = t.client();
		await flux.room(freshRoom()).subscribe().ready;
		netInfo.go('wifi');
		await pause(50);
		expect(net.opened).toBe(1);
		netInfo.go('cellular');
		await until(() => net.opened === 2 && status(flux) === 'open');
	});

	it('takes "unknown" for online, and does without NetInfo', async () => {
		const netInfo = new FakeNetInfo();
		netInfo.state = { type: 'unknown', isConnected: null };
		for (const o of [{ netInfo }, { netInfo: undefined }]) await t.client(o).flux.room(freshRoom()).subscribe().ready;
	});
});

describe('who the visitor is', () => {
	it('is the same at the next start, without a session opened', async () => {
		const storage = new FakeStorage();
		const a = t.client({ storage });
		const me = (await a.flux.open()).participant!.id;
		await until(() => storage.items.size === 2);
		const b = t.client({ storage: Object.assign(new FakeStorage(), { items: storage.items }) });
		expect((await b.flux.open()).participant!.id).toBe(me);
		expect(sessions(b.net)).toBe(0);
		await b.flux.room(freshRoom()).send('hi');
	});

	it('is the same for two clients that start together', async () => {
		const storage = new FakeStorage();
		const [a, b] = [t.client({ storage }), t.client({ storage })];
		const [x, y] = await Promise.all([a.flux.open(), b.flux.open()]);
		expect(x.participant!.id).toBe(y.participant!.id);
	});

	it('has the seed in the secure storage, and the session not', async () => {
		const storage = new FakeStorage();
		const keychain = new FakeStorage();
		const { flux } = t.client({
			storage,
			secureStorage: {
				getItemAsync: (k: string) => keychain.getItem(k),
				setItemAsync: (k: string, v: string) => keychain.setItem(k, v),
				deleteItemAsync: (k: string) => keychain.removeItem(k),
			},
		});
		await flux.open();
		await until(() => storage.items.size === 1);
		expect([...keychain.items.keys()]).toEqual(['flux.seed']);
		expect([...storage.items.keys()]).toEqual([`flux.session.${t.target.chat}`]);
		expect([...storage.items.values()][0]).not.toContain(keychain.items.get('flux.seed'));
	});

	it('goes on without a storage that cannot be read, and leaves what is there', async () => {
		const storage = new FakeStorage();
		storage.items.set('flux.seed', 'the seed from before, 32 bytes long');
		storage.failReads = 2;
		const errors: string[] = [];
		const { flux } = t.client({ storage, onStorageError: (_, doing) => errors.push(doing) });
		await flux.room(freshRoom()).send('somebody new for now');
		expect(errors).toEqual(['read']);
		await until(() => storage.items.size === 1); // the message was in the outbox
		expect([...storage.items]).toEqual([['flux.seed', 'the seed from before, 32 bytes long']]);
	});

	it('gets over one failure to read', async () => {
		const storage = new FakeStorage();
		storage.items.set('flux.seed', 'the seed from before, 32 bytes long');
		storage.failReads = 1;
		const errors: string[] = [];
		await t.client({ storage, onStorageError: (_, doing) => errors.push(doing) }).flux.open();
		expect(errors).toEqual([]);
	});

	it('goes on when nothing can be written', async () => {
		const storage = new FakeStorage();
		storage.failWrites = 9;
		const errors: string[] = [];
		const { flux } = t.client({ storage, onStorageError: (_, doing) => errors.push(doing) });
		await flux.room(freshRoom()).send('hi');
		const me = flux.session.getSnapshot().participant!.id;
		expect((await flux.renew()).participant!.id).toBe(me);
		expect(new Set(errors)).toEqual(new Set(['write'])); // the seed, and the outbox
	});

	it('can be forgotten', async () => {
		const { flux, storage } = t.client();
		const me = (await flux.open()).participant!.id;
		const seed = storage.items.get('flux.seed');
		await forgetVisitor(flux);
		expect(flux.session.getSnapshot().participant!.id).not.toBe(me);
		expect(storage.items.get('flux.seed')).not.toBe(seed);
	});

	it('has what was not sent when the app was ended go out at the next start', async () => {
		const storage = new FakeStorage();
		const name = freshRoom();
		const a = t.client({ storage, retryDelay: 600_000 });
		await a.flux.open();
		a.net.onRequest = (m, url) => (m === 'POST' && url.endsWith('/events') ? 'before' : 'pass');
		a.flux.room(name).send('hi').catch(() => {});
		const kept = () => storage.items.has('flux.outbox.chat');
		await until(kept);
		const { flux } = t.client({ storage });
		const room = flux.room(name);
		await room.subscribe().ready;
		await until(() => !kept());
		expect((await room.log()).map((e) => e.body)).toEqual(['hi']);

		a.flux.room(name).send('never').catch(() => {});
		await until(kept);
		await forgetVisitor(flux);
		expect(kept()).toBe(false);
	});

	it('is whoever the app says, and that is kept nowhere', async () => {
		const { flux, storage } = t.client({ seed: 'a seed of the app itself, 32 bytes long' });
		await flux.open();
		const signedIn = t.client({ userToken: t.target.userToken('ann') });
		expect((await signedIn.flux.open()).participant!.kind).toBe('user');
		await pause(20);
		expect(storage.items.size + signedIn.storage.items.size).toBe(0);
	});
});

it('needs a source of random bytes, and says so', () => {
	const make = (random?: (b: Uint8Array) => unknown) =>
		createNativeFlux({ url: 'http://x', board: 'b', storage: null, appState: new FakeAppState(), random });
	const was = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
	Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
	try {
		expect(() => make()).toThrow(/expo-crypto/);
	} finally {
		Object.defineProperty(globalThis, 'crypto', was);
	}
	make((b) => crypto.getRandomValues(b as Uint8Array<ArrayBuffer>)).close();
});

it('tells a socket where it comes from, when asked to', async () => {
	const made: unknown[][] = [];
	const { WebSocket: Real } = t.client().net;
	class Spy {
		constructor(...args: [string]) {
			made.push(args);
			return new Real(args[0]) as unknown as Spy;
		}
	}
	const { flux } = t.client({ origin: 'https://example.com', WebSocket: Spy as never });
	await flux.room(freshRoom()).subscribe().ready;
	expect(made[0]!.slice(1)).toEqual([undefined, { headers: { origin: 'https://example.com' } }]);
});

describe('deviceFile', () => {
	it('understands the pickers', async () => {
		expect(
			await deviceFile({ uri: 'file:///a/b.jpg', type: 'image', fileName: null, fileSize: 7, mimeType: 'image/jpeg', width: 2, height: 1 }),
		).toEqual({ uri: 'file:///a/b.jpg', name: 'b.jpg', type: 'image/jpeg', size: 7, width: 2, height: 1 });
		expect(await deviceFile({ uri: 'content://x/1', name: 'notes.TXT', size: 3 })).toEqual({
			uri: 'content://x/1',
			name: 'notes.TXT',
			type: 'text/plain',
			size: 3,
		});
	});

	it('measures what the picker did not, or said wrong', async () => {
		const uri = 'data:text/plain,hello';
		expect((await deviceFile({ uri, name: 'a.txt' })).size).toBe(5);
		expect((await deviceFile({ uri, name: 'a.txt', size: 4 }, { measure: true })).size).toBe(5);
		await expect(deviceFile({ uri: 'file:///nowhere' })).rejects.toMatchObject({ code: 'invalid' });
	});
});
