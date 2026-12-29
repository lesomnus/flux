// Lists that are shown again: what is there at once, and what is asked for.
import type { ListOptions, MessageList, ReactorList, Room } from '@lesomnus/flux';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { randomUUID } from 'node:crypto';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setup } from './harness.ts';

const t = setup();
afterEach(() => void vi.useRealTimers());

const bodies = (l: MessageList) => l.getSnapshot().messages.map((m) => m.body);
const keys = (l: ReactorList) => l.getSnapshot().reactors.map((r) => r.key).sort();
/** Does with a list what a component does, and says what it had when it was first drawn. */
function show<L extends MessageList | ReactorList>(list: L) {
	const first = list.getSnapshot() as ReturnType<L['getSnapshot']>;
	const seen = new Set<string>([first.status]);
	const stop = list.subscribe(() => void seen.add(list.getSnapshot().status));
	const loaded = list.load();
	return { list, first, seen, stop, loaded };
}
/** Shows one until it is read, and then no more. */
async function visit<L extends MessageList | ReactorList>(list: L) {
	const shown = show(list);
	await shown.loaded;
	shown.stop();
	await Promise.resolve();
	return shown;
}
/** Requests for lists, whatever else is asked. */
const asked = (net: { requests: string[] }) => net.requests.filter((r) => r.includes('/relations') || r.includes('view=messages'));

async function reacted() {
	const name = freshRoom();
	const [ann, bob] = [t.client(), t.client()];
	const room = ann.flux.room(name);
	const theirs = bob.flux.room(name);
	const m = await theirs.send('hello');
	await room.react(m, '👍');
	await theirs.react(m, '👍');
	await theirs.react(m, '🎉');
	return { name, room, theirs, m, net: ann.net, flux: ann.flux };
}

describe('in a live room', () => {
	it('all, 👍, all, 👍 of who reacted are two requests', async () => {
		const { room, m, net } = await reacted();
		await room.subscribe().ready;
		await visit(room.reactorList(m));
		await visit(room.reactorList(m, { key: '👍' }));
		expect(asked(net)).toHaveLength(2);
		const third = await visit(room.reactorList(m));
		expect(third.first).toMatchObject({ status: 'ready', error: null });
		expect(third.first.reactors).toHaveLength(3);
		const fourth = await visit(room.reactorList(m, { key: '👍' }));
		expect(fourth.first.reactors).toHaveLength(2);
		expect([...third.seen, ...fourth.seen]).toEqual(['ready', 'ready']);
		await new Promise((r) => setTimeout(r, 400));
		expect(asked(net)).toHaveLength(2);
	});

	it('what was read just before the room was live is not read again either', async () => {
		const { room, net } = await reacted();
		const first = show(room.list());
		const sub = room.subscribe();
		await Promise.all([first.loaded, sub.ready]);
		first.stop();
		await visit(room.list({ order: 'old' }));
		const again = await visit(room.list());
		expect(again.first).toMatchObject({ status: 'ready', messages: [{ body: 'hello' }] });
		expect(asked(net)).toHaveLength(2);
		expect(asked(net).filter((r) => r.includes('order=new'))).toHaveLength(1);

		// Without the room being live nothing is known for certain any more.
		sub.close();
		await visit(room.list());
		expect(asked(net)).toHaveLength(3);
		// It catches up when it is followed again.
		await room.subscribe().ready;
		await visit(room.list());
		expect(asked(net)).toHaveLength(3);
	});

	it('what is taken back, added, edited or deleted while a list is not shown is so when it is', async () => {
		const { room, theirs, m, net } = await reacted();
		await room.subscribe().ready;
		await visit(room.reactorList(m));
		await visit(room.reactorList(m, { key: '👍' }));
		await visit(room.list());
		const n = asked(net).length;

		await room.unreact(m, '👍'); // here
		await theirs.unreact(m, '👍'); // and elsewhere
		await theirs.react(m, '❤️');
		await theirs.edit(m, { body: 'hello there' });
		const last = await theirs.send('last');
		await until(() => room.timeline.getSnapshot().headSeq >= last.seq);

		expect(keys((await visit(room.reactorList(m))).list)).toEqual(['❤️', '🎉'].sort());
		expect((await visit(room.reactorList(m, { key: '👍' }))).first.reactors).toEqual([]);
		const { messages } = (await visit(room.list())).first;
		expect(messages.map((x) => x.body)).toEqual(['last', 'hello there']);
		expect(messages[1]).toMatchObject({ reactions: { '🎉': 1, '❤️': 1 }, myReactions: [] });
		expect(asked(net)).toHaveLength(n);
	});

	it('a list is exact after a short cut of the socket, and read again after too long a one', async () => {
		const name = freshRoom();
		const { flux, net } = t.client({ timeline: { maxCatchUp: 3, pageSize: 2 } });
		const room = flux.room(name);
		const theirs = t.client().flux.room(name);
		await theirs.send('0');
		await room.subscribe().ready;
		await visit(room.list());
		const miss = async (n: number) => {
			net.refuseSockets = true;
			net.cut();
			await until(() => room.timeline.getSnapshot().status === 'reconnecting');
			for (let i = 0; i < n; i++) await theirs.send('x');
			net.refuseSockets = false;
			await until(() => room.timeline.getSnapshot().status === 'live');
		};
		await miss(2);
		expect((await visit(room.list())).first.messages).toHaveLength(3);
		expect(asked(net)).toHaveLength(1);
		await miss(6);
		const after = await visit(room.list());
		expect(after.first.status).toBe('ready');
		expect(after.list.getSnapshot().messages).toHaveLength(9);
		expect(asked(net)).toHaveLength(2);
	});
});

