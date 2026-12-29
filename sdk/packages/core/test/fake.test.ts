// What only a server that misbehaves on demand, or forgets, can show. These run
// against the fake alone, whatever FLUX_TEST_URL says.
import { createFlux, type Flux, type FluxOptions, type Room } from '@lesomnus/flux';
import { FakeServer, freshRoom, signUserToken, until } from '@lesomnus/flux-testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let server: FakeServer;
const open: Flux[] = [];
beforeEach(async () => {
	server = await new FakeServer({
		boards: [{ id: 'chat', preset: 'chat' }, { id: 'quiet', typing: false }, { id: 'fickle', anonymity: 'session' }, { id: 'found', search: true }],
	}).start();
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

it('fills in deliveries the server lost and reorders those it mixed up', async () => {
	const name = freshRoom();
	const a = client().room(name);
	const b = client().room(name);
	await b.subscribe().ready;
	server.dropDeliveries(2);
	for (let i = 0; i < 3; i++) await a.send(`${i}`);
	await until(() => shown(b).length === 3);
	server.reorderDeliveries(3);
	for (let i = 3; i < 6; i++) await a.send(`${i}`);
	await until(() => shown(b).length === 6);
	expect(shown(b)).toEqual(['0', '1', '2', '3', '4', '5']);
});

it('drops a message from the outbox that is in the log, though the room is closed now', async () => {
	const m = new Map<string, string>();
	const o = { storage: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }, seed: 'the same one for both of the pages' };
	const name = freshRoom();
	const flux = client({ ...o, retryDelay: 600_000 });
	await flux.open();
	server.loseAnswers(1);
	flux.room(name).send('there').catch(() => {});
	await until(() => server.requests.some((r) => r.startsWith('POST') && r.endsWith('/events')));
	await new Promise((r) => setTimeout(r, 50));
	server.setRoom('chat', name, { closed: true });

	const room = client(o).room(name);
	await room.subscribe().ready;
	await until(() => m.get('flux.outbox.chat') === '[]');
	await new Promise((r) => setTimeout(r, 100));
	expect(room.timeline.getSnapshot().messages).toMatchObject([{ body: 'there', status: 'sent' }]);
	expect(m.get('flux.outbox.chat')).toBe('[]');
});

describe('a head told unasked', () => {
	const pause = () => new Promise((r) => setTimeout(r, 300));
	const reads = () => server.requests.filter((r) => r.startsWith('GET')).length;

	it('is caught up with in a quiet room', async () => {
		const name = freshRoom();
		const a = client().room(name);
		const flux = client();
		const b = flux.room(name);
		await b.subscribe().ready;
		await a.send('0');
		await until(() => shown(b).length === 1);
		const heard: number[] = [];
		b.onEvent((e) => heard.push(e.seq));
		server.dropDeliveries(3);
		for (let i = 1; i < 4; i++) await a.send(`${i}`);
		await pause();
		expect(shown(b)).toEqual(['0']);

		server.tellHead('chat', name);
		server.tellHead('chat', name);
		await until(() => shown(b).length === 4);
		expect(shown(b)).toEqual(['0', '1', '2', '3']);
		expect(heard).toEqual([2, 3, 4]);
		expect(server.requests.filter((r) => r.includes('after='))).toHaveLength(1);
		expect(b.timeline.getSnapshot()).toMatchObject({ status: 'live', headSeq: 4 });
	});

	it('is read up to at once, without the time that late events get', async () => {
		const name = freshRoom();
		const a = client().room(name);
		const b = client({ timeline: { gapDelay: 60_000 } }).room(name);
		await a.send('0');
		await b.subscribe().ready;
		server.dropDeliveries(1);
		await a.send('1');
		await a.send('2');
		await pause();
		expect(shown(b)).toEqual(['0']);
		server.tellHead('chat', name);
		await until(() => shown(b).length === 3, 'the rest', 1_000);
		// The same after a reconnect.
		server.dropDeliveries(1);
		await a.send('3');
		await a.send('4');
		server.cutSockets();
		await until(() => shown(b).length === 5, 'the rest', 1_000);
	});

	it('costs no read when nothing is missing', async () => {
		const name = freshRoom();
		const room = client().room(name);
		await room.subscribe().ready;
		server.tellHead('chat', name);
		for (let i = 0; i < 3; i++) await room.send(`${i}`);
		await until(() => room.timeline.getSnapshot().headSeq === 3);
		// Somebody there before the room was asks once which life it is in (`GET R`, not `/held`).
		await until(() => server.requests.some((r) => r.startsWith('GET') && /\/rooms\/[^/]+$/.test(r)));
		await pause();
		const before = reads();
		server.tellHead('chat', name);
		server.tellHead('chat', name, 1); // read before the events that overtook it
		await pause();
		expect(reads()).toBe(before);
		expect(shown(room)).toEqual(['0', '1', '2']);
		expect(room.timeline.getSnapshot().status).toBe('live');
	});

	it('may come before the answer to a first sub', async () => {
		const name = freshRoom();
		const a = client().room(name);
		for (let i = 0; i < 3; i++) await a.send(`${i}`);
		const flux = client();
		const b = flux.room(name);
		server.crossSubs(1, 1);
		await b.subscribe().ready;
		await until(() => shown(b).length === 3);
		expect(shown(b)).toEqual(['0', '1', '2']);
		expect(server.frames.filter((f) => f.op === 'sub')).toHaveLength(1);
		await a.send('3');
		await until(() => shown(b).length === 4);
		expect(flux.connection.getSnapshot()).toMatchObject({ status: 'open', error: null });
	});

	it('may come before the answer to a sub after reconnecting', async () => {
		const name = freshRoom();
		const a = client().room(name);
		const b = client().room(name);
		await a.send('0');
		await b.subscribe().ready;
		server.dropDeliveries(2);
		await a.send('1');
		await a.send('2');
		server.crossSubs(1, 1);
		server.cutSockets();
		await until(() => shown(b).length === 3 && b.timeline.getSnapshot().status === 'live');
		await pause();
		expect(shown(b)).toEqual(['0', '1', '2']);
		expect(b.timeline.getSnapshot().status).toBe('live');
	});

	it('starts over when too much is missing', async () => {
		const name = freshRoom();
		const a = client().room(name);
		const b = client({ timeline: { maxCatchUp: 5, pageSize: 3 } }).room(name);
		await b.subscribe().ready;
		server.dropDeliveries(10);
		for (let i = 0; i < 10; i++) await a.send(`${i}`);
		server.tellHead('chat', name);
		await until(() => shown(b).length === 3);
		expect(shown(b)).toEqual(['7', '8', '9']);
		expect(b.timeline.getSnapshot().hasMore).toBe(true);
	});

	it('brings the floor along', async () => {
		const name = freshRoom();
		const a = client().room(name);
		for (let i = 0; i < 6; i++) await a.send(`${i}`);
		const b = client({ timeline: { pageSize: 2 } }).room(name);
		await b.subscribe().ready;
		expect(b.timeline.getSnapshot().hasMore).toBe(true);
		server.retain('chat', name, 2);
		const before = reads();
		server.tellHead('chat', name);
		await until(() => !b.timeline.getSnapshot().hasMore);
		expect(reads()).toBe(before);
		expect(shown(b)).toEqual(['4', '5']);

		// What was missed may be gone by the time it is told.
		server.dropDeliveries(3);
		for (let i = 6; i < 9; i++) await a.send(`${i}`);
		server.retain('chat', name, 1);
		server.tellHead('chat', name);
		await until(() => b.timeline.getSnapshot().headSeq === 9);
		expect(shown(b)).toEqual(['4', '5', '8']);
	});
});

it('is answered with the first event when the server lost the answer', async () => {
	const room = client().room(freshRoom());
	server.loseAnswers(1);
	expect((await room.send('x')).seq).toBe(1);
	expect(await room.log()).toHaveLength(1);
});

it('renews before the session ends, on the socket that is open', async () => {
	server.sessionTtl = 2_000; // which is 1 whole second when it is told
	const flux = client();
	const room = flux.room(freshRoom());
	await room.subscribe().ready;
	// One when it opens, and one each time it renews.
	await until(() => server.frames.filter((f) => f.op === 'hello').length >= 3, 'two renewals', 15_000);
	expect(server.requests.filter((r) => r.startsWith('GET /v1/ws')).length).toBe(0);
	expect(flux.connection.getSnapshot()).toMatchObject({ status: 'open', error: null });
	await room.send('fine');
});

it('gets a new session when the server forgot all of them', async () => {
	const flux = client();
	const room = flux.room(freshRoom());
	await room.send('1');
	server.expireSessions();
	await room.send('2');
	server.expireSessions();
	await room.subscribe().ready;
	expect(shown(room)).toEqual(['1', '2']);
});

it('waits out an outage', async () => {
	const flux = client({ sendAttempts: 10 });
	const room = flux.room(freshRoom());
	await room.subscribe().ready;
	server.outage(true);
	const sending = room.send('through it');
	await new Promise((r) => setTimeout(r, 200));
	expect(room.timeline.getSnapshot().messages).toMatchObject([{ status: 'pending' }]);
	server.outage(false);
	await sending;
	await until(() => room.timeline.getSnapshot().status === 'live');
	expect(shown(room)).toEqual(['through it']);
});

it('goes on where retention removed what it missed', async () => {
	const name = freshRoom();
	const a = client().room(name);
	const b = client().room(name);
	const m = await a.send('0');
	const s = b.subscribe();
	await s.ready;
	s.close();
	await a.send('1');
	await a.react(m, '👍');
	for (let i = 2; i < 6; i++) await a.send(`${i}`);
	server.retain('chat', name, 5); // seqs 3.. stay, but 3 reacts to what went
	await b.subscribe().ready;
	expect(shown(b)).toEqual(['0', '2', '3', '4', '5']);

	const c = client({ timeline: { pageSize: 2 } }).room(name);
	await c.subscribe().ready;
	while (c.timeline.getSnapshot().hasMore) await c.timeline.loadMore();
	expect(shown(c)).toEqual(['2', '3', '4', '5']);
});

it('reads on when what is gone was the head itself', async () => {
	const name = freshRoom();
	const a = client().room(name);
	const b = client().room(name);
	const m = await a.send('0');
	const s = b.subscribe();
	await s.ready;
	s.close();
	await a.send('1');
	await a.react(m, '👍');
	server.retain('chat', name, 2); // leaves 2 of 3
	const before = server.requests.length;
	await b.subscribe().ready;
	expect(shown(b)).toEqual(['0', '1']);
	expect(b.timeline.getSnapshot()).toMatchObject({ status: 'live', headSeq: 3 });
	expect(server.requests.length).toBe(before + 1);
	await a.send('2');
	await until(() => shown(b).length === 3);
});

it('starts over when the room was deleted and written again', async () => {
	const name = freshRoom();
	const a = client().room(name);
	const b = client().room(name);
	for (let i = 0; i < 3; i++) await a.send(`old ${i}`);
	await b.subscribe().ready;
	server.deleteRoom('chat', name, false); // and nobody hears of it
	await a.send('new');
	await until(() => shown(b).join() === 'new');
});

it('forgets the oldest past maxEvents and can read them again', async () => {
	const name = freshRoom();
	const a = client().room(name);
	const b = client({ timeline: { maxEvents: 10 } }).room(name);
	await b.subscribe().ready;
	for (let i = 0; i < 11; i++) await a.send(`${i}`);
	await until(() => b.timeline.getSnapshot().headSeq === 11);
	expect(shown(b)).toEqual(['2', '3', '4', '5', '6', '7', '8', '9', '10']);
	expect(b.timeline.getSnapshot().hasMore).toBe(true);
	await b.timeline.loadMore();
	expect(shown(b)).toHaveLength(11);
});

it('reports a room the server will not subscribe, and leaves the others alone', async () => {
	const flux = client();
	const rooms = Array.from({ length: 51 }, () => flux.room(freshRoom()));
	const all = await Promise.allSettled(rooms.map((r) => r.subscribe().ready));
	expect(all.filter((r) => r.status === 'rejected')).toHaveLength(1);
	expect(all.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'too_large' } });
	expect(rooms.filter((r) => r.timeline.getSnapshot().status === 'live')).toHaveLength(50);
});

