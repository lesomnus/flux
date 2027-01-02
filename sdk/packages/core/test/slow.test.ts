// A server whose database is slow, and one that died without a word. Minutes of it, by a clock
// that the tests move; the sockets are real. Against the fake alone, whatever FLUX_TEST_URL says.
import { createFlux, type Flux, type FluxError, type FluxOptions, type Room } from '@lesomnus/flux';
import { FakeServer, FaultyNet, freshRoom } from '@lesomnus/flux-testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const really = globalThis.setTimeout;
let server: FakeServer;
let flux: Flux;
let net: FaultyNet;
/** Each status of the connection, as it came. */
let statuses: string[];

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
	server = await new FakeServer({ boards: [{ id: 'chat', preset: 'chat' }] }).start();
});
afterEach(async () => {
	flux.close();
	await server.stop();
	vi.useRealTimers();
});

function client(o: Partial<FluxOptions> = {}): void {
	net = new FaultyNet();
	// With the delays it has by default, which are what is tried here.
	flux = createFlux({ url: server.url, board: 'chat', seed: crypto.randomUUID(), fetch: net.fetch, WebSocket: net.WebSocket, ...o });
	statuses = [];
	flux.connection.subscribe(() => statuses.push(flux.connection.getSnapshot().status));
}

/** Lets time pass, and the network do its part after each half a second of it. */
async function pass(seconds: number, done: () => boolean = () => false): Promise<number> {
	for (let t = 0; t < seconds; t += 0.5) {
		if (done()) return t;
		await vi.advanceTimersByTimeAsync(500);
		await new Promise((r) => really(r, 4));
	}
	return seconds;
}

const status = () => flux.connection.getSnapshot().status;
const subs = () => net.sent.filter((f) => f.op === 'sub').length;
/** Subscribes to `n` rooms. */
const follow = (n: number) => Array.from({ length: n }, () => {
	const room = flux.room(freshRoom());
	room.subscribe();
	return room;
});

const live = (rooms: Room[]) => rooms.every((r) => r.timeline.getSnapshot().status === 'live');

it.each([4, 12])('keeps its one socket while each room takes the server %d s', async (s) => {
	client();
	server.slow = (f) => (f.op === 'sub' ? s * 1_000 : 0);
	const rooms = follow(5);
	expect(await pass(300, () => live(rooms))).toBeLessThan(5 * s + 5);
	await pass(120);
	expect([net.opened, subs()]).toEqual([1, 5]);
	expect(statuses).toEqual(['connecting', 'open']);
});

it('comes back ever later while nothing at all is heard, and at once after it worked again', async () => {
	client();
	server.slow = (f) => (f.op === 'sub' ? 3_600_000 : 0);
	const rooms = follow(5);
	const waits: number[] = [];
	for (let i = 0; i < 9; i++) {
		// It is given up within the third interval of 25 s.
		const open = await pass(100, () => status() === 'waiting');
		expect(open).toBeGreaterThanOrEqual(50);
		expect(open).toBeLessThan(77);
		waits.push(await pass(60, () => status() === 'open'));
	}
	expect(subs()).toBe(10 * 5);
	expect(waits[0]).toBeLessThanOrEqual(1.5);
	for (const w of waits.slice(-2)) expect(w).toBeGreaterThanOrEqual(15);
	expect(Math.max(...waits)).toBeLessThanOrEqual(31.5);

	server.slow = null;
	await pass(120, () => live(rooms));
	expect(live(rooms)).toBe(true);
	await pass(30);
	net.cut();
	await pass(5, () => status() !== 'open');
	expect(await pass(60, () => live(rooms))).toBeLessThanOrEqual(1.5);
});

it('notices a connection that died without a word, with a room waiting on it or not', async () => {
	client();
	const rooms = follow(2);
	await pass(60);
	for (const more of [0, 1]) {
		net.kill();
		rooms.push(...follow(more));
		const sockets = net.opened;
		const open = await pass(200, () => status() !== 'open');
		expect(open).toBeGreaterThan(24);
		expect(open).toBeLessThan(77);
		expect(await pass(60, () => live(rooms))).toBeLessThanOrEqual(1.5);
		expect(net.opened).toBe(sockets + 1);
		await pass(40);
	}
});

const sends = () => net.sent.filter((f) => f.op === 'send').map((f) => (f['event'] as { id: string }).id);
const shown = (r: Room) => r.timeline.getSnapshot().messages.map((m) => [m.body, m.status]);
const stored = async (r: Room) => (await r.messages({ order: 'old' })).messages.map((m) => m.body);

it('sends over HTTP what the socket does not answer in time, and once', async () => {
	client();
	const [room] = follow(1) as [Room];
	await pass(5);
	server.slow = (f) => (f.op === 'send' ? 30_000 : 0);
	const ids: string[] = [];
	for (const body of ['one', 'two']) void room.send(body).then((e) => ids.push(e.id));
	await pass(9);
	expect(shown(room)).toEqual([['one', 'pending'], ['two', 'pending']]);
	await pass(15);
	expect(shown(room)).toEqual([['one', 'sent'], ['two', 'sent']]);
	expect(sends()).toEqual(ids);
	await pass(60); // the socket's turn comes
	expect(await stored(room)).toEqual(['one', 'two']);
	expect(shown(room)).toEqual([['one', 'sent'], ['two', 'sent']]);
	expect(net.opened).toBe(1);
});

it('gives up a message that nothing answers after some 75 s, and takes it back when it comes', async () => {
	let hang = false;
	client({
		fetch: (url, init) =>
			hang && init?.method === 'POST'
				? new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted'))))
				: fetch(url, init),
	});
	const [room] = follow(1) as [Room];
	await pass(5);
	server.slow = (f) => (f.op === 'send' ? 120_000 : 0);
	hang = true;
	const sending = room.send('late').catch((e: FluxError) => e.code);
	await pass(70);
	expect(shown(room)).toEqual([['late', 'pending']]);
	await pass(10);
	expect(shown(room)).toEqual([['late', 'failed']]);
	expect(await sending).toBe('network');
	await pass(50);
	expect(shown(room)).toEqual([['late', 'sent']]);
	expect(await stored(room)).toEqual(['late']);
});
