// Messages that outlive the page. A reload is another client with the same storage, while the
// one before hangs: it is closed after the test, and what it waits for comes to nothing.
import type { Flux, FluxOptions, OutboxStorage, Room } from '@lesomnus/flux';
import { type FaultyNet, freshRoom, until } from '@lesomnus/flux-testing';
import { describe, expect, it } from 'vitest';
import { setup } from './harness.ts';

const t = setup();
const DAY = 86_400_000;

class Kept implements OutboxStorage {
	readonly items = new Map<string, string>();
	getItem = (k: string): string | null => this.items.get(k) ?? null;
	setItem = (k: string, v: string): void => void this.items.set(k, v);
	removeItem = (k: string): void => void this.items.delete(k);
	all(): any[] {
		const [raw] = [...this.items].filter(([k]) => k.startsWith('flux.outbox.')).map(([, v]) => v);
		return JSON.parse(raw ?? '[]');
	}
}

/** A visitor whose pages share a storage. */
function visitor(options: Partial<FluxOptions> = {}) {
	const kept = new Kept();
	const seed = crypto.randomUUID();
	return { kept, page: (o: Partial<FluxOptions> = {}) => t.client({ seed, storage: kept, ...options, ...o }) };
}
/** Fails every send, so that it is tried again long after the test. */
const lose = (net: FaultyNet, when: 'before' | 'after') => (net.onRequest = (m, url) => (m === 'POST' && url.endsWith('/events') ? when : 'pass'));
const SLOW = { retryDelay: 600_000 };
const refusal = (code: string, status: number, more = {}) => new Response(JSON.stringify({ error: { code, message: 'no', ...more } }), { status });
const shown = (r: Room) => r.timeline.getSnapshot().messages.map((m) => `${m.status} ${m.body}`);
const quietly = (p: Promise<unknown>) => void p.catch(() => {});
const texts = async (flux: Flux, name: string) => (await flux.room(name).log()).map((e) => e.body);

async function listed(room: Room) {
	const list = room.list();
	list.subscribe(() => {});
	await list.load();
	return () => list.getSnapshot().messages.map((m) => `${m.status} ${m.body}`);
}

