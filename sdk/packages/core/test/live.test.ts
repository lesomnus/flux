import type { FluxError, Message, Room } from '@lesomnus/flux';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { describe, expect, it, vi } from 'vitest';
import { setup } from './harness.ts';

const t = setup();
const shown = (r: Room) => r.timeline.getSnapshot().messages.map((m) => m.body);
type Frames = readonly { op: string; [key: string]: unknown }[];
const typings = (frames: Frames) => frames.filter((f) => f.op === 'typing').map((f) => f['on']);
/** Whether each `sub` wants typing. */
const subs = (frames: Frames) => frames.filter((f) => f.op === 'sub').map((f) => f['typing'] !== false);
const live = async (r: Room) => {
	const s = r.subscribe();
	await s.ready;
	return s;
};

describe('a live room', () => {
	it('starts from the newest page and follows', async () => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		for (let i = 0; i < 5; i++) await a.send(`${i}`);
		const b = t.client({ timeline: { pageSize: 3 } }).flux.room(name);
		await live(b);
		expect(shown(b)).toEqual(['2', '3', '4']);
		await a.send('5');
		await until(() => shown(b).includes('5'));

		expect(b.timeline.getSnapshot()).toMatchObject({ hasMore: true, status: 'live', headSeq: 6 });
		await b.timeline.loadMore();
		expect(shown(b)).toEqual(['0', '1', '2', '3', '4', '5']);
		expect(b.timeline.getSnapshot().hasMore).toBe(false);
	});

	it('uses one socket for all rooms, and lets go of it', async () => {
		const { flux, net } = t.client({ socket: { linger: 20 } });
		const [a, b] = [flux.room(freshRoom()), flux.room(freshRoom())];
		const s = [await live(a), await live(a), await live(b)];
		expect(net.opened).toBe(1);
		expect(flux.connection.getSnapshot().status).toBe('open');
		s[0]!.close();
		await a.send('still live');
		expect(a.timeline.getSnapshot().status).toBe('live');
		for (const x of s) x.close();
		await until(() => flux.connection.getSnapshot().status === 'idle');
		await until(() => net.sockets.size === 0);
	});

	it('survives being subscribed, dropped and subscribed at once', async () => {
		const name = freshRoom();
		const { flux } = t.client();
		const room = flux.room(name);
		await room.send('one');
		room.subscribe().close();
		await live(room);
		room.subscribe().close();
		await room.send('two');
		expect(shown(room)).toEqual(['one', 'two']);
	});

	it('settles `ready` of a subscription that is closed before', async () => {
		const room = t.client().flux.room(freshRoom());
		await room.send('one');
		const settled: string[] = [];
		const [gone, stays] = ['gone', 'stays'].map((name) => {
			const s = room.subscribe();
			s.ready.then(
				() => settled.push(`${name}: ready`),
				(e: FluxError) => settled.push(`${name}: ${e.code}`),
			);
			return s;
		});
		gone!.close();
		gone!.close();
		await expect(gone!.ready).rejects.toMatchObject({ code: 'closed' });
		await stays!.ready;
		expect(shown(room)).toEqual(['one']);
		// One that was ready stays so.
		stays!.close();
		await stays!.ready;
		expect(settled).toEqual(['gone: closed', 'stays: ready']);
	});

	it('shows a message at once and once', async () => {
		const { flux, net } = t.client();
		const room = flux.room(freshRoom());
		await live(room);
		const seen: Message[][] = [];
		room.timeline.subscribe(() => seen.push([...room.timeline.getSnapshot().messages]));
		const sending = room.send('hi');
		expect(room.timeline.getSnapshot().messages).toMatchObject([{ body: 'hi', status: 'pending', seq: null }]);
		const e = await sending;
		await until(() => room.timeline.getSnapshot().messages[0]?.status === 'sent');
		expect(room.timeline.getSnapshot().messages).toMatchObject([{ id: e.id, seq: 1, mine: true }]);
		expect(seen.every((ms) => ms.length === 1)).toBe(true);
		expect(net.sent.filter((f) => f.op === 'send')).toHaveLength(1);
		expect(net.requests.filter((r) => r.startsWith('POST') && r.endsWith('/events'))).toHaveLength(0);
	});

	it('keeps an acknowledged message in sight while an earlier event is missing', async () => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		const { flux, net } = t.client({ timeline: { gapDelay: 200 } });
		const b = flux.room(name);
		await live(b);
		net.onDelivery = () => 'drop';
		await a.send('lost');
		await b.send('mine');
		expect(b.timeline.getSnapshot().messages).toMatchObject([{ body: 'mine', status: 'sent' }]);
		await until(() => shown(b).length === 2);
		expect(shown(b)).toEqual(['lost', 'mine']);
	});

	it('gives the same snapshot while nothing changes', async () => {
		const room = t.client().flux.room(freshRoom());
		await live(room);
		await room.send('a');
		await new Promise((r) => setTimeout(r, 50));
		const s = room.timeline.getSnapshot();
		expect(room.timeline.getSnapshot()).toBe(s);
		await room.send('b');
		await until(() => shown(room).length === 2);
		expect(room.timeline.getSnapshot()).not.toBe(s);
		expect(room.timeline.getSnapshot().messages[0]).toBe(s.messages[0]);
	});

	it('puts live messages of others in a list that is on screen', async () => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		const b = t.client().flux.room(name);
		const list = b.list({ order: 'new' });
		list.subscribe(() => {});
		await list.load();
		await live(b);
		const m = await a.send('hello');
		await a.react(m, '👍');
		await until(() => list.getSnapshot().messages[0]?.score === 1);
		expect(list.getSnapshot().messages).toMatchObject([{ body: 'hello', mine: false, myReactions: [] }]);

		// A reaction this client never saw being made is still taken off the count.
		const c = t.client().flux.room(name);
		const late = c.list();
		late.subscribe(() => {});
		await late.load();
		await live(c);
		expect(late.getSnapshot().messages[0]!.reactions).toEqual({ '👍': 1 });
		await a.unreact(m, '👍');
		await until(() => late.getSnapshot().messages[0]!.score === 0);
	});

	it('holds back what others write in a list that is being read', async () => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		const b = t.client().flux.room(name);
		const root = await a.send('root');
		const lists = (['new', 'old', 'top'] as const).map((order) => b.list({ order, hold: true }));
		const replies = b.list({ order: 'old', thread: root.id, hold: true });
		for (const list of [...lists, replies]) {
			list.subscribe(() => {});
			await list.load();
		}
		// Written after the lists were read, and before the room is live.
		const first = await a.send('one');
		await live(b);
		await a.send({ body: 'reply', thread: root.id });
		const gone = await a.send('gone');
		await a.edit(first, { body: 'one, better' });
		await a.react(first, '👍');
		await a.react(root, '👍');
		await a.redact(gone);
		await b.send('mine');
		await a.send('two');
		const bodies = (l: (typeof lists)[number]) => l.getSnapshot().messages.map((m) => m.body);
		for (const [i, list] of lists.entries()) {
			await until(() => list.getSnapshot().waiting === 2 && list.getSnapshot().messages.length === 2);
			expect(bodies(list)).toEqual(i === 0 ? ['mine', 'root'] : ['root', 'mine']);
			expect(list.getSnapshot().messages.find((m) => m.id === root.id)).toMatchObject({ replyCount: 1, score: 1 });
			expect(list.showNew().map((m) => m.body)).toEqual(['one, better', 'two']);
			expect(list.getSnapshot().waiting).toBe(0);
			expect(list.getSnapshot().messages.find((m) => m.id === first.id)!.score).toBe(1);
		}
		expect(bodies(lists[0]!)).toEqual(['two', 'mine', 'one, better', 'root']);
		expect(bodies(lists[1]!)).toEqual(['root', 'one, better', 'mine', 'two']);
		expect(replies.getSnapshot()).toMatchObject({ messages: [], waiting: 1 });
		await a.send('three');
		await until(() => lists[0]!.getSnapshot().waiting === 1);
		await lists[0]!.refresh();
		expect(lists[0]!.getSnapshot()).toMatchObject({ waiting: 0 });
		expect(bodies(lists[0]!)[0]).toBe('three');
	});
});

