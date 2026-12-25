import { isFluxError } from '@lesomnus/flux';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { describe, expect, it, vi } from 'vitest';
import { setup } from './harness.ts';

const t = setup();
const text = (ms: readonly { body: string }[]) => ms.map((m) => m.body);

describe('session', () => {
	it('is opened by the first call that needs it, and once', async () => {
		const { flux, net } = t.client();
		expect(flux.session.getSnapshot().status).toBe('idle');
		const room = flux.room(freshRoom());
		await Promise.all([room.info(), room.messages(), room.log()]);
		expect(net.requests.filter((r) => r.includes('/v1/session'))).toHaveLength(1);
		expect(flux.session.getSnapshot()).toMatchObject({
			status: 'open',
			canWrite: true,
			participant: { kind: 'anon' },
			board: { id: t.target.chat },
		});
	});

	it('makes a seed, keeps it in the storage, and is the same participant with it', async () => {
		const m = new Map<string, string>();
		const storage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
		const a = await t.client({ seed: undefined, storage }).flux.open();
		expect(m.size).toBe(1);
		const b = await t.client({ seed: undefined, storage }).flux.open();
		const c = await t.client({ seed: 'another one' }).flux.open();
		expect(b.participant!.id).toBe(a.participant!.id);
		expect(c.participant!.id).not.toBe(a.participant!.id);
	});

	it('is a reader without an identity', async () => {
		const { flux } = t.client({ seed: null });
		expect(await flux.open()).toMatchObject({ participant: null, canWrite: false });
		const e = await flux.room(freshRoom()).send('no').catch((e: unknown) => e);
		expect(isFluxError(e, 'forbidden')).toBe(true);
	});

	it('asks for the user token each time, and is anonymous while there is none', async () => {
		let token: string | null = null;
		const userToken = vi.fn(async () => token);
		const { flux } = t.client({ userToken });
		expect((await flux.open()).participant!.kind).toBe('anon');
		token = t.target.userToken('ada', { name: 'Ada' });
		expect((await flux.renew()).participant).toMatchObject({ kind: 'user', name: 'Ada' });
		expect(userToken).toHaveBeenCalledTimes(2);

		const other = t.client({ userToken: t.target.userToken('ada'), board: t.target.comments });
		expect((await other.flux.open()).participant!.id).toBe(flux.session.getSnapshot().participant!.id);
	});

	it('is renewed once after a 401, however many calls were refused', async () => {
		const { flux, net } = t.client();
		await flux.open();
		let refuse = 3;
		net.onRequest = (_, url) =>
			!url.endsWith('/v1/session') && refuse-- > 0
				? Response.json({ error: { code: 'unauthenticated', message: 'expired' } }, { status: 401 })
				: 'pass';
		const room = flux.room(freshRoom());
		await Promise.all([room.info(), room.messages(), room.log()]);
		expect(net.requests.filter((r) => r.includes('/v1/session'))).toHaveLength(2);
	});

	it('gives up after a second 401', async () => {
		const { flux, net } = t.client();
		net.onRequest = (_, url) =>
			url.endsWith('/v1/session')
				? 'pass'
				: Response.json({ error: { code: 'unauthenticated', message: 'no' } }, { status: 401 });
		await expect(flux.room(freshRoom()).info()).rejects.toMatchObject({ code: 'unauthenticated' });
	});
});