describe('a room that was refused', () => {
	const subsOf = (r: Room) => server.frames.filter((f) => f.op === 'sub' && f['room'] === r.name).length;
	/** 50 that are live, and one that is not. */
	const full = async () => {
		const flux = client({ socket: { minDelay: 20, maxDelay: 100, linger: 20 } });
		const rooms = Array.from({ length: 50 }, () => flux.room(freshRoom()));
		const subs = rooms.map((r) => r.subscribe());
		await Promise.all(subs.map((s) => s.ready));
		const over = flux.room(freshRoom());
		return { flux, rooms, subs, over };
	};

	it('does not keep the socket, nor is it asked for again', async () => {
		const { flux, rooms, subs, over } = await full();
		const refused = over.subscribe();
		await expect(refused.ready).rejects.toMatchObject({ code: 'too_large' });
		refused.close();
		for (const s of subs.slice(1)) s.close();

		server.cutSockets();
		await until(() => rooms[0]!.timeline.getSnapshot().status === 'reconnecting');
		await until(() => rooms[0]!.timeline.getSnapshot().status === 'live');
		expect([subsOf(rooms[0]!), subsOf(rooms[1]!), subsOf(over)]).toEqual([2, 1, 1]);

		subs[0]!.close();
		await until(() => flux.connection.getSnapshot().status === 'idle');
	});

	it('is live when it is subscribed again and there is room, whatever comes late for the first time', async () => {
		const { flux, subs, over } = await full();
		const first = over.subscribe();
		// All of it is under way before the refusal comes.
		subs[0]!.close();
		first.close();
		const second = over.subscribe();
		await second.ready;
		await client().room(over.name).send('hi');
		await until(() => shown(over).length === 1);
		expect(subsOf(over)).toBe(2);
		for (const s of [...subs, second]) s.close();
		await until(() => flux.connection.getSnapshot().status === 'idle');
	});
});