describe('in a room that is not live', () => {
	it('who reacted shows at once, and is asked for again each time', async () => {
		const { room, theirs, m, net } = await reacted();
		await visit(room.reactorList(m));
		await visit(room.reactorList(m, { key: '👍' }));
		await theirs.unreact(m, '👍');
		const third = await visit(room.reactorList(m));
		expect(third.first).toMatchObject({ status: 'ready' });
		expect(third.first.reactors).toHaveLength(3);
		expect([...third.seen]).toEqual(['ready']);
		expect(third.list.getSnapshot().reactors).toHaveLength(2);
		const fourth = await visit(room.reactorList(m, { key: '👍' }));
		expect(fourth.first.reactors).toHaveLength(2);
		expect(fourth.list.getSnapshot().reactors).toHaveLength(1);
		expect([...fourth.seen]).toEqual(['ready']);
		await new Promise((r) => setTimeout(r, 400));
		expect(asked(net)).toHaveLength(4);
	});

	it('the first order shows at once when one comes back to it, and then what is new', async () => {
		const { room, theirs, net } = await reacted();
		await visit(room.list({ order: 'new' }));
		await visit(room.list({ order: 'old' }));
		await theirs.send('later');
		const back = await visit(room.list({ order: 'new' }));
		expect(back.first).toMatchObject({ status: 'ready', messages: [{ body: 'hello' }] });
		expect([...back.seen]).toEqual(['ready']);
		expect(bodies(back.list)).toEqual(['later', 'hello']);
		expect(asked(net)).toHaveLength(3);
	});

	it.each([false, true])('replies read two pages deep are there again, and go on without doubles; live: %s', async (live) => {
		const name = freshRoom();
		const { flux, net } = t.client();
		const room = flux.room(name);
		const theirs = t.client().flux.room(name);
		const root = await theirs.send('root');
		const sent = Array.from({ length: 7 }, (_, i) => `${i}`);
		for (const body of sent) await theirs.send({ body, thread: root.id });
		if (live) await room.subscribe().ready;
		const options: ListOptions = { order: 'old', thread: root.id, limit: 2 };
		const first = show(room.list(options));
		await first.loaded;
		await first.list.loadMore();
		first.stop();
		await Promise.resolve();

		const again = show(room.list(options));
		expect(again.first).toMatchObject({ status: 'ready', hasMore: true });
		expect(again.first.messages.map((m) => m.body)).toEqual(sent.slice(0, 4));
		// Also when one is quick, and asks while it is read again.
		await again.list.loadMore();
		expect(bodies(again.list)).toEqual(sent.slice(0, 6));
		await again.list.loadMore();
		expect(bodies(again.list)).toEqual(sent);
		expect(again.list.getSnapshot().hasMore).toBe(false);
		expect(asked(net)).toHaveLength(live ? 4 : 5);
	});

	it('keeps what it has when it cannot be read again, and lets go of what is refused', async () => {
		const { room, m, net } = await reacted();
		await visit(room.list());
		await visit(room.reactorList(m));
		net.onRequest = (_, url) => (/relations|view=messages/.test(url) ? 'before' : 'pass');
		for (const list of [room.list(), room.reactorList(m)]) {
			expect((await visit(list)).list.getSnapshot()).toMatchObject({ status: 'ready', error: { code: 'network' } });
		}
		net.onRequest = () => Response.json({ error: { code: 'forbidden', message: 'no' } }, { status: 403 });
		expect((await visit(room.list())).list.getSnapshot()).toMatchObject({ status: 'error', messages: [], hasMore: false });
		expect((await visit(room.reactorList(m))).list.getSnapshot()).toMatchObject({ status: 'error', reactors: [] });
		net.onRequest = null;
		expect(bodies((await visit(room.list())).list)).toEqual(['hello']);
	});

	it('who asks for the same while it is shown gets the same, and no request', async () => {
		const { room, m, net } = await reacted();
		const [a, b] = [show(room.list({ limit: 5 })), show(room.list({ order: 'new', limit: 5, thread: null }))];
		expect(a.list).toBe(b.list);
		await Promise.all([a.loaded, b.loaded]);
		a.stop();
		await visit(room.list({ limit: 5 }));
		expect(asked(net)).toHaveLength(1);
		const others: ListOptions[] = [{ limit: 6 }, { limit: 5, order: 'top' }, { limit: 5, thread: m.id }, { limit: 5, hold: true }, { limit: 5, remember: false }];
		expect(new Set([a.list, ...others.map((o) => room.list(o))]).size).toBe(6);
	});

	it('does not poll what nobody looks at', async () => {
		const { room, m, net } = await reacted();
		const { stop, loaded } = show(room.reactorList(m, { poll: 30 }));
		await loaded;
		await until(() => asked(net).length > 2);
		stop();
		await new Promise((r) => setTimeout(r, 50));
		const n = asked(net).length;
		await new Promise((r) => setTimeout(r, 200));
		expect(asked(net)).toHaveLength(n);
	});
});