describe('a page that is left while it sends', () => {
	it('has the next one send what never went out, in order', async () => {
		const { kept, page } = visitor();
		const name = freshRoom();
		const old = page(SLOW);
		await old.flux.open();
		lose(old.net, 'before');
		quietly(old.flux.room(name).send({ body: 'one', content: { a: [1] } }));
		quietly(old.flux.room(name).send('two'));
		// Nothing was awaited: it is there at once.
		expect(kept.all()).toMatchObject([{ room: name, draft: { body: 'one', content: { a: [1] } } }, { draft: { body: 'two' } }]);
		const ids = kept.all().map((x) => x.id);

		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const { flux } = page({
			fetch: async (url, init) => {
				if (init?.method === 'POST' && String(url).endsWith('/events')) await gate;
				return fetch(url, init);
			},
		});
		const room = flux.room(name);
		const now = await listed(room);
		expect(now()).toEqual(['pending two', 'pending one']);
		release();
		await until(() => now().every((m) => m.startsWith('sent')));
		expect(now()).toEqual(['sent two', 'sent one']);
		const log = await room.log();
		expect(log.map((e) => e.id)).toEqual(ids);
		expect(log[0]!.content).toEqual({ a: [1] });
		expect(kept.all()).toEqual([]);
		expect(kept.items.size).toBe(0);
	});

	it('does not have it sent twice when the server had it', async () => {
		const { kept, page } = visitor();
		const name = freshRoom();
		const old = page(SLOW);
		await old.flux.open();
		lose(old.net, 'after');
		quietly(old.flux.room(name).send('once'));
		const { flux: other } = t.client();
		while ((await texts(other, name)).length === 0);
		expect(kept.all()).toHaveLength(1);

		const { flux } = page();
		const room = flux.room(name);
		await room.subscribe().ready;
		await until(() => kept.all().length === 0);
		await until(() => shown(room).join() === 'sent once');
		expect(await texts(flux, name)).toEqual(['once']);
	});

	it('works for a page of comments that has no session', async () => {
		const { kept, page } = visitor({ board: t.target.comments, publicRead: true });
		const name = freshRoom();
		const old = page(SLOW);
		await old.flux.open();
		lose(old.net, 'before');
		quietly(old.flux.room(name).send('hi'));

		const now = await listed(page().flux.room(name));
		await until(() => now().join() === 'sent hi');
		expect(kept.all()).toEqual([]);
		// With nothing to send there is still none.
		const idle = page();
		await listed(idle.flux.room(name));
		expect(idle.net.requests.filter((r) => r.startsWith('POST'))).toEqual([]);
	});

	it('remembers that a failed message was sent again', async () => {
		const { kept, page } = visitor();
		const name = freshRoom();
		const old = page(SLOW);
		await old.flux.open();
		old.net.onRequest = (m, url) => (m === 'POST' && url.endsWith('/events') ? refusal('forbidden', 403) : 'pass');
		const room = old.flux.room(name);
		await expect(room.send('again')).rejects.toMatchObject({ code: 'forbidden' });
		const [{ id, error }] = kept.all();
		expect(error).toMatchObject({ code: 'forbidden', status: 403 });
		lose(old.net, 'before');
		quietly(room.retry(id));
		expect(kept.all()[0].error).toBeUndefined();

		const { flux } = page();
		await flux.room(name).subscribe().ready;
		await until(() => shown(flux.room(name)).join() === 'sent again');
		expect((await flux.room(name).log())[0]!.id).toBe(id);
	});

	it('keeps what was written before there was a session, once there is one', async () => {
		const { kept, page } = visitor();
		const old = page(SLOW);
		lose(old.net, 'before');
		quietly(old.flux.room(freshRoom()).send('early'));
		expect(kept.all()).toEqual([]);
		await until(() => kept.all().length === 1);
	});

	it('keeps what a closed client did not send, without calling it failed', async () => {
		const { kept, page } = visitor();
		const { flux, net } = page(SLOW);
		await flux.open();
		lose(net, 'before');
		const sent = flux.room(freshRoom()).send('x');
		const posts = () => net.requests.filter((r) => r.endsWith('/events')).length;
		await until(() => posts() === 1);
		flux.close();
		await expect(sent).rejects.toMatchObject({ code: 'closed' });
		expect(kept.all()).toHaveLength(1);
		expect(kept.all()[0].error).toBeUndefined();
	});
});