it('says nothing of typing where the board has it off', async () => {
	const flux = client({ board: 'quiet' });
	const room = flux.room(freshRoom());
	await room.subscribe().ready;
	room.setTyping(true);
	await room.send('x');
	expect(server.frames.some((f) => f.op === 'typing')).toBe(false);
});

it('stays the visitor on a board where every session is a new participant', async () => {
	const flux = client({ board: 'fickle' });
	const room = flux.room(freshRoom());
	await room.subscribe().ready;
	const m = await room.send('x');
	const was = flux.session.getSnapshot().participant!.id;
	await flux.renew();
	expect(flux.session.getSnapshot().participant!.id).not.toBe(was);
	await room.send('y');
	expect(room.timeline.getSnapshot().messages.map((m) => m.mine)).toEqual([true, true]);
	await expect(room.redact(m)).rejects.toMatchObject({ code: 'forbidden' });
});

it('does not fail a message stored under the session before', async () => {
	const flux = client({ board: 'fickle', retryDelay: 100 });
	const room = flux.room(freshRoom());
	await flux.open();
	server.loseAnswers(1);
	const sending = room.send('x');
	await until(() => server.requests.some((r) => r.endsWith('/events')));
	await flux.renew();
	expect(await sending).toMatchObject({ body: 'x', seq: 1 });
	expect(await room.log()).toHaveLength(1);
});

