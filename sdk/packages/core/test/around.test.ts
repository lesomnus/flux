// The messages around one of them, against whichever server there is; what only the fake can do is at the end.
import type { Flux, FluxOptions, MessageWindow, Room } from '@lesomnus/flux';
import { type FaultyNet, freshRoom, until } from '@lesomnus/flux-testing';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { setup } from './harness.ts';

const t = setup();
const texts = (w: MessageWindow) => w.getSnapshot().messages.map((m) => m.body);
const reads = (net: FaultyNet) => net.requests.filter((r) => r.includes('view=log')).length;
const missing = { status: 'gone', messages: [], error: null };

/** One that is shown, and is read. */
async function open(room: Room, to: { id: string; seq: number | null }, limit?: number): Promise<MessageWindow> {
	const w = room.around(to, limit ? { limit } : {});
	w.subscribe(() => {});
	await w.load();
	return w;
}
const find = (w: MessageWindow, id: string) => w.getSnapshot().messages.find((m) => m.id === id)!;

async function talk(n: number, o: Partial<FluxOptions> = {}) {
	const name = freshRoom();
	const writer = t.client(o).flux.room(name);
	const sent = [];
	for (let i = 0; i < n; i++) sent.push(await writer.send(`m${i}`));
	const reader = t.client(o);
	return { name, writer, sent, ...reader, room: reader.flux.room(name) };
}