describe('a refused message', () => {
	async function refused(name: string) {
		const v = visitor();
		const old = v.page();
		await old.flux.open();
		old.net.onRequest = (m, url) => (m === 'POST' && url.endsWith('/events') ? refusal('invalid', 400, { reason: 'blocked_word' }) : 'pass');
		await expect(old.flux.room(name).send('bad')).rejects.toMatchObject({ code: 'invalid' });
		return v;
	}

	it('is there after a reload with its reason, and is not sent by itself', async () => {
		const name = freshRoom();
		const { kept, page } = await refused(name);
		const { flux, net } = page();
		const room = flux.room(name);
		await room.subscribe().ready;
		await until(() => shown(room).length === 1);
		const [m] = room.timeline.getSnapshot().messages;
		expect(m).toMatchObject({ body: 'bad', status: 'failed', mine: true, error: { code: 'invalid', reason: 'blocked_word', status: 400 } });
		await new Promise((r) => setTimeout(r, 100));
		expect(net.sent.some((f) => f.op === 'send') || net.requests.some((r) => r.endsWith('/events') && r.startsWith('POST'))).toBe(false);

		room.discard(m!.id);
		expect(shown(room)).toEqual([]);
		expect(kept.all()).toEqual([]);
	});

	it('can be sent again after a reload', async () => {
		const name = freshRoom();
		const { kept, page } = await refused(name);
		const room = page().flux.room(name);
		const now = await listed(room);
		await room.retry(kept.all()[0].id);
		expect(now()).toEqual(['sent bad']);
		expect(kept.all()).toEqual([]);
	});

	it('is forgotten when the log has it after all', async () => {
		const { kept, page } = visitor();
		const name = freshRoom();
		const old = page({ sendAttempts: 1 });
		await old.flux.open();
		lose(old.net, 'after');
		await expect(old.flux.room(name).send('there')).rejects.toMatchObject({ code: 'network' });
		expect(kept.all()[0].error.code).toBe('network');
		const { flux, net } = page();
		const now = await listed(flux.room(name));
		await until(() => kept.all().length === 0);
		expect(now()).toEqual(['sent there']);
		expect(net.requests.some((r) => r.startsWith('POST') && r.endsWith('/events'))).toBe(false);
	});

	it.each(['edit', 'redact'] as const)('is not sent by the next page after %s', async (what) => {
		const { kept, page } = visitor();
		const { flux, net } = page(SLOW);
		await flux.open();
		lose(net, 'before');
		const room = flux.room(freshRoom());
		quietly(room.send('x'));
		const { id } = kept.all()[0];
		quietly(what === 'edit' ? room.edit(id, { body: 'y' }) : room.redact(id));
		expect(kept.all()).toEqual([]);
	});
});

describe('who wrote it', () => {
	it('is the only one to send it, and finds it again', async () => {
		const kept = new Kept();
		const name = freshRoom();
		let who = `ann-${name}`;
		const as = (o: Partial<FluxOptions> = {}) => t.client({ storage: kept, userToken: () => t.target.userToken(who), ...o });
		const { flux, net } = as(SLOW);
		await flux.open();
		const room = flux.room(name);
		await room.subscribe().ready;
		net.onRequest = (m, url) => (m === 'POST' && url.endsWith('/events') ? 'before' : 'pass');
		net.cut();
		await until(() => flux.connection.getSnapshot().status !== 'open');
		net.refuseSockets = true;
		const sent = room.send('mine');
		quietly(sent);
		expect(shown(room)).toEqual(['pending mine']);

		// Somebody else signs in on the same page, and on another.
		who = `bob-${name}`;
		await flux.renew();
		expect(shown(room)).toEqual([]);
		const bob = as().flux.room(name);
		await bob.subscribe().ready;
		await bob.send('of bob');
		expect(shown(bob)).toEqual(['sent of bob']);
		expect(kept.all()).toMatchObject([{ draft: { body: 'mine' } }]);

		who = `ann-${name}`;
		const ann = as().flux.room(name);
		await ann.subscribe().ready;
		await until(() => shown(ann).length === 2 && shown(ann).every((m) => m.startsWith('sent')));
		const log = await ann.log();
		expect(log.map((e) => e.body)).toEqual(['of bob', 'mine']);
		expect(log[0]!.sender!.id).not.toBe(log[1]!.sender!.id);
	});

	it('may sign in on the page it was written on, and not on a later one', async () => {
		const { kept, page } = visitor();
		const name = freshRoom();
		let token: string | null = null;
		const userToken = () => token;
		const { flux, net } = page({ userToken });
		await flux.open();
		net.onRequest = (m, url) => (m === 'POST' && url.endsWith('/events') ? refusal('forbidden', 403) : 'pass');
		await expect(flux.room(name).send('hi')).rejects.toMatchObject({ code: 'forbidden' });
		const guest = kept.all()[0].by;

		const later = page({ userToken });
		const now = await listed(later.flux.room(name));
		expect(now()).toEqual(['failed hi']);
		token = t.target.userToken(`u-${name}`);
		await later.flux.renew();
		expect(now()).toEqual([]);
		expect(kept.all()[0].by).toBe(guest);

		const user = (await flux.renew()).participant!.id;
		expect(kept.all()).toMatchObject([{ by: user, error: { code: 'forbidden' } }]);
		net.onRequest = null;
		expect((await flux.room(name).retry(kept.all()[0].id)).sender!.id).toBe(user);
		expect(kept.all()).toEqual([]);
	});
});