describe('somebody else', () => {
	it.each([false, true])('gets nothing of the visitor before, whoever that was; live: %s', async (live) => {
		const name = freshRoom();
		let user: string | null = null;
		const { flux, net } = t.client({ userToken: () => user });
		const room = flux.room(name);
		const m = await room.send('hello');
		await room.react(m, '👍');
		if (live) await room.subscribe().ready;
		for (const who of ['ann', 'bob']) {
			await visit(room.list());
			const mine = (await visit(room.reactorList(m))).list;
			const shown = show(room.list({ order: 'old' }));
			await shown.loaded;
			expect(shown.list.getSnapshot().messages[0]!.myReactions).toEqual(['👍']);

			user = t.target.userToken(`${who}-${randomUUID()}`);
			await flux.renew();
			// What is on the page goes at once as well, and is read for who it is now.
			expect(shown.list.getSnapshot()).toMatchObject({ status: 'loading', messages: [] });
			expect(mine.getSnapshot()).toMatchObject({ status: 'idle', reactors: [] });
			expect(room.reactorList(m)).not.toBe(mine);
			const n = asked(net).length;
			const next = await visit(room.list());
			expect(next.first).toMatchObject({ status: 'idle', messages: [] });
			expect(next.list.getSnapshot().messages).toMatchObject([{ body: 'hello', myReactions: [] }]);
			expect(asked(net).length).toBeGreaterThan(n);
			await until(() => shown.list.getSnapshot().status === 'ready');
			expect(shown.list.getSnapshot().messages[0]!.myReactions).toEqual([]);
			shown.stop();
			await room.react(m, '👍');
		}
	});

	it('sees their own reactions in a list that is on the page, and nobody else\'s', async () => {
		const [ann, bob] = [0, 1].map(() => t.target.userToken(randomUUID()));
		const name = freshRoom();
		const other = t.client().flux.room(name);
		const [one, two] = [await other.send('one'), await other.send('two')];
		await t.client({ userToken: ann! }).flux.room(name).react(one, '👍');
		await t.client({ userToken: bob! }).flux.room(name).react(two, '👍');
		let user: string | null = ann!;
		const { flux } = t.client({ userToken: () => user });
		await flux.open();
		const { list, loaded } = show(flux.room(name).list({ order: 'old' }));
		await loaded;
		const marks = () => list.getSnapshot().messages.map((m) => m.myReactions);
		expect(marks()).toEqual([['👍'], []]);
		for (const [who, its] of [[bob!, [[], ['👍']]], [null, [[], []]]] as const) {
			user = who;
			await flux.renew();
			expect(marks().flat()).toEqual([]);
			await list.load();
			expect(marks()).toEqual(its);
			expect(list.getSnapshot().messages).toMatchObject([
				{ body: 'one', reactions: { '👍': 1 } },
				{ body: 'two', reactions: { '👍': 1 } },
			]);
		}
	});

	it('gets nothing from what a page held on to, and an answer that was on its way neither', async () => {
		let user = t.target.userToken(`ann-${randomUUID()}`);
		let late: Promise<void> | null = null;
		const { flux } = t.client({
			userToken: () => user,
			lists: { remember: true },
			fetch: async (url, init) => {
				const wait = String(url).includes('order=old') && late;
				const answer = await fetch(url, init);
				if (wait) await wait;
				return answer;
			},
		});
		const room = flux.room(freshRoom());
		const m = await room.send('hello');
		await room.react(m, '👍');
		const list = room.list();
		await visit(list);
		await flux.open();
		let come!: () => void;
		late = new Promise((r) => (come = r));
		const other = show(room.list({ order: 'old' }));
		await new Promise((r) => setTimeout(r, 50));
		late = null;
		user = t.target.userToken(`bob-${randomUUID()}`);
		await flux.renew();
		come();
		await new Promise((r) => setTimeout(r, 20));
		const again = show(list);
		expect(again.first.messages).toEqual([]);
		await again.loaded;
		await until(() => other.list.getSnapshot().status === 'ready');
		for (const { messages } of [list.getSnapshot(), other.list.getSnapshot()]) expect(messages).toMatchObject([{ body: 'hello', myReactions: [] }]);
	});

	it('nor does who is not in the room any more, or whose room was deleted', async () => {
		const [ann, bob] = [0, 1].map(() => t.client({ board: t.target.circle, userToken: t.target.userToken(randomUUID()) }));
		await bob!.flux.open();
		const { name } = await ann!.flux.createRoom({ people: [bob!.flux.session.getSnapshot().participant!] });
		const room = bob!.flux.room(name);
		const m = await room.send('a secret');
		await room.react(m, '👍');
		const [list, who] = [room.list(), room.reactorList(m)];
		await visit(list);
		await visit(who);
		await room.leave();
		expect(list.getSnapshot()).toMatchObject({ status: 'error', messages: [], error: { code: 'not_member' } });
		expect(who.getSnapshot()).toMatchObject({ status: 'error', reactors: [] });
		expect((await visit(room.list())).first.messages).toEqual([]);
	});

	it('nor does anybody once the room was deleted, or the client closed', async ({ skip }) => {
		const { fake } = t.target;
		if (!fake) return skip();
		const { name, room, m, flux } = await reacted();
		await room.subscribe().ready;
		const list = (await visit(room.list())).list;
		const who = (await visit(room.reactorList(m))).list;
		fake.deleteRoom(t.target.chat, name);
		await until(() => list.getSnapshot().messages.length === 0);
		expect(who.getSnapshot().reactors).toEqual([]);
		expect(room.list()).not.toBe(list);
		await room.send('anew');
		const next = (await visit(room.list())).list;
		expect(bodies(next)).toEqual(['anew']);
		flux.close();
		expect(next.getSnapshot()).toMatchObject({ status: 'idle', messages: [] });
		expect(room.list()).not.toBe(room.list());
	});

	it('whom the visitor blocks meanwhile is not among who reacted', async () => {
		const [ann, bob] = ['Ann', 'Bob'].map((name) => t.client({ board: t.target.circle, userToken: t.target.userToken(randomUUID(), { name }) }).flux);
		const room = ann!.room(freshRoom());
		const m = await room.send('hello');
		await bob!.room(room.name).react(m, '👍');
		await room.subscribe().ready;
		expect((await visit(room.reactorList(m))).list.getSnapshot().reactors).toHaveLength(1);
		await ann!.blocks.block(bob!.session.getSnapshot().participant!.id);
		expect(show(room.reactorList(m)).first.reactors).toEqual([]);
	});
});