describe('gaps', () => {
	it('fills in what the socket lost', async () => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		const { flux, net } = t.client();
		const b = flux.room(name);
		await live(b);
		let n = 0;
		net.onDelivery = () => (n++ < 3 ? 'drop' : 'pass');
		for (let i = 0; i < 4; i++) await a.send(`${i}`);
		await until(() => shown(b).length === 4);
		expect(shown(b)).toEqual(['0', '1', '2', '3']);
		expect(net.requests.some((r) => r.includes('after=0'))).toBe(true);
	});

	it('puts in order what came out of it, without asking', async () => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		const { flux, net } = t.client({ timeline: { gapDelay: 5_000 } });
		const b = flux.room(name);
		await live(b);
		const heard: number[] = [];
		b.onEvent((e) => heard.push(e.seq));
		let n = 0;
		net.onDelivery = () => {
			n++;
			return 'hold';
		};
		for (let i = 0; i < 4; i++) await a.send(`${i}`);
		await until(() => n === 4);
		const before = net.requests.length;
		net.releaseReversed();
		expect(shown(b)).toEqual(['0', '1', '2', '3']);
		expect(heard).toEqual([1, 2, 3, 4]);
		expect(net.requests.length).toBe(before);
	});

	it.each(['late', 'lost'])('has lists in order when an event before one\'s own is %s', async (fate) => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		const { flux, net } = t.client(fate === 'late' ? { timeline: { gapDelay: 5_000 } } : {});
		const b = flux.room(name);
		for (let i = 1; i <= 10; i++) await a.send(`${i}`);
		const lists = (['new', 'old'] as const).map((order) => b.list({ order, hold: false }));
		for (const list of lists) {
			list.subscribe(() => {});
			await list.load();
		}
		await live(b);
		net.onDelivery = () => (fate === 'late' ? 'hold' : 'drop');
		await a.send('11');
		await b.send('12');
		const bodies = () => lists.map((l) => l.getSnapshot().messages.map((m) => m.body));
		expect(bodies()[0]!.slice(0, 2)).toEqual(['12', '10']);
		if (fate === 'late') {
			await until(() => net.received.some((f) => f.op === 'event'));
			net.release(0);
		}
		await until(() => shown(b).length === 12);
		const up = Array.from({ length: 12 }, (_, i) => `${i + 1}`);
		expect(shown(b)).toEqual(up);
		expect(bodies()).toEqual([[...up].reverse(), up]);
		for (const [i, order] of (['new', 'old'] as const).entries()) {
			expect((await b.messages({ order })).messages.map((m) => m.body)).toEqual(bodies()[i]);
		}
	});

	it('has a list in order whose last page came after one\'s own message', async () => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		let wait: Promise<void> | null = null;
		const { flux } = t.client({
			fetch: async (url, init) => {
				const answer = await fetch(url, init);
				if (String(url).includes('view=messages')) await wait;
				return answer;
			},
		});
		const b = flux.room(name);
		for (let i = 1; i <= 3; i++) await a.send(`${i}`);
		const list = b.list({ order: 'old', limit: 2 });
		list.subscribe(() => {});
		await list.load();
		await live(b);
		let come!: () => void;
		wait = new Promise((r) => (come = r));
		const more = list.loadMore();
		await new Promise((r) => setTimeout(r, 100)); // the server has answered
		await b.send('4');
		come();
		await more;
		await a.send('5');
		await until(() => list.getSnapshot().messages.length === 5);
		expect(list.getSnapshot().messages.map((m) => m.body)).toEqual(['1', '2', '3', '4', '5']);
	});

	it('costs no request when events come two by two the wrong way round', async () => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		const { flux, net } = t.client();
		const b = flux.room(name);
		await a.send('first'); // and it knows which life of the room this is
		await live(b);
		const heard: number[] = [];
		b.onEvent((e) => heard.push(e.seq));
		let n = 0;
		net.onDelivery = () => {
			if (++n % 2 === 0) queueMicrotask(() => net.releaseReversed());
			return 'hold';
		};
		const before = net.requests.length;
		for (let i = 0; i < 20; i++) await a.send(`${i}`);
		await until(() => heard.length === 20);
		await new Promise((r) => setTimeout(r, 400));
		expect(heard).toEqual(Array.from({ length: 20 }, (_, i) => i + 2));
		expect(net.requests.slice(before)).toEqual([]);
	});

	it('gives each gap a time of its own', async () => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		const { flux, net } = t.client({ timeline: { gapDelay: 1_000 } });
		const b = flux.room(name);
		await a.send('first');
		await live(b);
		let n = 0;
		net.onDelivery = () => (n++, 'hold');
		const send = async (many: number) => {
			for (let i = 0; i < many; i++) await a.send(`${i}`);
		};
		// Held: 2, 3 and 4, 5. Of each pair the later one comes first, and the other 600 ms after it: together longer than a gap may last, and each well below.
		await send(4);
		await until(() => n === 4);
		const before = net.requests.length;
		net.release(1);
		await new Promise((r) => setTimeout(r, 600));
		net.release(2); // 5, while 2 is on its way
		net.release(0);
		await new Promise((r) => setTimeout(r, 600));
		expect(shown(b)).toHaveLength(3);
		net.release(0);
		await until(() => shown(b).length === 5);
		expect(net.requests.slice(before)).toEqual([]);
	});

	it('asks again when a cache answers with an old page', async () => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		const { flux, net } = t.client();
		const b = flux.room(name);
		await a.send('first');
		await live(b); // and it knows which life of the room this is
		let n = 0;
		net.onDelivery = () => (n++ === 0 ? 'drop' : 'pass');
		let stale = 2;
		net.onRequest = (_, url) => (url.includes('after=') && stale-- > 0 ? Response.json({ events: [] }) : 'pass');
		await a.send('0');
		await a.send('1');
		await until(() => shown(b).length === 3);
		expect(shown(b)).toEqual(['first', '0', '1']);
	});
});

