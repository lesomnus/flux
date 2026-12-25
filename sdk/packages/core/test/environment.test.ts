import type { Activity, SessionKeeper, Store } from '@lesomnus/flux';
import { setRandomSource, uuidv7 } from '@lesomnus/flux';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { expect, it } from 'vitest';
import { setup } from './harness.ts';

// What an app gives the client where there is no browser: React Native, mostly.

const t = setup();

function activity() {
	let now: Activity = { visible: true, online: true };
	const listeners = new Set<() => void>();
	const store: Store<Activity> = {
		getSnapshot: () => now,
		subscribe: (fn) => {
			listeners.add(fn);
			return () => void listeners.delete(fn);
		},
	};
	return {
		store,
		listeners,
		set(change: Partial<Activity>) {
			now = { ...now, ...change };
			for (const fn of [...listeners]) fn();
		},
	};
}

it('has no socket while the app is away, and fills the gap when it is back', async () => {
	const app = activity();
	const { flux, net } = t.client({ activity: app.store });
	const { flux: other } = t.client();
	const name = freshRoom();
	const room = flux.room(name);
	const sub = room.subscribe();
	await sub.ready;
	for (const away of [{ visible: false }, { online: false }]) {
		app.set(away);
		expect(flux.connection.getSnapshot().status).toBe('waiting');
		expect(room.timeline.getSnapshot().status).toBe('reconnecting');
		const opened = net.opened;
		const { id } = await other.room(name).send('while away');
		await new Promise((r) => setTimeout(r, 400)); // the longest delay of this client is 200
		expect(net.opened).toBe(opened);
		app.set({ visible: true, online: true });
		await until(() => room.timeline.getSnapshot().messages.some((m) => m.id === id));
		await until(() => flux.connection.getSnapshot().status === 'open');
	}
	sub.close();
});

it('opens no socket for a room that is subscribed while away, nor for one let go of', async () => {
	const app = activity();
	app.set({ visible: false });
	const { flux, net } = t.client({ activity: app.store, socket: { linger: 30 } });
	const a = flux.room(freshRoom()).subscribe();
	expect(flux.connection.getSnapshot().status).toBe('waiting');
	a.close();
	app.set({ visible: true });
	expect(flux.connection.getSnapshot().status).toBe('idle');
	expect(net.opened).toBe(0);
	const b = flux.room(freshRoom()).subscribe();
	await b.ready;
	flux.close();
	expect(app.listeners.size).toBe(0);
});

it('polls no list while away, and reads it when back', async () => {
	const app = activity();
	const { flux, net } = t.client({ activity: app.store });
	const list = flux.roomList({ mine: true, poll: 30 });
	const stop = list.subscribe(() => {});
	await list.load();
	const asked = () => net.requests.filter((r) => r.includes('/rooms?')).length;
	await until(() => asked() > 2);
	app.set({ visible: false });
	await new Promise((r) => setTimeout(r, 50));
	const before = asked();
	await new Promise((r) => setTimeout(r, 200));
	expect(asked()).toBe(before);
	app.set({ visible: true });
	await until(() => asked() > before);
	stop();
	expect(app.listeners.size).toBe(1); // the socket's
});

function keeper(kept: string | null = null): SessionKeeper & { kept: string | null } {
	return {
		kept,
		load() {
			return this.kept;
		},
		async save(s) {
			this.kept = s;
		},
	};
}

it('takes up the session of the last start', async () => {
	const sessionKeeper = keeper();
	const seed = async () => 'the same seed each time, 32 bytes long';
	const { flux } = t.client({ seed, sessionKeeper });
	const me = (await flux.open()).participant!.id;
	expect(sessionKeeper.kept).toBeTruthy();

	const opened = (net: { requests: string[] }) => net.requests.filter((r) => r.endsWith('/v1/session')).length;
	const again = t.client({ seed, sessionKeeper });
	expect((await again.flux.open()).participant!.id).toBe(me);
	await again.flux.room(freshRoom()).send('hi');
	expect(opened(again.net)).toBe(0);
	await again.flux.renew();
	expect(opened(again.net)).toBe(1);

	// One the server does not take any more.
	sessionKeeper.kept = JSON.stringify({ ...JSON.parse(sessionKeeper.kept!), token: 'nonsense' });
	const refused = t.client({ seed, sessionKeeper });
	await refused.flux.room(freshRoom()).send('hi');
	expect(opened(refused.net)).toBe(1);

	// Ones that are over, broken, or of a clock that was set back.
	const good = JSON.parse(sessionKeeper.kept!);
	for (const bad of [JSON.stringify({ ...good, until: Date.now() }), '{', JSON.stringify({ ...good, until: Date.now() + 1e9 })]) {
		const c = t.client({ seed, sessionKeeper: keeper(bad) });
		await c.flux.open();
		expect(opened(c.net)).toBe(1);
	}
});

it('keeps no session of a user of the site', async () => {
	const sessionKeeper = keeper();
	const { flux } = t.client({ userToken: t.target.userToken('ann'), sessionKeeper });
	await flux.open();
	expect(sessionKeeper.kept).toBeNull();
});

it('opens a session though the keeper fails', async () => {
	const fails = () => Promise.reject(new Error('the disk is full'));
	const { flux } = t.client({ sessionKeeper: { load: fails, save: fails } });
	expect((await flux.open()).status).toBe('open');
});

it('makes ids with the random source it was given', () => {
	let asked = 0;
	setRandomSource((b) => {
		asked++;
		return crypto.getRandomValues(b);
	});
	expect(uuidv7()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
	expect(asked).toBe(1);
	setRandomSource((b) => crypto.getRandomValues(b));
});

it('uploads a file by its uri, with the size and the shape it was given', async () => {
	const { flux } = t.client({ board: t.target.files });
	const uri = URL.createObjectURL(new Blob(['0123456789'], { type: 'image/png' }));
	const file = { uri, name: 'a.png', type: 'image/png', size: 10, width: 4, height: 3 };
	const room = flux.room(freshRoom());
	const upload = room.upload(file);
	expect(upload.getSnapshot().file.url).toBe(uri);
	expect(await upload.done).toMatchObject({ name: 'a.png', width: 4, height: 3, size: 10 });
	const e = await room.send({ files: [upload, { ...file, name: 'b.png' }] });
	expect(e.files.map((f) => [f.name, f.width])).toEqual([
		['a.png', 4],
		['b.png', 4],
	]);
	// The file is the app's, and so is its uri.
	expect((await fetch(uri)).ok).toBe(true);

	const missing = room.upload({ ...file, uri: 'blob:nothing' });
	await expect(missing.done).rejects.toMatchObject({ code: 'invalid' });
});