describe('how many, and for how long', () => {
	const at = (room: Room, limit: number) => room.list({ limit });

	it('the 21st of a room takes the place of the one that was not used for longest', async () => {
		const { room, net } = await reacted();
		const lists: MessageList[] = [];
		for (let i = 1; i <= 20; i++) lists.push((await visit(at(room, i))).list);
		expect(at(room, 1)).toBe(lists[0]); // so that the second is the oldest
		await visit(at(room, 21));
		expect(at(room, 1)).toBe(lists[0]);
		expect(at(room, 3)).toBe(lists[2]);
		const n = asked(net).length;
		const second = await visit(at(room, 2));
		expect(second.list).not.toBe(lists[1]);
		expect(second.first.status).toBe('idle');
		expect([...second.seen]).toContain('loading');
		expect(bodies(second.list)).toEqual(['hello']);
		expect(asked(net)).toHaveLength(n + 1);
	});

	it('those that are shown stay, and there are 100 of a client', () => {
		const { flux } = t.client();
		const room = flux.room('shown');
		const stops = Array.from({ length: 25 }, (_, i) => at(room, i + 1).subscribe(() => {}));
		const all = Array.from({ length: 25 }, (_, i) => at(room, i + 1));
		expect(all.every((l, i) => at(room, i + 1) === l)).toBe(true);
		for (const stop of stops) stop();
		expect(at(room, 25)).toBe(all[24]);
		expect(at(room, 1)).not.toBe(all[0]);

		const one = flux.room('first').list();
		for (let i = 0; i < 99; i++) flux.room(`r${i}`).list();
		expect(flux.room('first').list()).toBe(one);
		for (let i = 0; i < 100; i++) flux.room(`s${i}`).list();
		expect(flux.room('first').list()).not.toBe(one);
	});

	it.each([false, true])('five minutes after nobody showed it, it is gone, and its memory free; live: %s', async (live) => {
		const { room, net } = await reacted();
		if (live) await room.subscribe().ready;
		setFlagsFromString('--expose-gc');
		const gc = runInNewContext('gc') as () => void;
		const refs = await (async () => {
			const shown = show(room.list());
			await shown.loaded;
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			shown.stop();
			await Promise.resolve();
			vi.advanceTimersByTime(299_000);
			expect(room.list()).toBe(shown.list); // which begins its time anew
			vi.advanceTimersByTime(299_000);
			expect(room.list()).toBe(shown.list);
			vi.advanceTimersByTime(301_000);
			vi.useRealTimers();
			return new WeakRef(shown.list);
		})();
		// Whatever is still on its way to be forgotten.
		await until(() => {
			gc();
			return refs.deref() === undefined;
		});
		const n = asked(net).length;
		expect((await visit(room.list())).first.status).toBe('idle');
		expect(asked(net)).toHaveLength(n + 1);
	});

	it('keeps no socket open', async () => {
		const { room, flux } = await reacted();
		const sub = room.subscribe();
		await sub.ready;
		await visit(room.list());
		sub.close();
		await until(() => flux.connection.getSnapshot().status === 'idle', 'the socket to close', 15_000);
	});

	it('remembers nothing when told not to', async () => {
		const name = freshRoom();
		const { flux, net } = t.client({ lists: { remember: false } });
		const room = flux.room(name);
		const m = await room.send('hello');
		await room.subscribe().ready;
		expect(room.list()).not.toBe(room.list());
		expect((await visit(room.reactorList(m))).first.status).toBe('idle');
		expect((await visit(room.reactorList(m))).first.status).toBe('idle');
		expect(asked(net)).toHaveLength(2);
	});
});