describe('what is kept', () => {
	const entry = (room: string, by: string, i: number, at = Date.now()) => ({ id: crypto.randomUUID(), room, by, at: new Date(at).toISOString(), draft: { body: `${i}` } });
	const key = () => `flux.outbox.${t.target.chat}`;

	it('is bounded in a room and on a board, and the oldest make room', async () => {
		const { kept, page } = visitor();
		const { flux, net } = page(SLOW);
		await flux.open();
		lose(net, 'before');
		const name = freshRoom();
		const others = Array.from({ length: 150 }, (_, i) => entry(`r${i % 4}`, 'p_x', i));
		kept.items.set(key(), JSON.stringify(others));
		for (let i = 0; i < 52; i++) quietly(flux.room(name).send(`${i}`));
		const here = kept.all().filter((x) => x.room === name);
		expect(here).toHaveLength(50);
		expect(here[0].draft.body).toBe('2');
		expect(kept.all()).toHaveLength(200);
		quietly(flux.room(freshRoom()).send('one more'));
		expect(kept.all()).toHaveLength(200);
		expect(kept.all()[0].id).toBe(others[1]!.id);
		expect(kept.all().at(-1).draft.body).toBe('one more');
		quietly(flux.room(name).send('x'.repeat(33_000)));
		expect(kept.all().at(-1).draft.body).toBe('one more');
	});

	it('goes after 7 days, whoever it is of, and what cannot be read is nothing', async () => {
		const { kept, page } = visitor();
		const me = (await page().flux.open()).participant!.id;
		const name = freshRoom();
		const now = Date.now();
		kept.items.set(key(), JSON.stringify([entry(name, me, 0, now - 8 * DAY), entry('r', 'p_x', 1, now - 8 * DAY), entry('r', 'p_x', 2, now - 6 * DAY), entry(name, me, 3, now + 8 * DAY), null, 7]));
		const room = page().flux.room(name);
		expect((await listed(room))()).toEqual([]);
		expect(kept.all().map((x) => x.draft.body)).toEqual(['2']);
		kept.items.set(key(), '{');
		await room.send('works');
		expect(kept.all()).toEqual([]);
	});

	it('is all forgotten by clear()', async () => {
		const { kept, page } = visitor();
		const { flux, net } = page(SLOW);
		await flux.open();
		lose(net, 'before');
		quietly(flux.room(freshRoom()).send('x'));
		expect(kept.all()).toHaveLength(1);
		await flux.outbox.clear();
		expect(kept.items.size).toBe(0);
	});

	it('is nothing with `outbox: false`, or where the storage throws', async () => {
		const { kept, page } = visitor();
		const fail = () => {
			throw new Error('blocked');
		};
		for (const outbox of [false, { getItem: fail, setItem: fail }, { getItem: () => null, setItem: fail }] as const) {
			const { flux, net } = page({ outbox, sendAttempts: 1 });
			await flux.open();
			const room = flux.room(freshRoom());
			const now = await listed(room);
			lose(net, 'before');
			await expect(room.send('x')).rejects.toMatchObject({ code: 'network' });
			expect(now()).toEqual(['failed x']);
			net.onRequest = null;
			await room.retry(room.timeline.getSnapshot().messages[0]!.id);
			expect(now()).toEqual(['sent x']);
			expect(kept.items.size).toBe(0);
		}
	});

	it('may be in a storage that answers later', async () => {
		const { kept, page } = visitor();
		const pause = () => new Promise<void>((r) => setTimeout(r, 2));
		const outbox: OutboxStorage = {
			getItem: async (k) => (await pause(), kept.getItem(k)),
			setItem: async (k, v) => (await pause(), kept.setItem(k, v)),
			removeItem: async (k) => (await pause(), kept.removeItem(k)),
		};
		const name = freshRoom();
		const old = page({ ...SLOW, outbox });
		await old.flux.open();
		lose(old.net, 'before');
		for (const x of ['a', 'b', 'c']) quietly(old.flux.room(name).send(x));
		await until(() => kept.all().length === 3);
		const { flux } = page({ outbox });
		const room = flux.room(name);
		await room.subscribe().ready;
		await until(() => shown(room).join() === 'sent a,sent b,sent c');
		await until(() => kept.items.size === 0);
	});

	it('has files that are uploaded, and no message whose files are not', async () => {
		const { kept, page } = visitor({ board: t.target.files });
		const name = freshRoom();
		const old = page(SLOW);
		await old.flux.open();
		const room = old.flux.room(name);
		const upload = room.upload(new File(['hello'], 'a.txt', { type: 'text/plain' }));
		await upload.done;
		lose(old.net, 'before');
		quietly(room.send({ body: 'with', files: [upload] }));
		await until(() => kept.all().length === 1);
		expect(kept.all()[0].draft.files).toEqual([expect.objectContaining({ name: 'a.txt', size: 5, type: 'text/plain' })]);
		expect(JSON.stringify(kept.all())).not.toMatch(/blob:|https?:/);
		old.net.onRequest = (m) => (m === 'POST' ? 'before' : 'pass');
		quietly(room.send({ body: 'without', files: [new File(['x'], 'b.txt', { type: 'text/plain' })] }));
		await new Promise((r) => setTimeout(r, 50));
		expect(kept.all()).toHaveLength(1);

		const again = page().flux.room(name);
		const now = await listed(again);
		await until(() => now().join() === 'sent with');
		expect((await again.log())[0]!.files).toMatchObject([{ name: 'a.txt', size: 5 }]);
	});
});

