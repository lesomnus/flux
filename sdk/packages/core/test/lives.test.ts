// The lives of a room, pages that cross with events, and clocks: against the fake.
import { createFlux, type Flux, type FluxOptions, type Room } from '@lesomnus/flux';
import { FakeServer, freshRoom, until } from '@lesomnus/flux-testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let server: FakeServer;
const open: Flux[] = [];
beforeEach(async () => {
	server = await new FakeServer({ boards: [{ id: 'chat', preset: 'chat' }] }).start();
});
afterEach(async () => {
	for (const f of open.splice(0)) f.close();
	await server.stop();
});

function client(o: Partial<FluxOptions> = {}): Flux {
	const flux = createFlux({
		url: server.url,
		board: 'chat',
		seed: crypto.randomUUID(),
		retryDelay: 20,
		socket: { minDelay: 20, maxDelay: 100 },
		...o,
	});
	open.push(flux);
	return flux;
}
const shown = (r: Room) => r.timeline.getSnapshot().messages.map((m) => m.body);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A fetch that does something before a request that matches is sent, or before its answer is handed over. */
function meddling(match: RegExp, when: { before?: () => Promise<unknown>; after?: () => Promise<unknown> }): typeof fetch {
	let done = false;
	return async (input, init) => {
		const now = !done && match.test(String(input));
		if (now) done = true;
		if (now) await when.before?.();
		const res = await fetch(input, init);
		if (now) await when.after?.();
		return res;
	};
}

describe('a room deleted and written again', () => {
	it('is told from the old one after being away, though it has grown past it', async () => {
		const name = freshRoom();
		const a = client().room(name);
		for (let i = 0; i < 3; i++) await a.send(`old ${i}`);
		const b = client({ socket: { minDelay: 600, maxDelay: 600 } }).room(name);
		await b.subscribe().ready;
		const list = b.list();
		list.subscribe(() => {});
		await list.load();
		server.cutSockets();
		server.deleteRoom('chat', name);
		for (let i = 0; i < 5; i++) await a.send(`new ${i}`);
		await until(() => shown(b).length === 5 && b.timeline.getSnapshot().status === 'live');
		expect(shown(b)).toEqual([0, 1, 2, 3, 4].map((i) => `new ${i}`));
		await until(() => list.getSnapshot().messages.length === 5);
	});

	it('is told by an unasked sub, and by one that says it is gone', async () => {
		const name = freshRoom();
		const a = client().room(name);
		for (let i = 0; i < 3; i++) await a.send(`old ${i}`);
		const b = client().room(name);
		await b.subscribe().ready;
		server.deleteRoom('chat', name, false);
		server.dropDeliveries(5);
		for (let i = 0; i < 5; i++) await a.send(`new ${i}`);
		server.tellHead('chat', name);
		await until(() => shown(b).length === 5);
		expect(shown(b)[0]).toBe('new 0');

		server.deleteRoom('chat', name, false);
		server.tellHead('chat', name);
		await until(() => shown(b).length === 0);
		expect(b.timeline.getSnapshot()).toMatchObject({ status: 'live', headSeq: 0 });
	});

	it('is told where the client was there before the room was', async () => {
		const name = freshRoom();
		const a = client().room(name);
		const b = client().room(name);
		await b.subscribe().ready;
		for (let i = 0; i < 3; i++) await a.send(`${i}`);
		const asked = () => server.requests.filter((r) => r === `GET /v1/boards/chat/rooms/${encodeURIComponent(name)}`);
		await until(() => asked().length === 1);
		await a.send('3');
		await pause(1_100);
		expect(asked()).toHaveLength(1);
		expect(shown(b)).toEqual(['0', '1', '2', '3']);

		server.deleteRoom('chat', name, false);
		server.dropDeliveries(6);
		for (let i = 0; i < 6; i++) await a.send(`new ${i}`);
		server.tellHead('chat', name);
		await until(() => shown(b).length === 6);
		expect(shown(b)[0]).toBe('new 0');
	});

	it('is not what an answer from before the room was there means', async () => {
		const name = freshRoom();
		const a = client().room(name);
		const b = client({
			// Says that there is no room, long after there is one.
			fetch: meddling(/rooms\/[^/]+$/, { after: () => pause(400) }),
		}).room(name);
		await b.subscribe().ready;
		const late = b.info();
		await pause(100);
		await a.send('0');
		await until(() => shown(b).length === 1);
		await b.log(); // tells which life it is
		await late;
		await pause(100);
		expect(shown(b)).toEqual(['0']);
		expect(b.timeline.getSnapshot()).toMatchObject({ status: 'live', headSeq: 1 });
	});
});

