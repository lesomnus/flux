// What staff and rate limits do to a client, against the fake. The admin package
// has a shorter round of it against the real server.
import { createFlux, type Flux, type FluxOptions, isErased, type Room } from '@lesomnus/flux';
import { FakeServer, freshRoom, until } from '@lesomnus/flux-testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let server: FakeServer;
const open: Flux[] = [];
beforeEach(async () => {
	server = await new FakeServer({
		boards: [{ id: 'chat', preset: 'chat' }, { id: 'open', publicRead: true }, { id: 'fickle', anonymity: 'session' }],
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
const idOf = async (f: Flux) => (await f.open()).participant!.id;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const soon = (ms: number) => new Date(Date.now() + ms).toISOString();
const posts = () => server.requests.filter((r) => r.startsWith('POST') && r.endsWith('/events')).length;

describe('a site that takes nothing for now', () => {
	it('says so before anybody tries, and why after', async () => {
		const name = freshRoom();
		const a = client().room(name);
		const m = await a.send('from before');
		server.restrictBoard('chat');
		const flux = client();
		const room = flux.room(name);
		await room.subscribe().ready;
		await room.info();
		expect(room.state.getSnapshot()).toMatchObject({
			canWrite: false, canReact: false, canPin: false, closed: false, restriction: { code: 'restricted', until: null, reason: null },
		});
		const before = posts();
		const refusal = { code: 'restricted', reason: 'billing', status: 403, retryable: false };
		await expect(client().room(freshRoom()).send('x')).rejects.toMatchObject(refusal);
		expect(posts() - before).toBe(1);
		await expect(room.send('x')).rejects.toMatchObject({ code: 'restricted', reason: 'billing', retryable: false });
		await until(() => room.state.getSnapshot().restriction?.reason === 'billing');
		await room.info();
		expect(room.state.getSnapshot().restriction).toEqual({ code: 'restricted', until: null, reason: 'billing' });

		// Taking back goes on, and is no sign that the rest does.
		await expect(a.send('x')).rejects.toMatchObject({ code: 'restricted' });
		await a.redact(m);
		expect(a.state.getSnapshot().restriction?.code).toBe('restricted');

		server.restrictBoard('chat', null);
		await room.info();
		expect(room.state.getSnapshot()).toMatchObject({ canWrite: true, restriction: null });
		await room.send('again');
	});

	it('is told apart from what the policies do not let somebody do', async () => {
		const room = client().room(freshRoom());
		server.setRoom('chat', room.name, { write: 'writers' });
		await flushed(room);
		expect(room.state.getSnapshot()).toMatchObject({ canWrite: false, canReact: true, restriction: null });
		server.setRoom('chat', room.name, { write: null, closed: true });
		await room.info();
		expect(room.state.getSnapshot()).toMatchObject({ canWrite: false, restriction: null });
	});
});

/** Reads the room as a participant. */
async function flushed(room: Room): Promise<void> {
	await room.subscribe().ready;
	await room.info();
}

describe('a room that staff change', () => {
	it('tells what may be done in it, and follows', async () => {
		const name = freshRoom();
		const room = client().room(name);
		expect(room.state.getSnapshot()).toMatchObject({ info: null, canWrite: false });
		expect(await room.info()).toMatchObject({ closed: false, canWrite: true, canReact: true });
		await room.subscribe().ready;
		expect(room.state.getSnapshot()).toMatchObject({ canWrite: true, canReact: true, closed: false });

		server.setRoom('chat', name, { write: 'writers' });
		await until(() => !room.state.getSnapshot().canWrite);
		expect(room.state.getSnapshot()).toMatchObject({ canReact: true, info: { write: 'writers' } });
		server.setRoom('chat', name, { write: null, closed: true });
		await until(() => room.state.getSnapshot().closed);
		expect(room.state.getSnapshot()).toMatchObject({ canWrite: false, canReact: false });
		await expect(room.send('x')).rejects.toMatchObject({ code: 'forbidden' });
		server.setRoom('chat', name, { closed: false });
		await until(() => room.state.getSnapshot().canWrite);
	});

	it('is asked about again after a socket was away, and after a refusal', async () => {
		const name = freshRoom();
		const room = client().room(name);
		await room.info();
		await room.subscribe().ready;
		server.setRoom('chat', name, { closed: true }, false);
		await expect(room.send('x')).rejects.toMatchObject({ code: 'forbidden' });
		await until(() => room.state.getSnapshot().closed);

		server.setRoom('chat', name, { closed: false }, false);
		server.cutSockets();
		await until(() => !room.state.getSnapshot().closed);
	});

	it('offers a form before there is a session, and learns more with one', async () => {
		const flux = client({ board: 'open', publicRead: true });
		const room = flux.room('r');
		expect(await room.info()).toMatchObject({ canWrite: false });
		expect(room.state.getSnapshot()).toMatchObject({ canWrite: true });
		expect(flux.session.getSnapshot().status).toBe('idle');
		await flux.open();
		await until(() => room.state.getSnapshot().info!.canWrite);
	});
});

describe('a deleted room', () => {
	it('is empty, and goes on from seq 1', async () => {
		const name = freshRoom();
		const a = client().room(name);
		const b = client().room(name);
		for (let i = 0; i < 3; i++) await a.send(`old ${i}`);
		const list = b.list();
		list.subscribe(() => {});
		await list.load();
		await b.info();
		await b.subscribe().ready;
		await b.markRead(3);

		server.deleteRoom('chat', name);
		await until(() => shown(b).length === 0);
		expect(b.timeline.getSnapshot()).toMatchObject({ status: 'live', headSeq: 0, hasMore: false });
		expect(b.state.getSnapshot().info).toMatchObject({ headSeq: 0, readSeq: 0 });
		expect(list.getSnapshot()).toMatchObject({ messages: [], status: 'ready' });

		for (let i = 0; i < 5; i++) await a.send(`new ${i}`);
		await until(() => shown(b).length === 5);
		expect(shown(b)).toEqual([0, 1, 2, 3, 4].map((i) => `new ${i}`));
		expect(list.getSnapshot().messages).toHaveLength(5);
		await b.markRead(1);
		await until(() => server.frames.filter((f) => f.op === 'read').length === 2);
	});

	it('loses nothing that was written to it before the news came', async () => {
		const name = freshRoom();
		const a = client().room(name);
		const b = client({ timeline: { pageSize: 2 } }).room(name);
		for (let i = 0; i < 6; i++) await a.send(`old ${i}`);
		await b.subscribe().ready;
		const list = b.list();
		list.subscribe(() => {});
		await list.load();
		server.deleteRoom('chat', name, false);
		await a.send('new'); // seq 1, which b does not hold
		await pause(50);
		expect(shown(b)).toEqual(['old 4', 'old 5']);
		server.tellRoom('chat', name, true);
		await until(() => shown(b).join() === 'new');
		expect(b.timeline.getSnapshot()).toMatchObject({ status: 'live', headSeq: 1 });
		expect(list.getSnapshot().messages.map((m) => m.body)).toEqual(['new']);
	});

	it('is not haunted by an event that comes late', async () => {
		const name = freshRoom();
		const a = client().room(name);
		const b = client().room(name);
		for (let i = 0; i < 3; i++) await a.send(`old ${i}`);
		await b.subscribe().ready;
		server.reorderDeliveries(1_000_000); // holds what is sent next
		await a.send('late');
		server.deleteRoom('chat', name);
		await until(() => shown(b).length === 0);
		server.releaseDeliveries();
		await pause(100);
		await a.send('new');
		await until(() => shown(b).join() === 'new' && b.timeline.getSnapshot().status === 'live', 'it to settle', 15_000);
		expect(b.timeline.getSnapshot().headSeq).toBe(1);
	});
});

describe('somebody muted or banned', () => {
	it('hears until when they are muted, and is let in again then', async () => {
		const name = freshRoom();
		const flux = client();
		const room = flux.room(name);
		await room.info();
		const till = soon(1_500);
		server.restrict(await idOf(flux), { code: 'muted', until: till });
		await expect(room.send('x')).rejects.toMatchObject({ code: 'muted', status: 403, until: till, retryable: false });
		expect(room.state.getSnapshot()).toMatchObject({ canWrite: false, restriction: { code: 'muted', until: till } });
		expect(posts()).toBe(1);
		await until(() => room.state.getSnapshot().canWrite);
		expect(room.state.getSnapshot().restriction).toBeNull();
		await room.retry(room.timeline.getSnapshot().messages[0]!.id);
	});

	it('hears it over the socket too, and that it is for good', async () => {
		const flux = client();
		const room = flux.room(freshRoom());
		await room.info();
		await room.subscribe().ready;
		const id = await idOf(flux);
		server.restrict(id, { code: 'muted' });
		await expect(room.send('x')).rejects.toMatchObject({ code: 'muted', until: undefined });
		expect(room.state.getSnapshot().restriction).toEqual({ code: 'muted', until: null });
		server.restrict(id, null);
		await room.send('y');
		expect(room.state.getSnapshot().restriction).toBeNull();
		await until(() => room.state.getSnapshot().canWrite);
	});

	it('hears of it, and of the end of it, without writing', async () => {
		const flux = client();
		const room = flux.room(freshRoom());
		await room.info();
		await room.subscribe().ready;
		const id = await idOf(flux);
		server.restrict(id, { code: 'muted' });
		await until(() => room.state.getSnapshot().restriction);
		expect(room.state.getSnapshot()).toMatchObject({ canWrite: false, restriction: { code: 'muted', until: null }, info: { refused: { code: 'muted' } } });
		server.restrict(id, null);
		await until(() => room.state.getSnapshot().canWrite);
		expect(room.state.getSnapshot().restriction).toBeNull();
		expect(posts()).toBe(0);

		server.setRoom('chat', room.name, { write: 'writers' });
		await until(() => !room.state.getSnapshot().canWrite);
		server.setRoles(id, ['writer']);
		await until(() => room.state.getSnapshot().canPin);
		expect(room.state.getSnapshot().canWrite).toBe(true);
	});

	it('is told of a mute that was there before, by the first read', async () => {
		const flux = client();
		const room = flux.room(freshRoom());
		const till = soon(1_200);
		server.restrict(await idOf(flux), { code: 'muted', until: till });
		await room.info();
		expect(room.state.getSnapshot().restriction).toEqual({ code: 'muted', until: till });
		await until(() => room.state.getSnapshot().canWrite); // nobody tells that it ended
	});

	it('reads on, live, as nobody when banned from the board', async () => {
		const name = freshRoom();
		const flux = client();
		const room = flux.room(name);
		await room.subscribe().ready;
		await room.send('before');
		const till = soon(2_000);
		server.restrict(await idOf(flux), { code: 'banned', until: till });
		await until(() => flux.session.getSnapshot().restriction);
		expect(flux.session.getSnapshot()).toMatchObject({
			status: 'open',
			participant: null,
			canWrite: false,
			restriction: { code: 'banned', until: till },
		});
		await client().room(name).send('after');
		await until(() => shown(room).length === 2);
		expect(room.timeline.getSnapshot().messages[0]).toMatchObject({ body: 'before' });
		await expect(room.send('x')).rejects.toMatchObject({ code: 'forbidden' });

		await until(() => flux.session.getSnapshot().participant);
		expect(flux.session.getSnapshot().restriction).toBeNull();
	});

	it('loses one room when banned from one', async () => {
		const [name, other] = [freshRoom(), freshRoom()];
		const flux = client();
		const [a, b] = [flux.room(name), flux.room(other)];
		await Promise.all([a.subscribe().ready, b.subscribe().ready]);
		server.restrict(await idOf(flux), { code: 'banned', room: name });
		await until(() => a.timeline.getSnapshot().status === 'error');
		expect(a.timeline.getSnapshot().error).toMatchObject({ code: 'banned' });
		expect(a.state.getSnapshot().restriction).toEqual({ code: 'banned', until: null });
		await until(() => b.timeline.getSnapshot().status === 'live');
		await b.send('here still');
		expect(flux.session.getSnapshot()).toMatchObject({ restriction: null, canWrite: true });
		expect(server.requests.filter((r) => r.includes('/v1/session'))).toHaveLength(1);

		server.restrict(await idOf(flux), null);
		await until(() => a.timeline.getSnapshot().status === 'live');
		await a.send('back');
	});

	it('comes back to the room by itself when the ban is over', async () => {
		const flux = client();
		const room = flux.room(freshRoom());
		await room.subscribe().ready;
		server.restrict(await idOf(flux), { code: 'banned', room: room.name, until: soon(1_200) });
		await until(() => room.timeline.getSnapshot().status === 'error');
		await until(() => room.timeline.getSnapshot().status === 'live');
		expect(room.state.getSnapshot().restriction).toBeNull();
	});

	it('is not made somebody else where every session is a new participant', async () => {
		const flux = client({ board: 'fickle' });
		await flux.open();
		server.failRequests(1, 403, 'banned');
		await expect(flux.renew()).rejects.toMatchObject({ code: 'banned' });
	});
});

describe('rate limits', () => {
	it.each(['HTTP', 'the socket'])('waits as long as it is told, over %s', async (way) => {
		const room = client().room(freshRoom());
		await room.info();
		if (way !== 'HTTP') await room.subscribe().ready;
		server.limitWrites(1, 1);
		const began = Date.now();
		await room.send('patient');
		expect(Date.now() - began).toBeGreaterThanOrEqual(990);
		// The second try is over HTTP either way.
		expect(posts()).toBe(way === 'HTTP' ? 2 : 1);
	});

	it('gives up at once when that is long', async () => {
		const room = client().room(freshRoom());
		server.limitWrites(9, 60);
		await expect(room.send('x')).rejects.toMatchObject({ code: 'rate_limited', retryAfter: 60_000 });
		expect(posts()).toBe(1);
	});

	it('does not ask for sessions while it may not', async () => {
		const flux = client();
		const room = flux.room(freshRoom());
		server.failRequests(1, 429, 'rate_limited', 1);
		const began = Date.now();
		await expect(flux.open()).rejects.toMatchObject({ code: 'rate_limited', retryAfter: 1_000 });
		await expect(flux.open()).rejects.toMatchObject({ code: 'rate_limited' });
		expect(server.requests).toHaveLength(1);
		const s = room.subscribe();
		await s.ready;
		expect(Date.now() - began).toBeGreaterThanOrEqual(950);
		expect(server.requests.filter((r) => r.includes('/v1/session'))).toHaveLength(2);
	});
});

it('takes a redaction by staff like any other', async () => {
	const room = client().room(freshRoom());
	await room.subscribe().ready;
	const m = await room.send('rude');
	server.redactByStaff('chat', room.name, m.id);
	await until(() => room.timeline.getSnapshot().messages[0]!.redacted);
	expect((await room.log({ after: 1 }))[0]!.sender).toEqual({ id: 'staff', kind: 'staff', name: 'staff' });
});

it('takes the name off what somebody wrote whose data was erased', async () => {
	const name = freshRoom();
	const flux = client({ name: 'Ada' });
	const mine = await flux.room(name).send('about me');
	const room = client().room(name);
	await room.send('hers was first');
	await room.subscribe().ready;
	const list = room.list();
	list.subscribe(() => {});
	await list.load();
	expect(room.timeline.getSnapshot().messages[0]!.sender!.name).toBe('Ada');
	server.erase(await idOf(flux));
	const seen = () => [room.timeline.getSnapshot().messages[0]!, list.getSnapshot().messages[1]!];
	await until(() => seen().every((m) => m.redacted));
	for (const m of seen()) {
		expect(m).toMatchObject({ id: mine.id, body: '', sender: { id: 'erased', name: 'erased', kind: 'anon' } });
		expect(isErased(m.sender)).toBe(true);
	}
	expect((await room.log({ limit: 1 }))[0]).toMatchObject({ body: null, content: null, redacted: true, sender: { id: 'erased' } });
});

it('begins a list anew when a page is of another life of the room', async () => {
	const name = freshRoom();
	const room = client({ board: 'open', publicRead: true }).room(name);
	const other = client({ board: 'open' }).room(name);
	for (let i = 0; i < 4; i++) await other.send(`old ${i}`);
	const list = room.list({ order: 'old', limit: 2 });
	list.subscribe(() => {});
	await list.load();
	server.deleteRoom('open', name);
	for (let i = 0; i < 5; i++) await other.send(`new ${i}`);
	await list.loadMore();
	await until(() => list.getSnapshot().status === 'ready');
	expect(list.getSnapshot().messages.map((m) => m.body)).toEqual(['new 0', 'new 1']);
	expect((await room.messages()).generation).toMatch(/^g/);
});