describe('reconnecting', () => {
	it('catches up with what it missed', async () => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		const { flux, net } = t.client();
		const b = flux.room(name);
		await live(b);
		await a.send('before');
		await until(() => shown(b).length === 1);

		net.refuseSockets = true;
		net.cut();
		await until(() => b.timeline.getSnapshot().status === 'reconnecting');
		for (let i = 0; i < 3; i++) await a.send(`missed ${i}`);
		net.refuseSockets = false;
		await until(() => b.timeline.getSnapshot().status === 'live');
		expect(shown(b)).toEqual(['before', 'missed 0', 'missed 1', 'missed 2']);
		await a.send('after');
		await until(() => shown(b).at(-1) === 'after');
	});

	it('starts over when it missed too much', async () => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		const { flux, net } = t.client({ timeline: { maxCatchUp: 5, pageSize: 3 } });
		const b = flux.room(name);
		await a.send('old');
		await live(b);
		net.refuseSockets = true;
		net.cut();
		await until(() => b.timeline.getSnapshot().status === 'reconnecting');
		for (let i = 0; i < 10; i++) await a.send(`${i}`);
		net.refuseSockets = false;
		await until(() => b.timeline.getSnapshot().status === 'live');
		expect(shown(b)).toEqual(['7', '8', '9']);
		expect(b.timeline.getSnapshot().hasMore).toBe(true);
	});

	it('comes back after bye: slow and bye: shutdown', async () => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		const { flux, net } = t.client();
		const b = flux.room(name);
		await live(b);
		for (const code of ['slow', 'shutdown']) {
			const opened = net.opened;
			net.bye(code);
			expect(flux.connection.getSnapshot()).toMatchObject({ status: 'waiting', error: { code: 'unavailable' } });
			await a.send(code);
			await until(() => shown(b).at(-1) === code);
			expect(net.opened).toBe(opened + 1);
		}
		expect(net.requests.filter((r) => r.includes('/v1/session'))).toHaveLength(1);
	});

	it.each(['expired', 'banned'])('comes back with a new session after bye: %s', async (code) => {
		const { flux, net } = t.client();
		const room = flux.room(freshRoom());
		await live(room);
		net.bye(code);
		await until(() => net.opened === 2 && flux.connection.getSnapshot().status === 'open');
		expect(net.requests.filter((r) => r.includes('/v1/session'))).toHaveLength(2);
	});

	it('sends over HTTP while the socket is away, and does not send twice when it goes mid-send', async () => {
		const { flux, net } = t.client();
		const room = flux.room(freshRoom());
		await live(room);
		const sending = [room.send('1'), room.send('2')];
		await until(() => net.sent.some((f) => f.op === 'send'));
		net.refuseSockets = true;
		net.cut();
		await Promise.all(sending);
		await room.send('3');
		net.refuseSockets = false;
		await until(() => room.timeline.getSnapshot().status === 'live' && shown(room).length === 3);
		expect(shown(room)).toEqual(['1', '2', '3']);
		expect(await room.log()).toHaveLength(3);
	});

	it('tells the open socket about a renewed session', async () => {
		const { flux, net } = t.client();
		const room = flux.room(freshRoom());
		await live(room);
		// A token made in the same second may be the same token.
		await new Promise((r) => setTimeout(r, 1_100));
		await flux.renew();
		expect(net.sent.filter((f) => f.op === 'hello')).toHaveLength(2);
		await room.send('still here');
		expect(net.opened).toBe(1);
	});

	it('stops everything on close', async () => {
		const { flux, net } = t.client();
		const room = flux.room(freshRoom());
		await live(room);
		flux.close();
		await expect(room.send('x')).rejects.toMatchObject({ code: 'closed' });
		await expect(room.subscribe().ready).rejects.toMatchObject({ code: 'closed' });
		await until(() => net.sockets.size === 0);
	});
});

