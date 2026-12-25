// Counts, lists of rooms, unread, mentions and pins, against whichever server there is.
import type { Mention } from '@lesomnus/flux';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { describe, expect, it, vi } from 'vitest';
import { setup } from './harness.ts';

const t = setup();
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const gets = (net: { requests: string[] }, what: RegExp) => net.requests.filter((r) => what.test(r));

describe('counts', () => {
	it('are asked for together, sorted, and answered in the order asked', async () => {
		const [a, b] = [freshRoom('a'), freshRoom('b')];
		const { flux, net } = t.client();
		const m = await flux.room(b).send('1');
		await flux.room(b).send({ body: '2', thread: m.id });
		await flux.room(b).react(m, '👍');
		const [both, one] = await Promise.all([flux.counts([b, a, b]), flux.counts([a])]);
		expect(both).toMatchObject([{ room: b, messages: 2, headSeq: 3 }, { room: a, messages: 0, headSeq: 0, lastActivity: null }, { room: b }]);
		expect(Date.parse(both[0]!.lastActivity!)).toBeGreaterThan(Date.now() - 60_000);
		expect(one[0]!.room).toBe(a);
		const asked = gets(net, /counts/);
		expect(asked).toHaveLength(1);
		expect(new URL(asked[0]!.slice(4)).searchParams.getAll('room')).toEqual([a, b]);
	});

	it('of more than 100 rooms take more requests, and a bad name fails alone', async () => {
		const { flux, net } = t.client();
		const names = Array.from({ length: 150 }, (_, i) => `n${i}`);
		const bad = flux.counts(['..']);
		await expect(bad).rejects.toMatchObject({ code: 'invalid' });
		expect((await flux.counts(names)).map((c) => c.room)).toEqual(names);
		expect(gets(net, /counts/)).toHaveLength(2);
	});

	it('follow what this page hears of, though a cache answers late', async () => {
		const name = freshRoom();
		const { flux } = t.client({ board: t.target.comments, publicRead: true });
		const list = flux.countList([name]);
		list.subscribe(() => {});
		await list.refresh();
		const count = () => list.getSnapshot().counts[0]?.messages;
		expect(count()).toBe(0);
		const m = await flux.room(name).send('1');
		await flux.room(name).react(m, '👍');
		expect(count()).toBe(1);
		await list.refresh();
		expect(count()).toBe(1);
		await flux.room(name).unreact(m, '👍');
		expect(count()).toBe(1);
		await flux.room(name).redact(m);
		expect(count()).toBe(0);
	});

	it('have what was written between the count and the subscription', async () => {
		for (const late of [false, true]) {
			const name = freshRoom();
			const ann = t.client({ board: t.target.comments }).flux.room(name);
			await ann.send('1');
			let answered = 0;
			let deliver = () => {};
			const held = new Promise<void>((r) => (deliver = r));
			const { flux } = t.client({
				board: t.target.comments,
				publicRead: true,
				fetch: async (url, init) => {
					const res = await fetch(url, init);
					// The first answer is from before the next message, and may come after the subscription.
					if (String(url).includes('/counts') && ++answered === 1 && late) await held;
					return res;
				},
			});
			const list = flux.countList([name]);
			list.subscribe(() => {});
			const count = () => list.getSnapshot().counts[0]?.messages;
			const read = list.refresh();
			if (!late) await read;
			await until(() => answered === 1);
			const gone = await ann.send('2');
			await ann.send('3');
			await ann.redact(gone);
			await flux.room(name).subscribe().ready;
			deliver();
			await until(() => count() === 2);
			await ann.send('4');
			await until(() => count() === 3);
			expect(answered).toBe(2);
		}
	});
});