describe('reading', () => {
	it('answers an empty room nobody wrote to', async () => {
		const room = t.client().flux.room(freshRoom());
		expect(await room.info()).toMatchObject({ headSeq: 0, readSeq: 0 });
		expect(await room.messages()).toEqual({ messages: [], headSeq: 0, next: null, generation: null });
		expect(await room.log()).toEqual([]);
	});

	it('pages messages in each order, top level and in a thread', async () => {
		const room = t.client().flux.room(freshRoom());
		const roots = [];
		for (let i = 0; i < 5; i++) roots.push(await room.send(`${i}`));
		for (let i = 0; i < 3; i++) await room.send({ body: `r${i}`, thread: roots[2]!.id });
		await room.react(roots[1]!, '👍');
		await room.react(roots[1]!, '🎉');
		await room.react(roots[3]!, '👍');

		const all = async (q: { order: 'new' | 'old' | 'top'; thread?: string }) => {
			const out: string[] = [];
			let cursor: string | undefined;
			do {
				const page = await room.messages({ ...q, limit: 2, ...(cursor ? { cursor } : {}) });
				expect(page.messages.length).toBeLessThanOrEqual(2);
				out.push(...text(page.messages));
				cursor = page.next ?? undefined;
			} while (cursor);
			return out;
		};
		expect(await all({ order: 'new' })).toEqual(['4', '3', '2', '1', '0']);
		expect(await all({ order: 'old' })).toEqual(['0', '1', '2', '3', '4']);
		expect((await all({ order: 'top' })).slice(0, 2)).toEqual(['1', '3']);
		expect(await all({ order: 'old', thread: roots[2]!.id })).toEqual(['r0', 'r1', 'r2']);

		const { messages } = await room.messages({ order: 'old' });
		expect(messages[1]).toMatchObject({ reactions: { '👍': 1, '🎉': 1 }, score: 2 });
		expect(messages[2]).toMatchObject({ replyCount: 3 });
	});

	it('reads the log both ways', async () => {
		const room = t.client().flux.room(freshRoom());
		for (let i = 1; i <= 5; i++) await room.send(`${i}`);
		expect((await room.log({ after: 2, limit: 2 })).map((e) => e.seq)).toEqual([3, 4]);
		expect((await room.log({ before: 4, limit: 2 })).map((e) => e.seq)).toEqual([3, 2]);
	});

	it('needs no session where reads are public', async () => {
		const { flux, net } = t.client({ board: t.target.comments, publicRead: true });
		await flux.room(freshRoom()).messages();
		expect(net.requests).toHaveLength(1);
		expect(flux.session.getSnapshot().status).toBe('idle');
	});

	it('opens one after all where they are not', async () => {
		const { flux, net } = t.client({ publicRead: true });
		const room = flux.room(freshRoom());
		await room.messages();
		await room.messages();
		// refused, session, read, read
		expect(net.requests).toHaveLength(4);
	});

	it('stops when the signal fires', async () => {
		const abort = new AbortController();
		abort.abort();
		await expect(t.client().flux.room(freshRoom()).messages({ signal: abort.signal })).rejects.toMatchObject({
			code: 'aborted',
		});
	});

	it('takes any room name', async () => {
		const name = `${freshRoom('한글 방/?#%&')}`;
		const room = t.client().flux.room(name);
		await room.send('hi');
		expect(text((await t.client().flux.room(name).messages()).messages)).toEqual(['hi']);
	});
});