describe('close()', () => {
	/** A server that opens sessions, and answers all else as told. */
	const stub = (answer: (init: RequestInit | undefined) => Promise<Response>) => {
		const asked: string[] = [];
		const board = { id: 'b', features: {}, write: 'anyone', react: 'anyone' };
		const fetch: typeof globalThis.fetch = async (url, init) => {
			asked.push(`${init?.method} ${new URL(String(url)).pathname}`);
			if (!String(url).endsWith('/session')) return answer(init);
			return Response.json({ token: 't', expires_in: 3600, expires_at: new Date(Date.now() + 3_600_000).toISOString(), participant: null, board });
		};
		return { flux: t.client({ fetch }).flux, asked };
	};
	const hang = (init: RequestInit | undefined) =>
		new Promise<Response>((_, no) => init?.signal?.addEventListener('abort', () => no(new DOMException('x', 'AbortError'))));
	/** Timers that would keep a process. */
	const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;

	it('ends what is being read, and leaves no timer', async () => {
		const before = timers();
		const { flux, asked } = stub(hang);
		const reads = [flux.room('r').messages(), flux.rooms(), flux.room('r').info()].map((p) => p.catch((e) => e));
		await until(() => asked.length === 4);
		flux.close();
		for (const e of await Promise.all(reads)) expect(e).toMatchObject({ code: 'closed', retryable: false });
		expect(timers()).toBeLessThanOrEqual(before);
		await expect(flux.rooms()).rejects.toMatchObject({ code: 'closed' });
		expect(asked).toHaveLength(4);
	});

	it('does not wait to try again', async () => {
		const { flux, asked } = stub(async () => new Response('{}', { status: 503, headers: { 'Retry-After': '20' } }));
		const read = flux.room('r').messages().catch((e) => e);
		await until(() => asked.length === 2);
		await new Promise((r) => setTimeout(r, 20));
		flux.close();
		expect(await read).toMatchObject({ code: 'closed' });
	});

	it('lets a message go that is on its way', async () => {
		let answer!: (r: Response) => void;
		let cut = false;
		const { flux, asked } = stub((init) => {
			init?.signal?.addEventListener('abort', () => (cut = true));
			return new Promise((r) => (answer = r));
		});
		const sent = flux.room('r').send('bye').catch((e) => e);
		await until(() => asked.some((a) => a.endsWith('/events')));
		flux.close();
		await new Promise((r) => setTimeout(r, 20));
		expect(cut).toBe(false);
		answer(Response.json({ event: { id: 'x', seq: 1, type: 'm.message', ts: new Date().toISOString(), sender: { id: 'p', kind: 'anon', name: '' }, body: 'bye' } }));
		expect(await sent).toMatchObject({ body: 'bye' });
	});
});

