// What a writer and readers see of moderation, against the fake, which plays staff.
// The admin package has the same with the real server.
import { createFlux, type Flux, type FluxOptions, type Room } from '@lesomnus/flux';
import { FakeServer, FaultyNet, freshRoom, signUserToken, until } from '@lesomnus/flux-testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let server: FakeServer;
const open: Flux[] = [];
beforeEach(async () => {
	server = await new FakeServer({
		keys: { k: 'secret' },
		boards: [
			{ id: 'held', moderation: { mode: 'hold_all' } },
			{
				id: 'strict',
				moderation: { mode: 'hold_links', hideAfter: 2, maxLinks: 1, repeat: 1 },
				filters: [
					{ pattern: 'darn', action: 'mask' },
					{ pattern: 'awful', action: 'reject' },
					{ pattern: 'hmm', action: 'hold' },
				],
			},
		],
	}).start();
});
afterEach(async () => {
	for (const f of open.splice(0)) f.close();
	await server.stop();
});

function client(board: string, o: Partial<FluxOptions> = {}): Flux {
	const flux = createFlux({
		url: server.url,
		board,
		seed: crypto.randomUUID(),
		retryDelay: 20,
		socket: { minDelay: 20, maxDelay: 100 },
		...o,
	});
	open.push(flux);
	return flux;
}
const shown = (r: Room) => r.timeline.getSnapshot().messages.map((m) => `${m.status} ${m.body}`);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('a message that waits', () => {
	it('is shown as rejected when it was, before the next page sends it again', async () => {
		const name = freshRoom();
		const m = new Map<string, string>();
		const o = { storage: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }, seed: 'the same one for both of the pages' };
		const net = new FaultyNet();
		const flux = client('held', { ...o, fetch: net.fetch, retryDelay: 600_000 });
		await flux.open();
		net.onRequest = (method, url) => (method === 'POST' && url.endsWith('/events') ? 'after' : 'pass');
		flux.room(name).send('please').catch(() => {});
		const id = await until(() => server.waiting('held', name)[0]);
		server.reject('held', name, id);

		const room = client('held', o).room(name);
		await room.subscribe().ready;
		await until(() => m.get('flux.outbox.held') === '[]');
		await until(() => shown(room)[0]?.startsWith('rejected'));
		expect(shown(room)).toHaveLength(1);
	});

	it('stays what it is when it is sent again after the room holds nothing back any more', async () => {
		const name = freshRoom();
		const session = await fetch(`${server.url}/v1/session`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ board: 'held', seed: crypto.randomUUID() }),
		});
		const { token } = (await session.json()) as { token: string };
		const post = async (id: string, body: string) => {
			const r = await fetch(`${server.url}/v1/boards/held/rooms/${encodeURIComponent(name)}/events`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
				body: JSON.stringify({ id, type: 'm.message', body }),
			});
			return (await r.json()) as { event: object; duplicate: boolean };
		};
		const [waits, rejected] = [crypto.randomUUID(), crypto.randomUUID()];
		for (const id of [waits, rejected]) expect(await post(id, 'please')).toMatchObject({ duplicate: false, event: { held: true, seq: 0 } });
		server.reject('held', name, rejected);
		server.setRoom('held', name, { moderation: 'none' });

		expect(await post(waits, 'please')).toMatchObject({ duplicate: true, event: { held: true, seq: 0, redacted: false, body: 'please' } });
		expect(await post(rejected, 'please')).toMatchObject({ duplicate: true, event: { held: true, seq: 0, redacted: true, body: null } });
		expect(server.waiting('held', name)).toEqual([waits]);
		expect(await client('held').room(name).log()).toEqual([]);

		server.approve('held', name, waits);
		expect(await post(waits, 'please')).toMatchObject({ duplicate: true, event: { seq: 1 } });
	});

	it('stays with its writer until it is let through', async () => {
		const name = freshRoom();
		const mine = client('held').room(name);
		const others = client('held').room(name);
		await mine.subscribe().ready;
		await others.subscribe().ready;
		const e = await mine.send('please');
		expect(e).toMatchObject({ held: true, seq: 0 });
		await pause(100);
		expect(shown(mine)).toEqual(['held please']);
		expect(mine.timeline.getSnapshot().messages[0]).toMatchObject({ id: e.id, seq: null, mine: true });
		expect(shown(others)).toEqual([]);

		server.approve('held', name, e.id);
		await until(() => shown(mine)[0] === 'sent please');
		await until(() => shown(others)[0] === 'sent please');
		expect(mine.timeline.getSnapshot().messages).toMatchObject([{ id: e.id, seq: 1 }]);
	});

	it('is there after a reload, in lists as well, and says that it was rejected', async () => {
		const name = freshRoom();
		const seed = crypto.randomUUID();
		const first = client('held', { seed }).room(name);
		const [a, b] = [await first.send('a'), await first.send('b')];
		server.reject('held', name, a.id);

		const again = client('held', { seed }).room(name);
		expect((await again.held()).map((m) => m.status)).toEqual(['rejected', 'held']);
		await again.subscribe().ready;
		await until(() => shown(again).length === 2);
		expect(shown(again)).toEqual(['rejected ', 'held b']);
		expect(again.timeline.getSnapshot().messages[0]).toMatchObject({ redacted: true, content: null });

		const list = client('held', { seed }).room(name).list();
		list.subscribe(() => {});
		await list.load();
		await until(() => list.getSnapshot().messages.length === 2);
		expect(list.getSnapshot().messages.map((m) => m.id)).toEqual([b.id, a.id]);

		again.discard(a.id);
		await again.held();
		await until(() => shown(again).length === 1);
		await expect(client('held', { seed: null }).room(name).held()).rejects.toMatchObject({ code: 'forbidden' });
	});

	it('can be withdrawn, and one that was let through while away is not shown twice', async () => {
		const name = freshRoom();
		const room = client('held').room(name);
		await room.subscribe().ready;
		const [a, b] = [await room.send('a'), await room.send('b')];
		expect(await room.redact(a)).toMatchObject({ seq: 0 });
		expect(shown(room)).toEqual(['held b']);
		expect(server.waiting('held', name)).toEqual([b.id]);
		server.cutSockets();
		server.approve('held', name, b.id);
		await until(() => shown(room)[0] === 'sent b');
		await pause(100);
		expect(shown(room)).toEqual(['sent b']);
	});

	it('goes with its room, and with its writer', async () => {
		const name = freshRoom();
		server.setRoom('held', name, {});
		let sub = 'ada';
		const flux = client('held', { userToken: () => signUserToken('k', 'secret', { sub, exp: Date.now() }) });
		const room = flux.room(name);
		await room.subscribe().ready;
		await room.send('a');
		server.deleteRoom('held', name);
		await until(() => shown(room).length === 0);
		await room.send('b');
		sub = 'bob';
		await flux.renew();
		expect(shown(room)).toEqual([]);
		sub = 'ada';
		await flux.renew();
		await until(() => shown(room)[0] === 'held b');
	});

	it('is known when the answer to it was lost', async () => {
		const net = new FaultyNet();
		const room = client('held', { fetch: net.fetch }).room(freshRoom());
		const list = room.list();
		list.subscribe(() => {});
		await list.load();
		server.loseAnswers(1);
		expect(await room.send('a')).toMatchObject({ held: true });
		expect(list.getSnapshot().messages).toMatchObject([{ status: 'held', body: 'a' }]);
	});

	it('may be an edit, and the old text shows meanwhile', async () => {
		const name = freshRoom();
		const room = client('strict').room(name);
		await room.subscribe().ready;
		const m = await room.send('fine');
		expect(await room.edit(m, { body: 'see https://a.example' })).toMatchObject({ held: true, seq: 0 });
		await pause(50);
		expect(shown(room)).toEqual(['sent fine']);
		expect(await room.held()).toEqual([]);
		server.approve('strict', name, server.waiting('strict', name)[0]!);
		await until(() => shown(room)[0] === 'sent see https://a.example');
	});
});