describe('rooms', () => {
	it('are listed for the board and for the visitor, in pages', async () => {
		const { flux } = t.client();
		const names = [freshRoom('x1'), freshRoom('x2'), freshRoom('x3')];
		for (const n of names) await flux.room(n).send('hi');
		expect((await flux.rooms({ mine: true })).rooms.map((r) => r.room)).toEqual([...names].reverse());
		const first = await flux.rooms({ mine: true, order: 'name', limit: 2 });
		expect(first.rooms.map((r) => r.room)).toEqual(names.slice(0, 2));
		const rest = await flux.rooms({ mine: true, order: 'name', limit: 2, cursor: first.next! });
		expect(rest).toMatchObject({ rooms: [{ room: names[2], messages: 1, readSeq: 1, unread: 0, canWrite: true }], next: null });
		expect((await flux.rooms({ limit: 200 })).rooms.map((r) => r.room)).toContain(names[0]);
		expect(flux.session.getSnapshot().board!.features.roomList).toBe(true);

		const { flux: closed } = t.client({ board: t.target.comments });
		await expect(closed.rooms()).rejects.toMatchObject({ code: 'forbidden' });
		const { flux: nobody } = t.client({ seed: null });
		await expect(nobody.rooms({ mine: true })).rejects.toMatchObject({ code: 'forbidden' });
		await expect(nobody.mentions()).rejects.toMatchObject({ code: 'forbidden' });
	});

	it('of public reads say nothing of a visitor until there is a session', async () => {
		const name = freshRoom();
		const { flux } = t.client({ publicRead: true, board: t.target.comments });
		await flux.room(name).send('hi');
		expect((await flux.rooms({ mine: true })).rooms).toMatchObject([{ room: name }]);
		expect(await flux.unread()).toEqual({ rooms: [], next: null });
	});

	it('become unread, and read, by what the client hears', async () => {
		const [one, two] = [freshRoom(), freshRoom()];
		const { flux: other } = t.client();
		const { flux, net } = t.client();
		for (const n of [one, two]) await flux.room(n).send('mine');
		const unread = flux.unreadList();
		unread.subscribe(() => {});
		await unread.load();
		expect(unread.getSnapshot()).toMatchObject({ rooms: [], status: 'ready' });

		await flux.room(one).subscribe().ready;
		await other.room(one).send('a');
		await other.room(one).send('b');
		await until(() => unread.getSnapshot().rooms[0]?.unread === 2);
		await flux.room(one).markRead(3);
		await until(() => unread.getSnapshot().rooms.length === 0);

		// It is known by now, so the next one needs no request.
		await pause(300);
		const before = gets(net, /unread/).length;
		await other.room(one).send('c');
		await until(() => unread.getSnapshot().rooms[0]?.unread === 1);
		expect(gets(net, /unread/)).toHaveLength(before);

		// The other room is not live: only asking tells.
		await other.room(two).send('d');
		await unread.refresh();
		expect(unread.getSnapshot().rooms.map((r) => r.room)).toEqual([two, one]);
	});

	it('are polled while somebody listens', async () => {
		const name = freshRoom();
		const { flux } = t.client();
		await flux.room(name).send('mine');
		const unread = flux.unreadList({ poll: 100 });
		await unread.load();
		const stop = unread.subscribe(() => {});
		await t.client().flux.room(name).send('hey');
		await until(() => unread.getSnapshot().rooms.length === 1);
		stop();
	});

	it('are read in every tab when they are in one, and never less', async () => {
		const name = freshRoom();
		const seed = crypto.randomUUID();
		const [a, b] = [t.client({ seed }).flux, t.client({ seed }).flux];
		const { flux: other } = t.client();
		await a.room(name).send('mine');
		for (let i = 0; i < 4; i++) await other.room(name).send(`${i}`);
		await b.room(name).info();
		await b.room(name).subscribe().ready;
		const list = b.roomList({ mine: true });
		list.subscribe(() => {});
		await list.load();
		expect(list.getSnapshot().rooms[0]).toMatchObject({ readSeq: 1, unread: 4 });

		await a.room(name).markRead(4); // over HTTP
		await until(() => list.getSnapshot().rooms[0]!.readSeq === 4);
		expect(list.getSnapshot().rooms[0]!.unread).toBe(1);
		expect(b.room(name).state.getSnapshot().info!.readSeq).toBe(4);
		await b.room(name).markRead(3);
		await b.room(name).markRead(5); // over the socket
		await until(() => list.getSnapshot().rooms[0]!.unread === 0);
		await a.room(name).markRead(2);
		await expect.poll(async () => (await a.room(name).info()).readSeq, { timeout: 8_000 }).toBe(5);
		expect(list.getSnapshot().rooms[0]!.readSeq).toBe(5);
	});
});

describe('mentions', () => {
	it('are told once wherever they are, and listed', async () => {
		const [live, elsewhere] = [freshRoom(), freshRoom()];
		const { flux: writer } = t.client();
		const { flux, net } = t.client({ seed: undefined, userToken: t.target.userToken(`u-${live}`) });
		const me = (await flux.open()).participant!.id;
		const heard: Mention[] = [];
		const stop = flux.onMention((m) => heard.push(m));
		await flux.room(live).subscribe().ready;
		const list = flux.mentionList();
		list.subscribe(() => {});
		await list.load();

		const sent = await writer.room(live).send({ body: 'both ways', mentions: [me, me] });
		expect(sent.mentions).toEqual([me]);
		await writer.room(elsewhere).send({ body: 'by user', mentionUsers: [`u-${live}`] });
		await writer.room(elsewhere).send('not you');
		await until(() => heard.length === 2);
		await pause(100);
		expect(heard).toMatchObject([
			{ room: live, read: false, event: { id: sent.id } },
			{ room: elsewhere, event: { body: 'by user' } },
		]);
		expect(list.getSnapshot().mentions.map((m) => m.event.body)).toEqual(['by user', 'both ways']);
		expect(gets(net, /mentions/)).toHaveLength(1);

		await flux.room(live).markRead(1);
		await until(() => list.getSnapshot().mentions[1]!.read);
		// The server hears of it over the socket, a moment after this.
		await vi.waitFor(async () => expect(await flux.mentions()).toMatchObject({ mentions: [{ read: false }, { read: true }], next: null }));
		await writer.room(live).redact(sent);
		await until(() => list.getSnapshot().mentions.length === 1);
		stop();
	});

	it('are heard by a client without a live room, and let the socket go after', async () => {
		const { flux } = t.client({ socket: { linger: 20 } });
		const me = (await flux.open()).participant!.id;
		const heard: Mention[] = [];
		const stop = flux.onMention((m) => heard.push(m));
		await until(() => flux.connection.getSnapshot().status === 'open');
		await t.client().flux.room(freshRoom()).send({ body: 'psst', mentions: [me] });
		await until(() => heard.length === 1);
		stop();
		await until(() => flux.connection.getSnapshot().status === 'idle');
	});

	it('are 20 at most', async () => {
		const mentionUsers = Array.from({ length: 21 }, (_, i) => `${i}`);
		await expect(t.client().flux.room(freshRoom()).send({ body: 'all', mentionUsers })).rejects.toMatchObject({ code: 'too_large' });
	});
});

