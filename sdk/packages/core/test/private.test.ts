import type { Flux, FluxOptions, Membership, Message, Room } from '@lesomnus/flux';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { setup } from './harness.ts';

const t = setup();
const live = async (room: Room) => {
	await room.subscribe().ready;
	return room;
};
const bodies = (room: Room) => room.timeline.getSnapshot().messages.map((m) => m.body);
const last = (room: Room): Message | undefined => room.timeline.getSnapshot().messages.at(-1);

interface Person {
	flux: Flux;
	id: string;
	sub: string;
}
/** A user of the site, with a session open. */
async function person(name: string, options: Partial<FluxOptions> = {}): Promise<Person> {
	const sub = `${name}-${randomUUID()}`;
	const { flux } = t.client({ board: t.target.circle, userToken: t.target.userToken(sub, { name }), ...options });
	return { flux, id: (await flux.open()).participant!.id, sub };
}

describe('a room for members', () => {
	it('is told with the session, and made by whoever may', async () => {
		const [ann, bob] = [await person('Ann'), await person('Bob')];
		expect(ann.flux.session.getSnapshot().board).toMatchObject({ access: 'open', memberRooms: { max: 2 }, direct: { from: 'users', maxPeople: 3, staff: 'all' } });
		const plain = (await t.client().flux.open()).board!;
		expect(plain).toMatchObject({ access: 'open', memberRooms: null, direct: null });

		const told: Membership[] = [];
		bob.flux.onMembership((m) => told.push(m));
		await until(() => bob.flux.connection.getSnapshot().status === 'open');
		const mine = bob.flux.roomList({ mine: true });
		mine.subscribe(() => {});
		await mine.load();

		const room = await ann.flux.createRoom({ title: 'Plans', people: [{ user: bob.sub }] });
		expect(room.name.startsWith('~')).toBe(true);
		expect(await room.info()).toMatchObject({ access: 'members', history: 'all', title: 'Plans', role: 'owner', direct: null, canWrite: true });
		await until(() => told.length > 0);
		expect(told[0]).toEqual({ room: room.name, role: 'member', direct: false });
		await until(() => mine.getSnapshot().rooms.length === 1);
		expect(mine.getSnapshot().rooms[0]).toMatchObject({ room: room.name, title: 'Plans', role: 'member', access: 'members', unread: 0 });

		const [a, b] = [await live(room), await live(bob.flux.room(room.name))];
		await a.send('only us');
		await until(() => bodies(b).includes('only us'));
		await b.info();
		await a.setTitle('Better plans');
		expect(a.state.getSnapshot().info!.title).toBe('Better plans');
		await until(() => b.state.getSnapshot().info!.title === 'Better plans');
		await expect(b.setTitle('Mine')).rejects.toMatchObject({ code: 'forbidden' });
		await expect(ann.flux.createRoom({ people: ['nobody'] })).rejects.toMatchObject({ code: 'invalid' });
	});

	it('is not for anybody else, who is told so once', async () => {
		const [ann, eve] = [await person('Ann'), await person('Eve')];
		const room = await ann.flux.createRoom({ title: 'Plans' });
		await room.send('secret');

		const hers = eve.flux.room(room.name);
		await expect(hers.subscribe().ready).rejects.toMatchObject({ code: 'not_member' });
		await expect(hers.info()).rejects.toMatchObject({ code: 'not_member', retryable: false });
		await expect(hers.messages()).rejects.toMatchObject({ code: 'not_member' });
		await expect(hers.members()).rejects.toMatchObject({ code: 'not_member' });
		await expect(hers.send('hi')).rejects.toMatchObject({ code: 'not_member' });
		expect(hers.state.getSnapshot()).toMatchObject({ info: null, canWrite: false, error: { code: 'not_member' } });
		expect(hers.timeline.getSnapshot()).toMatchObject({ status: 'error', error: { code: 'not_member' }, messages: [{ status: 'failed', body: 'hi' }] });
		// A name that nobody has says the same.
		await expect(eve.flux.room('~nothing').info()).rejects.toMatchObject({ code: 'not_member' });
		const { rooms } = await eve.flux.rooms({ limit: 200 });
		expect(rooms.some((r) => r.room === room.name)).toBe(false);
		expect(await eve.flux.counts([room.name])).toMatchObject([{ messages: 0, headSeq: 0 }]);
	});

	it('goes from the page of who is removed, and comes back', async () => {
		const [ann, bob] = [await person('Ann'), await person('Bob')];
		const a = await ann.flux.createRoom({ history: 'since_join', people: [{ user: bob.sub }] });
		const b = await live(bob.flux.room(a.name));
		await b.info();
		const list = b.list();
		list.subscribe(() => {});
		const mine = bob.flux.roomList({ mine: true });
		mine.subscribe(() => {});
		const members = a.memberList();
		members.subscribe(() => {});
		await Promise.all([mine.load(), members.load()]);
		expect(members.getSnapshot().members.map((m) => [m.id, m.name, m.role]).sort()).toEqual(
			// He was never here before, so nobody knows his name.
			[[ann.id, 'Ann', 'owner'], [bob.id, null, 'member']].sort(),
		);
		await a.send('before');
		await until(() => bodies(b).includes('before'));
		await list.load();
		expect(list.getSnapshot().messages).toHaveLength(1);

		expect(await a.removeMember(bob.id)).toEqual({ added: [], removed: [bob.id] });
		await until(() => members.getSnapshot().members.length === 1);
		await until(() => b.timeline.getSnapshot().error?.code === 'not_member');
		expect(b.timeline.getSnapshot()).toMatchObject({ status: 'error', messages: [] });
		expect(list.getSnapshot()).toMatchObject({ status: 'error', messages: [], error: { code: 'not_member' } });
		expect(b.state.getSnapshot()).toMatchObject({ info: null, error: { code: 'not_member' } });
		expect(mine.getSnapshot().rooms).toEqual([]);
		await a.send('without him');

		// The subscription is still held, so it goes on by itself.
		expect(await a.addMembers([{ user: bob.sub }], 'owner')).toEqual({ added: [bob.id], removed: [] });
		await until(() => b.timeline.getSnapshot().status === 'live');
		await until(() => b.state.getSnapshot().info?.role === 'owner');
		await a.send('again');
		await until(() => bodies(b).includes('again'));
		expect(bodies(b)).toEqual(['again']);
		await until(() => list.getSnapshot().messages.length === 1);
		expect(list.getSnapshot().messages[0]!.body).toBe('again');

		await a.leave();
		expect(a.state.getSnapshot()).toMatchObject({ info: null, error: { code: 'not_member' } });
		await expect(b.members()).resolves.toMatchObject({ members: [{ id: bob.id, role: 'owner' }], next: null });
	});

	it('lets in who the site names in the token, until a session without it', async () => {
		const name = freshRoom();
		let rooms: string[] = [];
		const sub = `ann-${randomUUID()}`;
		const { flux } = t.client({ board: t.target.closed, userToken: () => t.target.userToken(sub, { name: 'Ann', rooms }) });
		const room = flux.room(name);
		await expect(room.subscribe().ready).rejects.toMatchObject({ code: 'not_member' });
		rooms = [name];
		await flux.renew();
		await until(() => room.timeline.getSnapshot().status === 'live');
		await room.send('hello');
		await room.info();
		expect(room.state.getSnapshot().info).toMatchObject({ access: 'members', role: 'member', canWrite: true });
		rooms = [];
		await flux.renew();
		await until(() => room.timeline.getSnapshot().error?.code === 'not_member');
		expect(room.timeline.getSnapshot().messages).toEqual([]);
		await until(() => room.state.getSnapshot().info === null);
	});

	it('is read with a session where others are read without', async () => {
		const sub = randomUUID();
		const name = freshRoom();
		const { flux, net } = t.client({ board: t.target.closed, publicRead: true, userToken: t.target.userToken(sub, { rooms: [name] }) });
		await flux.room(name).info();
		await flux.room(name).messages();
		expect(net.requests.some((r) => r.includes('/v1/session'))).toBe(true);
	});
});