describe('typing and presence', () => {
	it('shows who else types, until they send', async () => {
		const name = freshRoom();
		const { flux, net } = t.client({ name: 'Ann' });
		const a = flux.room(name);
		const b = t.client().flux.room(name);
		await Promise.all([live(a), live(b)]);
		for (let i = 0; i < 5; i++) a.setTyping(true);
		expect(net.sent.filter((f) => f.op === 'typing')).toHaveLength(1);
		const [who] = await until(() => b.typing.getSnapshot().length > 0 && b.typing.getSnapshot());
		expect(who!.id).toBe(flux.session.getSnapshot().participant!.id);
		expect(a.typing.getSnapshot()).toEqual([]);
		// A reaction meanwhile does not end it, and a message does.
		const m = await b.send('hi');
		await a.react(m, '👍');
		await until(() => b.timeline.getSnapshot().messages[0]?.reactions['👍'] === 1);
		expect(b.typing.getSnapshot()).toHaveLength(1);
		await a.send('done');
		await until(() => b.typing.getSnapshot().length === 0);

		a.setTyping(true); // the next message, at once
		await until(() => b.typing.getSnapshot().length === 1);
		expect(typings(net.sent)).toEqual([true, true]);
	});

	it('forgets a typist who went silent', async () => {
		const name = freshRoom();
		const { flux, net } = t.client();
		const a = flux.room(name);
		const b = t.client().flux.room(name);
		await Promise.all([live(a), live(b)]);
		a.setTyping(true);
		await until(() => b.typing.getSnapshot().length === 1);
		net.refuseSockets = true;
		net.cut();
		await until(() => b.typing.getSnapshot().length === 0, 'typing to expire', 13_000);
	});

	it('says it every 8 s at most, and never that it stopped', async () => {
		const { flux, net } = t.client();
		const a = flux.room(freshRoom());
		const sub = a.subscribe();
		await sub.ready;
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
		try {
			for (let ms = 0; ms < 60_000; ms += 200) {
				a.setTyping(true);
				vi.advanceTimersByTime(200);
			}
			expect(typings(net.sent)).toEqual(Array(8).fill(true));
			a.setTyping(false);
			a.setTyping(true); // emptied, and begun anew
			vi.advanceTimersByTime(7_000);
			expect(typings(net.sent)).toHaveLength(8);
			vi.advanceTimersByTime(60_000);
			sub.close();
			a.setTyping(true);
			expect(typings(net.sent)).toHaveLength(8);
		} finally {
			vi.useRealTimers();
		}
	});

	it('forgets who is not heard of for 10 s, and at once who says so, as older clients do', async () => {
		const name = freshRoom();
		const { flux, net } = t.client();
		const a = flux.room(name);
		await live(a);
		const hears = (id: string, on = true) => {
			for (const s of net.sockets) (s as unknown as { inject(f: object): void }).inject({ op: 'typing', board: t.target.chat, room: name, participant: { id, kind: 'anon', name: '' }, on });
		};
		const who = () => a.typing.getSnapshot().map((p) => p.id);
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
		try {
			hears('x');
			vi.advanceTimersByTime(8_000);
			hears('x');
			hears('y');
			vi.advanceTimersByTime(9_900);
			expect(who()).toEqual(['x', 'y']);
			hears('y', false);
			expect(who()).toEqual(['x']);
			vi.advanceTimersByTime(200);
			expect(who()).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('says nothing with `send` off, and goes on when it is on again', async () => {
		const name = freshRoom();
		const { flux, net } = t.client({ typing: { send: false } });
		const a = flux.room(name);
		const b = t.client().flux.room(name);
		await Promise.all([live(a), live(b)]);
		a.setTyping(true);
		expect(typings(net.sent)).toEqual([]);
		b.setTyping(true); // it still sees the others
		await until(() => a.typing.getSnapshot().length === 1);

		flux.typing.send = true;
		a.setTyping(true);
		await until(() => b.typing.getSnapshot().length === 1);
		flux.typing.send = false;
		a.setTyping(true);
		await a.send('x');
		a.setTyping(true);
		expect(typings(net.sent)).toEqual([true]);
	});

	it('is told nothing with `receive` off, and is when it is on again', async () => {
		const name = freshRoom();
		const { flux, net } = t.client({ typing: { receive: false } });
		const heard = net.received;
		const a = flux.room(name);
		const other = () => t.client().flux.room(name);
		const [b, c, d] = [other(), other(), other()];
		await Promise.all([a, b, c, d].map(live));
		expect(subs(net.sent)).toEqual([false]);
		b.setTyping(true);
		await until(() => c.typing.getSnapshot().length === 1);
		await b.send('1');
		await until(() => shown(a).length === 1);
		expect(typings(heard)).toEqual([]);

		flux.typing.receive = true;
		flux.typing.receive = true;
		expect(subs(net.sent)).toEqual([false, true]);
		await until(() => heard.filter((f) => f.op === 'sub').length === 2);
		c.setTyping(true);
		await until(() => a.typing.getSnapshot().length === 1);

		flux.typing.receive = false;
		expect(a.typing.getSnapshot()).toEqual([]);
		await until(() => heard.filter((f) => f.op === 'sub').length === 3);
		d.setTyping(true);
		await until(() => b.typing.getSnapshot().length === 2);
		await d.send('2');
		await until(() => shown(a).length === 2);
		expect(typings(heard)).toHaveLength(1);

		// The next socket is told as well.
		net.cut();
		await until(() => subs(net.sent).length === 4);
		expect(subs(net.sent).at(-1)).toBe(false);
	});

	it('is told of it for as long as one subscription wants it', async () => {
		const { flux, net } = t.client();
		const room = flux.room(freshRoom());
		const one = room.subscribe({ typing: false });
		await one.ready;
		const two = room.subscribe();
		const three = room.subscribe();
		three.close();
		expect(subs(net.sent)).toEqual([false, true]);
		two.close();
		expect(subs(net.sent)).toEqual([false, true, false]);
		one.close();
		expect(subs(net.sent)).toHaveLength(3);
		await until(() => net.received.filter((f) => f.op === 'sub').length === 3);
		expect(room.timeline.getSnapshot().status).toBe('idle');
	});

	it('shows nothing it did not ask for, from a server that does not know better', async () => {
		const name = freshRoom();
		const { flux, net } = t.client({ typing: { receive: false } });
		const room = flux.room(name);
		await live(room);
		for (const s of net.sockets) (s as unknown as { inject(f: object): void }).inject({ op: 'typing', board: t.target.chat, room: name, participant: { id: 'x', kind: 'anon', name: '' }, on: true });
		expect(room.typing.getSnapshot()).toEqual([]);
	});

	it('counts who is there', async () => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		expect(a.presence.getSnapshot()).toBeNull();
		const s = await live(a);
		await until(() => a.presence.getSnapshot() === 1);
		await live(t.client().flux.room(name));
		await until(() => a.presence.getSnapshot() === 2);
		s.close();
		expect(a.presence.getSnapshot()).toBeNull();
	});
});

describe('agreement with the server', () => {
	it('ends with the summaries the server has, after random writes over a bad network', async () => {
		const name = freshRoom();
		const clients = Array.from({ length: 3 }, () =>
			t.client({ sendAttempts: 12, timeline: { pageSize: 20, gapDelay: 10 } }),
		);
		const rooms = clients.map((c) => c.flux.room(name));
		await Promise.all(rooms.map(live));

		const pick = <T>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)]!;
		for (const { net } of clients) {
			net.onDelivery = () => (Math.random() < 0.2 ? 'drop' : Math.random() < 0.1 ? 'hold' : 'pass');
			net.onRequest = (method, url) =>
				method === 'POST' && url.endsWith('/events') && Math.random() < 0.2 ? 'after' : 'pass';
		}
		const step = async (i: number, k: number) => {
			const room = rooms[k]!;
			const { net } = clients[k]!;
			if (i % 40 === 20 + k) net.cut();
			if (i % 10 === 0) net.releaseReversed();
			const ms = room.timeline.getSnapshot().messages.filter((m) => m.status === 'sent' && !m.redacted);
			const mine = ms.filter((m) => m.mine);
			const roots = ms.filter((m) => !m.thread);
			const dice = Math.random();
			if (ms.length < 3 || dice < 0.35) await room.send(`${k}.${i}`);
			else if (dice < 0.5 && roots.length > 0) await room.send({ body: `${k}.${i} reply`, thread: pick(roots).id });
			else if (dice < 0.8) await room.toggleReaction(pick(ms), pick(['👍', '🎉', '😢']));
			else if (dice < 0.93 && mine.length > 0) await room.edit(pick(mine), { body: `${k}.${i} edited` });
			else if (mine.length > 0) await room.redact(pick(mine));
		};
		await Promise.all(
			rooms.map(async (_, k) => {
				for (let i = 0; i < 80; i++) {
					// Someone may have redacted the target first.
					await step(i, k).catch((e: { code?: string }) => {
						if (!['not_found', 'invalid', 'already'].includes(e.code ?? '')) throw e;
					});
				}
			}),
		);
		for (const { net } of clients) {
			net.onDelivery = net.onRequest = null;
			net.releaseReversed();
		}

		const head = (await rooms[0]!.send('the end')).seq;
		const reader = t.client().flux.room(name);
		const want: Message[] = [];
		const walk = async (thread?: string) => {
			let cursor: string | undefined;
			do {
				const page = await reader.messages({
					order: 'old',
					limit: 50,
					...(thread ? { thread } : {}),
					...(cursor ? { cursor } : {}),
				});
				for (const m of page.messages) {
					want.push(m);
					if (!thread && m.replyCount > 0) await walk(m.id);
				}
				cursor = page.next ?? undefined;
			} while (cursor);
		};
		await walk();
		want.sort((a, b) => a.seq! - b.seq!);

		const plain = (ms: readonly Message[]) => ms.map(({ mine: _, myReactions: __, sender, ...m }) => ({ ...m, by: sender?.id }));
		for (const room of rooms) {
			await until(() => room.timeline.getSnapshot().headSeq >= head, 'the timeline to catch up');
			while (room.timeline.getSnapshot().hasMore) {
				await room.timeline.loadMore();
				expect(room.timeline.getSnapshot().error).toBeNull();
			}
			expect(plain(room.timeline.getSnapshot().messages)).toEqual(plain(want));
		}
		expect(want.length).toBeGreaterThan(50);
	});

	it('hears custom events in order', async () => {
		const name = freshRoom();
		const a = t.client().flux.room(name);
		const b = t.client().flux.room(name);
		await live(b);
		const heard = vi.fn();
		b.onEvent(heard);
		await a.sendEvent({ type: 'com.example.poke', content: { n: 1 } });
		await until(() => heard.mock.calls.length === 1);
		expect(heard.mock.calls[0]![0]).toMatchObject({ type: 'com.example.poke', content: { n: 1 }, seq: 1 });
		expect(b.timeline.getSnapshot().messages).toEqual([]);
	});
});