describe('writing', () => {
	it('carries body, content, thread and replyTo', async () => {
		const room = t.client({ name: 'Bob' }).flux.room(freshRoom());
		const root = await room.send('root');
		const e = await room.send({ body: 'b', content: { a: [1, null] }, thread: root.id, replyTo: root.id });
		expect(e).toMatchObject({ body: 'b', content: { a: [1, null] }, thread: root.id, replyTo: root.id, seq: 2 });
		expect(e.sender!.kind).toBe('anon');
	});

	it('stores once what was sent again because the answer was lost', async () => {
		const { flux, net } = t.client();
		const room = flux.room(freshRoom());
		let lose = 2;
		net.onRequest = (method, url) => (method === 'POST' && url.endsWith('/events') && lose-- > 0 ? 'after' : 'pass');
		const e = await room.send('once');
		expect(e.seq).toBe(1);
		expect(net.requests.filter((r) => r.startsWith('POST') && r.endsWith('/events'))).toHaveLength(3);
		expect(await room.log()).toHaveLength(1);
	});

	it('keeps the order messages were sent in, whatever fails', async () => {
		const { flux, net } = t.client();
		const room = flux.room(freshRoom());
		let i = 0;
		net.onRequest = (method, url) =>
			method === 'POST' && url.endsWith('/events') && i++ % 3 === 0 ? (i % 2 ? 'before' : 'after') : 'pass';
		await Promise.all(Array.from({ length: 10 }, (_, k) => room.send(`${k}`)));
		expect(text((await room.messages({ order: 'old' })).messages)).toEqual([...'0123456789']);
	});

	it('edits, redacts, reacts, and takes a reaction back', async () => {
		const room = t.client().flux.room(freshRoom());
		const a = await room.send('a');
		const b = await room.send('b');
		await room.edit(a, { body: 'A' });
		await room.redact(b.id);
		expect(await room.react(a, '👍')).toMatchObject({ type: 'm.reaction' });
		expect(await room.react(a, '👍')).toBeNull();
		let { messages } = await room.messages({ order: 'old' });
		expect(messages[0]).toMatchObject({ body: 'A', edited: true, reactions: { '👍': 1 }, myReactions: ['👍'] });
		expect(messages[1]).toMatchObject({ body: '', redacted: true });

		await room.unreact(a, '👍');
		expect(await room.unreact(a, '👍')).toBeNull();
		({ messages } = await room.messages({ order: 'old' }));
		expect(messages[0]).toMatchObject({ reactions: {}, myReactions: [], score: 0 });
	});

	it('finds a reaction made on an earlier visit', async () => {
		const seed = crypto.randomUUID();
		const name = freshRoom();
		const first = t.client({ seed }).flux.room(name);
		const m = await first.send('m');
		await first.react(m, '👍');
		const again = t.client({ seed }).flux.room(name);
		expect(await again.unreact(m.id, '👍')).toMatchObject({ type: 'm.redaction' });
		expect((await again.messages()).messages[0]!.reactions).toEqual({});

		// Reading the messages tells of it too, and so does being refused a second one.
		const second = await first.react(m, '👍');
		const third = t.client({ seed }).flux.room(name);
		expect((await third.messages()).messages[0]).toMatchObject({ myReactions: ['👍'], mine: true });
		const fourth = t.client({ seed });
		expect(await fourth.flux.room(name).react(m, '👍')).toBeNull();
		expect(await fourth.flux.room(name).unreact(m, '👍')).toMatchObject({ target: second!.id });
		expect(fourth.net.requests.some((r) => r.includes('view=log'))).toBe(false);
	});

	it('takes a reaction back where only staff writes', async () => {
		const board = t.target.news;
		const name = freshRoom();
		const staff = t.client({ board, userToken: t.target.userToken('staff', { roles: ['writer'] }) }).flux;
		const news = await staff.room(name).send('news');
		const room = t.client({ board }).flux.room(name);
		await room.react(news, '👍');
		expect(await room.unreact(news, '👍')).toMatchObject({ relatesTo: news.id, key: '👍' });
	});

	it('does not take the message of a guest for that of who signed in', async () => {
		let token: string | null = null;
		const { flux } = t.client({ userToken: () => token });
		const room = flux.room(freshRoom());
		const m = await room.send('as a guest');
		token = t.target.userToken('late');
		await flux.renew();
		const { messages } = await room.messages();
		expect(messages[0]!.mine).toBe(false); // signing in is a change of person
		await expect(room.redact(m)).rejects.toMatchObject({ code: 'forbidden' });
	});

	it('refuses names that are no names', () => {
		const { flux } = t.client();
		for (const name of ['', '.', '..']) expect(() => flux.room(name)).toThrow(/name of a room/);
	});

	it('refuses what the policy forbids', async () => {
		const board = t.target.news;
		const name = freshRoom();
		const staff = t.client({ board, userToken: t.target.userToken('staff', { roles: ['writer'] }) }).flux;
		const news = await staff.room(name).send('news');
		const anybody = t.client({ board }).flux.room(name);
		await expect(anybody.send('me too')).rejects.toMatchObject({ code: 'forbidden' });
		expect(await anybody.react(news, '👍')).toMatchObject({ key: '👍' });
		await expect(anybody.edit(news, { body: 'x' })).rejects.toMatchObject({ code: 'forbidden' });
		expect(await anybody.info()).toMatchObject({ write: 'writers', react: 'anyone' });
	});

	it('moves the read position forward only', async () => {
		const room = t.client().flux.room(freshRoom());
		for (let i = 0; i < 3; i++) await room.send('x');
		await room.markRead(3);
		await room.markRead(1);
		expect((await room.info()).readSeq).toBe(3);
	});
});