it('says why a message was refused, and shows what was stored', async () => {
	const room = client('strict').room(freshRoom());
	await room.subscribe().ready;
	const why = (body: string) => room.send(body).then(() => null, (e) => [e.code, e.reason]);
	expect(await why('AWFUL')).toEqual(['invalid', 'blocked_word']);
	expect(await why('https://a https://b')).toEqual(['invalid', 'too_many_links']);
	expect(await why('once')).toBeNull();
	expect(await why('once')).toEqual(['invalid', 'repeated']);
	for (const m of room.timeline.getSnapshot().messages) room.discard(m.id);
	await room.send('darn it');
	expect(shown(room)).toEqual(['sent once', 'sent **** it']);
	await room.send('darn hmm');
	expect(shown(room).at(-1)).toBe('held **** hmm');
	const m = room.timeline.getSnapshot().messages[0]!;
	await expect(room.react(m, 'awful')).rejects.toMatchObject({ reason: 'blocked_word' });
	expect(await room.info()).toMatchObject({ moderation: 'hold_links' });
});

describe('a message hidden by reports', () => {
	it('is blank for all but its sender, and comes back', async () => {
		const name = freshRoom();
		const author = client('strict').room(name);
		const m = await author.send({ body: 'edgy', content: { a: 1 } });
		await author.edit(m, { body: 'edgier' });
		const [a, b, late] = [0, 1, 2].map(() => client('strict').room(name)) as [Room, Room, Room];
		for (const r of [author, a]) await r.subscribe().ready;
		const list = a.list();
		list.subscribe(() => {});
		await list.load();
		const counts = open[1]!.countList([name]);
		counts.subscribe(() => {});
		await counts.refresh();

		expect(await a.report(m, 'rude')).toBe(true);
		expect(await a.report(m)).toBe(false);
		await expect(author.report(m)).rejects.toMatchObject({ code: 'invalid' });
		await b.report(m);
		const views = () => [a.timeline.getSnapshot().messages[0]!, list.getSnapshot().messages[0]!];
		await until(() => views().every((v) => v.hidden));
		for (const v of views()) expect(v).toMatchObject({ body: '', content: null, redacted: false });
		await until(() => author.timeline.getSnapshot().messages[0]!.hidden);
		expect(author.timeline.getSnapshot().messages[0]!.body).toBe('edgier');
		expect(counts.getSnapshot().counts[0]!.messages).toBe(0);

		// This one never had the text.
		await late.subscribe().ready;
		const lateList = late.list();
		lateList.subscribe(() => {});
		await lateList.load();
		const [seen, listed] = [() => late.timeline.getSnapshot().messages[0]!, () => lateList.getSnapshot().messages[0]!];
		for (const v of [seen(), listed()]) expect(v).toMatchObject({ hidden: true, body: '' });

		server.dismiss('strict', name, m.id);
		await until(() => [...views(), seen(), listed()].every((v) => !v.hidden && v.body === 'edgier'));
		await until(() => !author.timeline.getSnapshot().messages[0]!.hidden);
		expect(counts.getSnapshot().counts[0]!.messages).toBe(1);
	});

	it('is no pin meanwhile, and counts once when it is redacted', async () => {
		const name = freshRoom();
		const flux = client('strict');
		const room = flux.room(name);
		const m = await client('strict').room(name).send('x');
		await room.info();
		await room.subscribe().ready;
		const counts = flux.countList([name]);
		counts.subscribe(() => {});
		await counts.refresh();
		for (const f of [client('strict'), client('strict')]) await f.room(name).report(m);
		await until(() => room.timeline.getSnapshot().messages[0]!.hidden);
		server.redactByStaff('strict', name, m.id);
		await until(() => room.timeline.getSnapshot().messages[0]!.redacted);
		expect(room.timeline.getSnapshot().messages[0]).toMatchObject({ hidden: false, body: '' });
		expect(counts.getSnapshot().counts[0]!.messages).toBe(0);
	});
});