describe('a search', () => {
	it('goes past pages with nothing on them, but not for ever', async () => {
		const flux = client({ board: 'found' });
		const room = flux.room(freshRoom());
		await room.send('needle');
		for (let i = 0; i < 12; i++) await room.send('hay');
		server.searchScan = 2;
		const list = flux.searchList({ delay: 0 });
		const asked = () => server.requests.filter((r) => r.includes('/search')).length;
		list.search('needle');
		await until(() => list.getSnapshot().status === 'ready');
		expect(list.getSnapshot()).toMatchObject({ results: [], hasMore: true });
		expect(asked()).toBe(5);
		await list.loadMore();
		expect(list.getSnapshot()).toMatchObject({ results: [{ event: { body: 'needle' } }], hasMore: false });
		expect(asked()).toBe(7);
	});

	it('is asked once when it took too long, and again when it is asked for', async () => {
		const flux = client({ board: 'found' });
		await flux.open();
		const list = flux.searchList({ delay: 0 });
		server.failRequests(1);
		server.searchComplete = false;
		list.search('a');
		await until(() => list.getSnapshot().status === 'error');
		expect(list.getSnapshot().error).toMatchObject({ code: 'unavailable' });
		list.search('a');
		await until(() => list.getSnapshot().status === 'ready');
		expect(list.getSnapshot()).toMatchObject({ complete: false, error: null });
	});
});

it('asks again to hide when the server was too busy to hear it', async () => {
	const secret = 'a secret for tests, 32 bytes long';
	const crowd = await new FakeServer({ boards: [{ id: 'seen', presenceList: 'optional' }], keys: { test: secret } }).start();
	try {
		const as = (sub: string) => client({ url: crowd.url, board: 'seen', userToken: signUserToken('test', secret, { sub, name: sub, exp: Math.floor(Date.now() / 1000) + 600 }) });
		const name = freshRoom();
		const [a, b] = [as('ann'), as('bob')];
		const list = () => a.room(name).present.getSnapshot();
		await Promise.all([a.room(name).subscribe().ready, b.room(name).subscribe().ready]);
		await until(() => list()?.participants.length === 2);
		crowd.limitSubs(1);
		b.presence.show = false;
		await until(() => list()?.participants.length === 1);
		expect(b.room(name).timeline.getSnapshot().status).toBe('live');

		// More than 200 are counted alone, and listed again once there are 180.
		const more = Array.from({ length: 200 }, (_, i) => as(`u${i}`));
		await Promise.all(more.map((f) => f.room(name).subscribe().ready));
		await until(() => list()?.truncated === true);
		expect(list()).toMatchObject({ participants: [], count: 202 });
		for (const f of more.slice(0, 20)) f.close();
		await until(() => list()?.count === 182);
		expect(list()!.truncated).toBe(true);
		more[20]!.close();
		await until(() => list()?.truncated === false);
		expect(list()!.participants).toHaveLength(180);
	} finally {
		await crowd.stop();
	}
}, 30_000);