describe('a window', () => {
	it('is two reads, goes on both ways, and leaves the timeline and the read position alone', async () => {
		const { room, writer, sent, net } = await talk(40);
		await room.subscribe().ready;
		const before = room.timeline.getSnapshot();
		const was = reads(net);
		const w = room.around(sent[20]!, { limit: 5 });
		w.subscribe(() => {});
		expect(w.getSnapshot()).toMatchObject({ status: 'idle', messages: [], atStart: false, atEnd: false });
		const loaded = w.load();
		expect(w.load()).toBe(loaded);
		expect(w.getSnapshot().status).toBe('loading');
		await loaded;
		expect(reads(net) - was).toBe(2);
		expect(w.getSnapshot()).toMatchObject({ status: 'ready', atStart: false, atEnd: false });
		expect(texts(w)).toEqual([15, 16, 17, 18, 19, 20, 21, 22, 23, 24].map((i) => `m${i}`));
		await Promise.all([w.loadOlder(), w.loadNewer()]);
		expect(texts(w)).toEqual(Array.from({ length: 20 }, (_, i) => `m${i + 10}`));
		while (!w.getSnapshot().atStart) await w.loadOlder();
		while (!w.getSnapshot().atEnd) await w.loadNewer();
		expect(texts(w)).toEqual(sent.map((_, i) => `m${i}`));

		expect(room.timeline.getSnapshot()).toBe(before);
		expect((await room.info()).readSeq).toBe(0);
		expect(net.sent.some((f) => f.op === 'read')).toBe(false);

		// What is new goes to the timeline, and the window says that there is more.
		await writer.send('new');
		await until(() => room.timeline.getSnapshot().messages.at(-1)!.body === 'new');
		expect(w.getSnapshot().atEnd).toBe(false);
		expect(texts(w)).toHaveLength(40);
		await w.loadNewer();
		expect(texts(w).at(-1)).toBe('new');
		expect(w.getSnapshot().atEnd).toBe(true);
	});

	it('has the summaries of the server, and the visitor\'s own reactions as far as it has read', async () => {
		const { room, writer, sent, name } = await talk(3);
		const m = sent[0]!;
		await writer.edit(m, { body: 'edited' });
		await writer.react(m, '👍');
		await writer.send({ body: 'a reply', thread: m.id });
		await room.react(m, '🎉');
		for (let i = 0; i < 4; i++) await writer.send(`later ${i}`);
		const w = await open(room, m, 3);
		expect(find(w, m.id)).toMatchObject({ body: 'edited', edited: true, reactions: { '👍': 1, '🎉': 1 }, replyCount: 1, score: 2, myReactions: ['🎉'] });
		const theirs = await open(t.client().flux.room(name), m, 3);
		expect(find(theirs, m.id)).toMatchObject({ reactions: { '👍': 1, '🎉': 1 }, myReactions: [] });
	});

	it('says which reactions are the visitor\'s once it has read them, and to react again does no harm', async () => {
		const name = freshRoom();
		const seed = randomUUID();
		const first = t.client({ seed }).flux.room(name);
		const m = await first.send('hello');
		for (let i = 0; i < 4; i++) await first.send(`${i}`);
		await first.react(m, '👍');
		const again = t.client({ seed }).flux.room(name);
		const w = await open(again, m, 2);
		expect(find(w, m.id)).toMatchObject({ mine: true, reactions: { '👍': 1 }, myReactions: [] });
		expect(await again.toggleReaction(find(w, m.id), '👍')).toBeNull();
		expect(find(w, m.id)).toMatchObject({ reactions: { '👍': 1 }, myReactions: ['👍'] });

		const other = await open(t.client({ seed }).flux.room(name), m, 2);
		while (!other.getSnapshot().atEnd) await other.loadNewer();
		expect(find(other, m.id)).toMatchObject({ reactions: { '👍': 1 }, myReactions: ['👍'] });
	});

	it('changes in place while the room is live', async () => {
		const { room, writer, sent } = await talk(12);
		await room.subscribe().ready;
		const w = await open(room, sent[1]!, 3);
		const [a, b] = [sent[1]!, sent[2]!];
		await writer.react(a, '👍');
		await writer.edit(a, { body: 'edited' });
		await writer.send({ body: 'a reply', thread: a.id });
		await writer.redact(b);
		await until(() => find(w, b.id).redacted);
		expect(find(w, a.id)).toMatchObject({ body: 'edited', reactions: { '👍': 1 }, replyCount: 1 });
		// One's own counts once, though it comes as an answer and over the socket.
		await room.react(a, '👍');
		expect(find(w, a.id)).toMatchObject({ reactions: { '👍': 2 }, myReactions: ['👍'] });
		await writer.unreact(a, '👍');
		await until(() => find(w, a.id).reactions['👍'] === 1);
		// It is there still when it is taken away under who reads it.
		await writer.redact(a);
		await until(() => find(w, a.id).redacted);
		expect(w.getSnapshot().status).toBe('ready');
	});

	it('holds 300 messages at most, and can go back to what it let go of', async () => {
		const { room, sent } = await talk(350);
		const w = await open(room, sent[340]!, 100);
		while (!w.getSnapshot().atStart) await w.loadOlder();
		expect(texts(w)).toEqual(sent.slice(0, 300).map((_, i) => `m${i}`));
		expect(w.getSnapshot().atEnd).toBe(false);
		await w.loadNewer();
		expect(texts(w)).toEqual(sent.slice(50).map((_, i) => `m${i + 50}`));
		expect(w.getSnapshot()).toMatchObject({ atStart: false });
	});

	it('is gone for one that was deleted, that never was or is not sent yet', async () => {
		const { room, writer, sent } = await talk(3);
		await writer.redact(sent[1]!);
		const reaction = (await writer.react(sent[0]!, '👍'))!;
		for (const to of [sent[1]!, { id: randomUUID(), seq: sent[0]!.seq }, { id: randomUUID(), seq: 900 }, { id: sent[0]!.id, seq: null }, reaction]) {
			expect((await open(room, to)).getSnapshot()).toMatchObject(missing);
		}
		expect((await open(t.client().flux.room(freshRoom()), sent[0]!)).getSnapshot()).toMatchObject(missing);
	});

	it('is gone for one that reports hid, but for who wrote it', async () => {
		const name = freshRoom();
		const board = t.target.strict;
		const author = t.client({ board }).flux.room(name);
		const m = await author.send('something');
		for (let i = 0; i < 2; i++) await t.client({ board }).flux.room(name).report(m);
		await expect.poll(async () => (await author.log()).map((e) => e.type)).toContain('m.hold');
		expect((await open(t.client({ board }).flux.room(name), m)).getSnapshot()).toMatchObject(missing);
		const own = await open(author, m);
		expect(find(own, m.id)).toMatchObject({ hidden: true, mine: true, body: 'something' });
	});

	it('shows members what they may read, and others nothing', async () => {
		const person = (): Flux => t.client({ board: t.target.circle, userToken: t.target.userToken(randomUUID(), { name: 'x' }) }).flux;
		const [ann, bob, eve] = [person(), person(), person()];
		const room = await ann.createRoom({ title: 'Us', history: 'since_join' });
		const old = await room.send('before');
		await room.addMembers([(await bob.open()).participant!]);
		const fresh = await room.send('after');
		const theirs = bob.room(room.name);
		expect((await open(theirs, old)).getSnapshot()).toMatchObject(missing);
		const w = await open(theirs, fresh);
		expect(texts(w)).toEqual(['after']);
		expect(w.getSnapshot()).toMatchObject({ atStart: true, atEnd: true });

		expect((await open(eve.room(room.name), fresh)).getSnapshot()).toMatchObject({ status: 'error', messages: [], error: { code: 'not_member' } });
		await theirs.leave();
		expect(w.getSnapshot()).toMatchObject({ status: 'error', messages: [], error: { code: 'not_member' } });
	});

	it('shows nothing of whom the visitor blocks', async () => {
		const person = (): Flux => t.client({ board: t.target.circle, userToken: t.target.userToken(randomUUID(), { name: 'x' }) }).flux;
		const [ann, bob] = [person(), person()];
		const name = freshRoom();
		const m = await bob.room(name).send('hello');
		await ann.blocks.block(m.sender!.id);
		const w = await open(ann.room(name), m);
		expect(find(w, m.id)).toMatchObject({ blocked: true, body: '' });
	});

	it('says what failed, and can be asked again', async () => {
		const { room, sent, net } = await talk(12, { retryDelay: 1 });
		const w = room.around(sent[5]!, { limit: 2 });
		const fail = (on: boolean) => (net.onRequest = on ? (_, url) => (url.includes('view=log') ? 'before' : 'pass') : null);
		fail(true);
		await w.load();
		expect(w.getSnapshot()).toMatchObject({ status: 'error', messages: [], error: { code: 'network' } });
		fail(false);
		await w.load();
		expect(w.getSnapshot()).toMatchObject({ status: 'ready', error: null });
		fail(true);
		await w.loadOlder();
		expect(w.getSnapshot()).toMatchObject({ status: 'ready', error: { code: 'network' }, loadingOlder: false });
		expect(texts(w)).toEqual(['m3', 'm4', 'm5', 'm6']);
		fail(false);
		await w.loadOlder();
		expect(w.getSnapshot()).toMatchObject({ error: null });
		expect(texts(w)[0]).toBe('m1');
	});
});