describe('an id that was used before', () => {
	async function poster(board: string, seed: string = crypto.randomUUID()) {
		const call = async (path: string, body: object, token?: string) => {
			const res = await fetch(t.target.url + path, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
				body: JSON.stringify(body),
			});
			return { status: res.status, ...((await res.json()) as any) };
		};
		const { token } = await call('/v1/session', { board, seed });
		return (room: string, body: object) => call(`/v1/boards/${board}/rooms/${encodeURIComponent(room)}/events`, body, token);
	}

	it('gives the event as it is now, whatever comes with it', async () => {
		const [post, other, name] = [await poster(t.target.chat), await poster(t.target.chat), freshRoom()];
		const m = { id: crypto.randomUUID(), type: 'm.message', body: 'first' };
		expect(await post(name, m)).toMatchObject({ status: 200, duplicate: false, event: { seq: 1, body: 'first' } });
		expect(await post(name, m)).toMatchObject({ status: 200, duplicate: true, event: { seq: 1, body: 'first' } });
		expect(await post(name, { ...m, body: 'second' })).toMatchObject({ status: 200, duplicate: true, event: { seq: 1, body: 'first' } });
		expect(await other(name, m)).toMatchObject({ status: 409, error: { code: 'already' } });
		// Ids are of a room.
		expect(await post(freshRoom(), m)).toMatchObject({ status: 200, duplicate: false, event: { seq: 1 } });

		await post(name, { id: crypto.randomUUID(), type: 'm.redaction', target: m.id });
		const gone = await post(name, m);
		expect(gone).toMatchObject({ status: 200, duplicate: true, event: { seq: 1, redacted: true } });
		expect(gone.event.body ?? '').toBe('');
	});

	it('gives what waits for staff', async () => {
		const [post, name] = [await poster(t.target.held), freshRoom()];
		const m = { id: crypto.randomUUID(), type: 'm.message', body: 'please' };
		await post(name, m);
		expect(await post(name, m)).toMatchObject({ status: 200, duplicate: true, event: { seq: 0, held: true, body: 'please' } });
	});
});