describe('a conversation', () => {
	it('is the same whoever asks, and has a list of its own', async () => {
		const [ann, bob] = [await person('Ann'), await person('Bob')];
		const begun = await ann.flux.openDirect([{ user: bob.sub }]);
		expect(begun).toMatchObject({ created: true });
		expect(begun.people.map((p) => p.id).sort()).toEqual([ann.id, bob.id].sort());
		const again = await bob.flux.openDirect([ann.id]);
		expect(again.created).toBe(false);
		expect(again.room.name).toBe(begun.room.name);
		expect((await again.room.info()).direct!.people).toHaveLength(2);

		const directs = bob.flux.roomList({ mine: true, direct: true });
		directs.subscribe(() => {});
		await directs.load();
		await begun.room.send('psst');
		expect(directs.getSnapshot().rooms).toHaveLength(1);
		await directs.refresh();
		expect(directs.getSnapshot().rooms[0]).toMatchObject({ room: begun.room.name, unread: 1, direct: { people: [{}, {}] } });
		expect((await bob.flux.unread({ direct: true })).rooms).toHaveLength(1);
		expect((await bob.flux.unread({ direct: false })).rooms).toHaveLength(0);
		expect((await bob.flux.rooms({ mine: true, direct: false })).rooms).toHaveLength(0);
		await expect(begun.room.leave()).rejects.toMatchObject({ code: 'forbidden' });
		await expect(ann.flux.openDirect([])).rejects.toMatchObject({ code: 'invalid' });
	});

	it('takes nothing while one blocks the other', async () => {
		const [ann, bob] = [await person('Ann'), await person('Bob')];
		const { room } = await ann.flux.openDirect([{ user: bob.sub }]);
		const [a, b] = [await live(room), await live(bob.flux.room(room.name))];
		await Promise.all([a.info(), b.info()]);
		await a.send('hi');
		await until(() => bodies(b).includes('hi'));

		await b.send('ok');
		await bob.flux.blocks.block(ann.id);
		expect(bob.flux.blocks.has(ann.id)).toBe(true);
		expect(bob.flux.blocks.getSnapshot()).toMatchObject({ status: 'ready', blocks: [{ id: ann.id, name: 'Ann' }] });
		await until(() => a.state.getSnapshot().restriction?.code === 'blocked');
		await until(() => b.state.getSnapshot().restriction?.code === 'blocked');
		expect(a.state.getSnapshot().canWrite).toBe(false);
		await expect(a.send('hello?')).rejects.toMatchObject({ code: 'forbidden' });
		// What they said to one another stays to be read.
		expect(bodies(b)).toContain('hi');
		await a.redact(a.timeline.getSnapshot().messages[0]!);
		await until(() => b.timeline.getSnapshot().messages[0]!.redacted);
		expect(a.state.getSnapshot().restriction?.code).toBe('blocked');

		await bob.flux.blocks.unblock(ann.id);
		await until(() => a.state.getSnapshot().canWrite && b.state.getSnapshot().canWrite);
		await expect(ann.flux.blocks.block(ann.id)).rejects.toMatchObject({ code: 'invalid' });
	});
});