describe('a list', () => {
	it('loads, pages, and shows what this client writes', async () => {
		const name = freshRoom();
		const other = t.client().flux.room(name);
		for (let i = 0; i < 5; i++) await other.send(`${i}`);

		const room = t.client().flux.room(name);
		const list = room.list({ order: 'old', limit: 2 });
		const stop = list.subscribe(() => {});
		await list.load();
		expect(text(list.getSnapshot().messages)).toEqual(['0', '1']);
		expect(list.getSnapshot()).toMatchObject({ status: 'ready', hasMore: true });
		expect(list.getSnapshot()).toBe(list.getSnapshot());

		// Its page is not read yet, but its writer sees it.
		const sending = room.send('mine');
		expect(list.getSnapshot().messages.at(-1)).toMatchObject({ body: 'mine', status: 'pending', mine: true });
		await sending;
		expect(list.getSnapshot().messages.at(-1)).toMatchObject({ body: 'mine', status: 'sent', seq: 6 });

		await list.loadMore();
		await list.loadMore();
		await list.loadMore();
		expect(text(list.getSnapshot().messages)).toEqual(['0', '1', '2', '3', '4', 'mine']);
		expect(list.getSnapshot().hasMore).toBe(false);
		stop();
	});

	it('applies relations this client makes', async () => {
		const room = t.client().flux.room(freshRoom());
		const m = await room.send('m');
		const list = room.list();
		const replies = room.list({ order: 'old', thread: m.id });
		list.subscribe(() => {});
		replies.subscribe(() => {});
		await Promise.all([list.load(), replies.load()]);
		const first = () => list.getSnapshot().messages[0]!;

		await room.toggleReaction(first(), '👍');
		expect(first()).toMatchObject({ reactions: { '👍': 1 }, myReactions: ['👍'], score: 1 });
		await room.toggleReaction(first(), '👍');
		expect(first()).toMatchObject({ reactions: {}, myReactions: [], score: 0 });
		await room.send({ body: 'r', thread: m.id });
		expect(first().replyCount).toBe(1);
		expect(text(list.getSnapshot().messages)).toEqual(['m']);
		expect(text(replies.getSnapshot().messages)).toEqual(['r']);
		await room.edit(m, { body: 'M' });
		expect(first()).toMatchObject({ body: 'M', edited: true });

		const mine = list.getSnapshot().messages;
		await list.refresh();
		expect(list.getSnapshot().messages).toEqual(mine);
		await room.redact(m);
		expect(first()).toMatchObject({ body: '', redacted: true });
	});

	it('says what went wrong and recovers', async () => {
		const { flux, net } = t.client();
		const list = flux.room(freshRoom()).list();
		net.onRequest = () => 'before';
		await list.load();
		expect(list.getSnapshot()).toMatchObject({ status: 'error', error: { code: 'network' } });
		net.onRequest = null;
		await list.refresh();
		expect(list.getSnapshot()).toMatchObject({ status: 'ready', error: null });
	});

	it('keeps a message that could not be sent, to retry or discard', async () => {
		const { flux, net } = t.client({ sendAttempts: 2 });
		const room = flux.room(freshRoom());
		const list = room.list();
		list.subscribe(() => {});
		await list.load();
		net.onRequest = (m) => (m === 'POST' ? 'before' : 'pass');
		await expect(room.send('a')).rejects.toMatchObject({ code: 'network' });
		await expect(room.send('b')).rejects.toMatchObject({ code: 'network' });
		const [b, a] = list.getSnapshot().messages;
		expect(a).toMatchObject({ body: 'a', status: 'failed', error: { code: 'network' } });
		room.discard(b!.id);
		net.onRequest = null;
		expect((await room.retry(a!.id)).id).toBe(a!.id);
		await until(() => list.getSnapshot().messages.length === 1);
		expect(list.getSnapshot().messages[0]).toMatchObject({ body: 'a', status: 'sent' });
		await expect(room.retry(a!.id)).rejects.toMatchObject({ code: 'not_found' });
	});
});