it('pins follow pins, edits and redactions', async () => {
	const name = freshRoom();
	const userToken = t.target.userToken('mod', { roles: ['moderator'] });
	const mod = t.client({ seed: undefined, userToken }).flux.room(name);
	const reader = t.client().flux.room(name);
	const [a, b, c] = [await reader.send('a'), await reader.send('b'), await reader.send('c')];
	await mod.pin(a);
	expect(await mod.pin(a)).toBeNull();
	await reader.info();
	await reader.subscribe().ready;
	const pins = () => reader.state.getSnapshot().pins.map((m) => m.body);
	expect(pins()).toEqual(['a']);
	expect(reader.state.getSnapshot().canPin).toBe(false);
	await expect(reader.pin(b)).rejects.toMatchObject({ code: 'forbidden' });

	await mod.pin(b);
	await mod.pin(c);
	await until(() => pins().length === 3);
	expect(pins()).toEqual(['c', 'b', 'a']);
	await reader.edit(b, { body: 'B' });
	await mod.unpin(a);
	await reader.redact(c);
	await until(() => pins().join() === 'B');
	expect((await mod.info()).pins.map((m) => m.body)).toEqual(['B']);
	expect(mod.state.getSnapshot()).toMatchObject({ canPin: true, info: { messages: 2 } });
	expect(await mod.unpin(a)).toBeNull();
});

it('moderators alone pin on a board that has it so', async () => {
	const name = freshRoom();
	const as = (sub: string, roles?: string[], publicRead = false) =>
		t.client({ board: t.target.pinned, seed: undefined, publicRead, userToken: t.target.userToken(sub, roles && { roles }) }).flux;
	const [user, writer, mod] = [as('ann'), as('wes', ['writer']), as('mod', ['moderator'])];
	const m = await user.room(name).send('a');
	expect(user.session.getSnapshot().board!.pin).toBe('moderators');
	for (const [flux, canPin] of [[user, false], [writer, false], [mod, true]] as const) {
		const room = flux.room(name);
		await flux.open();
		expect((await room.info()).canPin).toBe(canPin);
		expect(room.state.getSnapshot()).toMatchObject({ canWrite: true, canPin });
	}
	await expect(user.room(name).pin(m)).rejects.toMatchObject({ code: 'forbidden' });
	await expect(writer.room(name).pin(m)).rejects.toMatchObject({ code: 'forbidden' });
	await mod.room(name).pin(m);
	await expect(writer.room(name).unpin(m)).rejects.toMatchObject({ code: 'forbidden' });
	expect((await user.room(name).info()).pins.map((p) => p.id)).toEqual([m.id]);

	// The room was read before there was a session, so what the board says decides.
	for (const [sub, role, canPin] of [['wes', 'writer', false], ['mod', 'moderator', true]] as const) {
		const flux = as(sub, [role], true);
		const room = flux.room(name);
		expect((await room.info()).canPin).toBe(false);
		await flux.open();
		expect(room.state.getSnapshot()).toMatchObject({ info: { canPin: false }, canWrite: true, canPin });
	}

	const plain = t.client({ seed: undefined, userToken: t.target.userToken('wes', { roles: ['writer'] }) }).flux;
	expect((await plain.open()).board!.pin).toBe('writers');
	expect((await plain.room(freshRoom()).info()).canPin).toBe(true);
});

it('a key signs users in to the boards that it is for, and to no other', async () => {
	const userToken = t.target.limitedToken('ann');
	for (const board of [t.target.pinned, t.target.news]) {
		expect((await t.client({ board, seed: undefined, userToken }).flux.open()).participant!.kind).toBe('user');
	}
	await expect(t.client({ seed: undefined, userToken }).flux.open()).rejects.toMatchObject({ code: 'unauthenticated' });
});