describe('what the fake can do', () => {
	const words = (n: number) => Array.from({ length: n }, (_, i) => ({ name: 'Ann', body: `m${i}` }));

	it('opens one 20,000 messages back with two reads', async (ctx) => {
		const { fake, chat } = t.target;
		if (!fake) return ctx.skip();
		const name = freshRoom();
		fake.say(chat, name, words(20_100));
		const { flux, net } = t.client();
		const room = flux.room(name);
		const [m] = await room.log({ after: 99, limit: 1 });
		await room.subscribe().ready;
		const was = net.requests.length;
		const w = await open(room, m!);
		expect(net.requests.length - was).toBe(2);
		expect(texts(w)).toHaveLength(100);
		expect(find(w, m!.id).body).toBe('m99');
		expect(room.timeline.getSnapshot().messages).toHaveLength(50);
	});

	it('is gone once retention took the message', async (ctx) => {
		const { fake, chat } = t.target;
		if (!fake) return ctx.skip();
		const { room, sent, name } = await talk(10);
		fake.retain(chat, name, 5);
		expect((await open(room, sent[2]!)).getSnapshot()).toMatchObject(missing);
		const w = await open(room, sent[6]!);
		expect(texts(w)).toEqual(['m5', 'm6', 'm7', 'm8', 'm9']);
		expect(w.getSnapshot().atStart).toBe(true);
	});

	it.each([true, false])('is gone when the room was deleted and began again; told of it: %s', async (told) => {
		const { fake, chat } = t.target;
		if (!fake) return;
		const { room, sent, name } = await talk(10);
		await room.info();
		const w = await open(room, sent[4]!, 2);
		fake.deleteRoom(chat, name, told);
		fake.say(chat, name, words(10));
		expect((await open(room, sent[4]!, 2)).getSnapshot()).toMatchObject(missing);
		// The one that was open hears of it as well.
		await until(() => w.getSnapshot().status === 'gone');
		expect(w.getSnapshot()).toMatchObject(missing);
	});

	it('counts what crosses with a read once', async (ctx) => {
		const { fake } = t.target;
		if (!fake) return ctx.skip();
		const { name, sent, writer } = await talk(5);
		let pass: (() => void) | null = null;
		const { flux } = t.client({
			fetch: async (input, init) => {
				const res = await fetch(input, init);
				if (String(input).includes('after=1&')) await new Promise<void>((r) => (pass = r));
				return res;
			},
		});
		const room = flux.room(name);
		await room.subscribe().ready;
		const w = room.around(sent[1]!);
		w.subscribe(() => {});
		const loaded = w.load();
		const go = await until(() => pass);
		await writer.react(sent[1]!, '👍');
		await writer.send('crossing');
		await until(() => room.timeline.getSnapshot().messages.at(-1)!.body === 'crossing');
		go();
		await loaded;
		expect(find(w, sent[1]!.id)).toMatchObject({ reactions: { '👍': 1 }, score: 1 });
		expect(w.getSnapshot().atEnd).toBe(false);
	});
});