describe('a page that crosses with events', () => {
	it.each(['before', 'after'] as const)('counts once what was heard %s it was read', async (when) => {
		const name = freshRoom();
		const a = client().room(name);
		const m = await a.send('m');
		const heard: string[] = [];
		let b: Room;
		const write = async () => {
			await a.react(m, '👍');
			await a.send({ body: 'reply', thread: m.id });
			await a.edit(m, { body: 'M' });
			await a.send('n');
			await until(() => heard.length === 4);
		};
		b = client({ fetch: meddling(/view=messages/, { [when]: write }) }).room(name);
		b.onEvent((e) => heard.push(e.type));
		await b.subscribe().ready;
		const list = b.list();
		list.subscribe(() => {});
		await list.load();
		expect(list.getSnapshot().messages).toMatchObject([
			{ body: 'n' },
			{ body: 'M', edited: true, reactions: { '👍': 1 }, score: 1, replyCount: 1 },
		]);
	});

	it('is not added to by an event that comes later and is on it', async () => {
		const name = freshRoom();
		const a = client().room(name);
		const m = await a.send('m');
		const b = client({ timeline: { gapDelay: 300 } }).room(name);
		await b.subscribe().ready;
		server.dropDeliveries(1);
		await a.react(m, '👍');
		const list = b.list({ order: 'old' });
		list.subscribe(() => {});
		await list.load();
		server.tellHead('chat', name);
		await until(() => b.timeline.getSnapshot().headSeq === 2);
		expect(list.getSnapshot().messages).toMatchObject([{ reactions: { '👍': 1 }, score: 1 }]);
		await a.unreact(m, '👍');
		await until(() => list.getSnapshot().messages[0]!.score === 0);
	});

	it('keeps on further pages what was heard while they were on their way', async () => {
		const name = freshRoom();
		const a = client().room(name);
		const first = await a.send('0');
		await a.send('1');
		let heard = 0;
		const b = client({
			fetch: meddling(/cursor=/, {
				after: async () => {
					await a.react(first, '👍');
					await until(() => heard === 1);
				},
			}),
		}).room(name);
		b.onEvent(() => heard++);
		await b.subscribe().ready;
		const list = b.list({ limit: 1 });
		list.subscribe(() => {});
		await list.load();
		await list.loadMore();
		expect(list.getSnapshot().messages).toMatchObject([{ body: '1', score: 0 }, { body: '0', score: 1 }]);
	});
});

it.each([-86_400_000, 86_400_000])('goes by the seconds left, not by a clock that is off by %i ms', async (off) => {
	server.clockAhead = off;
	const flux = client();
	const room = flux.room(freshRoom());
	await room.info();
	await room.subscribe().ready;
	await room.info();
	await pause(100);
	expect(server.requests.filter((r) => r.includes('/v1/session'))).toHaveLength(1);

	// A mute ends by the server's clock as well.
	const until_ = new Date(Date.now() + off + 1_000).toISOString();
	server.restrict(flux.session.getSnapshot().participant!.id, { code: 'muted', until: until_ });
	await expect(room.send('x')).rejects.toMatchObject({ code: 'muted' });
	expect(room.state.getSnapshot().restriction).toEqual({ code: 'muted', until: until_ });
	await until(() => room.state.getSnapshot().canWrite);
});

it('waits as long as a server that is unavailable guesses', async () => {
	const room = client().room(freshRoom());
	await room.info();
	server.failRequests(1, 503, 'unavailable', 1);
	const began = Date.now();
	await room.send('x');
	expect(Date.now() - began).toBeGreaterThanOrEqual(990);
});