describe('who is blocked', () => {
	it('is not read in a room that others are in, on this page alone', async () => {
		const [ann, bob, eve] = [await person('Ann'), await person('Bob'), await person('Eve')];
		await ann.flux.blocks.block(eve.id);
		// Another page of the same person finds out by itself.
		const other = t.client({ board: t.target.circle, userToken: t.target.userToken(ann.sub, { name: 'Ann' }) }).flux;
		const name = freshRoom();
		const [a, b, e] = [await live(other.room(name)), await live(bob.flux.room(name)), await live(eve.flux.room(name))];
		await until(() => other.blocks.getSnapshot().status === 'ready');
		const list = a.list();
		list.subscribe(() => {});
		await list.load();
		const told: string[] = [];
		other.onMention((m) => told.push(m.event.body!));
		await e.send({ body: 'look at me', mentions: [ann.id] });
		await b.send({ body: 'hi', mentions: [ann.id] });
		await until(() => told.length > 0 && bodies(a).length === 2 && list.getSnapshot().messages.length === 2);
		expect(told).toEqual(['hi']);
		expect(a.timeline.getSnapshot().messages[0]).toMatchObject({ blocked: true, body: '', mentions: [], sender: { id: eve.id, name: 'Eve' } });
		expect(a.timeline.getSnapshot().messages[0]).toBe(a.timeline.getSnapshot().messages[0]);
		expect(list.getSnapshot().messages[1]).toMatchObject({ blocked: true, body: '' });
		expect(last(b)).toMatchObject({ blocked: false });
		expect(bodies(b)).toEqual(['look at me', 'hi']);

		await other.blocks.unblock(eve.id);
		expect(bodies(a)).toEqual(['look at me', 'hi']);
		expect(list.getSnapshot().messages[1]).toMatchObject({ blocked: false, body: 'look at me' });
	});
});

describe('the site\'s own ids', () => {
	it('come with what its users write, on a board that shows them', async () => {
		const [ann, bob] = [await person('Ann'), await person('Bob')];
		const anon = t.client({ board: t.target.circle }).flux;
		expect(ann.flux.session.getSnapshot().participant).toMatchObject({ id: ann.id, user: ann.sub });
		expect((await anon.open()).participant).not.toHaveProperty('user');

		const name = freshRoom();
		const watched = await live(bob.flux.room(name));
		const sent = await ann.flux.room(name).send('mine');
		expect(sent.sender).toMatchObject({ id: ann.id, kind: 'user', user: ann.sub });
		await until(() => last(watched)?.sender?.user === ann.sub);
		await anon.room(name).send('nobody that the site knows');
		await until(() => last(watched)?.sender?.kind === 'anon');
		expect(last(watched)!.sender).not.toHaveProperty('user');
		expect((await anon.room(name).messages({ order: 'old' })).messages.map((m) => m.sender?.user)).toEqual([ann.sub, undefined]);

		const { room } = await ann.flux.openDirect([{ user: bob.sub }]);
		const people = (await room.info()).direct!.people;
		expect(people.find((p) => p.id === ann.id)).toMatchObject({ user: ann.sub });
	});

	it('do not elsewhere', async () => {
		const sub = `Ann-${randomUUID()}`;
		const { flux } = t.client({ userToken: t.target.userToken(sub, { name: 'Ann' }) });
		const room = flux.room(freshRoom());
		const m = await room.send('mine');
		expect(m.sender!.kind).toBe('user');
		expect(m.sender).not.toHaveProperty('user');
		expect((await room.messages()).messages[0]!.sender).not.toHaveProperty('user');
		expect(flux.session.getSnapshot().participant).not.toHaveProperty('user');
	});
});
