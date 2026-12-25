import { createHash } from 'node:crypto';
import { FluxError, isFluxError } from '@lesomnus/flux';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { describe, expect, test, vi } from 'vitest';
import { miner, solve } from '../src/pow.ts';
import { setup } from './harness.ts';

const zeros = (s: string) => Math.clz32(createHash('sha256').update(s).digest().readUInt32BE(0));

test('proof of work finds the first number, whatever the length of the puzzle', () => {
	for (const length of [1, 53, 54, 55, 60, 63, 64, 107, 118, 119, 127, 128, 200]) {
		const puzzle = 'x'.repeat(length);
		let want = 0;
		while (zeros(`${puzzle}.${want}`) < 9) want++;
		expect(miner(puzzle, 9)(0, 1e6), String(length)).toBe(want);
		expect(zeros(`${puzzle}.${miner(puzzle, 9)(1e9, 1e6)}`)).toBeGreaterThanOrEqual(9);
	}
});

test('without a worker it lets other things run, tells how far it is, and stops when told', async () => {
	const tried: number[] = [];
	const text = await solve({ puzzle: 'some', difficulty: 14 }, { signal: new AbortController().signal, onProgress: (n) => tried.push(n) });
	expect(zeros(`some.${text}`)).toBeGreaterThanOrEqual(14);
	const stop = new AbortController();
	setTimeout(() => stop.abort(), 20);
	await expect(solve({ puzzle: 'some', difficulty: 32 }, { signal: stop.signal, onProgress: (n) => tried.push(n) })).rejects.toMatchObject({ code: 'aborted' });
	expect(tried.length).toBeGreaterThan(1);
});

const t = setup();

describe('a challenge', () => {
	test('is met by the first write, once, and the same participant writes on', async () => {
		const { flux, net } = t.client({ board: t.target.pow });
		const statuses: string[] = [];
		flux.proof.subscribe(() => statuses.push(flux.proof.getSnapshot().status));
		expect((await flux.open()).canWrite).toBe(true);
		expect(flux.proof.getSnapshot()).toMatchObject({ status: 'needed', kind: 'pow' });
		const me = flux.session.getSnapshot().participant!.id;
		const room = flux.room(freshRoom());
		const [a, b] = await Promise.all([room.send('one'), room.send('two')]);
		expect([a.seq, b.seq]).toEqual([1, 2]);
		expect(a.sender!.id).toBe(me);
		expect(new Set(statuses)).toEqual(new Set(['needed', 'working', 'none']));
		expect(net.requests.filter((r) => r.includes('/session')).length).toBe(2);
	});

	test('goes for files, reports and the socket as well, but not for users', async () => {
		const { flux } = t.client({ board: t.target.pow });
		const room = flux.room(freshRoom());
		const live = room.subscribe();
		await live.ready;
		const up = room.upload(new Blob(['x'], { type: 'text/plain' }), { name: 'x.txt' });
		await up.done;
		const sent = await room.send('over the socket');
		expect(sent.seq).toBe(1);
		const other = t.client({ board: t.target.pow }).flux;
		expect(await other.room(room.name).report(sent)).toBe(true);
		const user = t.client({ board: t.target.pow, userToken: t.target.userToken('sue') }).flux;
		await user.open();
		expect(user.proof.getSnapshot().status).toBe('none');
		await user.room(room.name).send('hello');
	});

	test('is carried on by a renewal, and kept with the session', async () => {
		const seed = crypto.randomUUID();
		let kept: string | null = null;
		const sessionKeeper = { load: () => kept, save: (s: string | null) => void (kept = s) };
		const { flux } = t.client({ board: t.target.pow, seed, sessionKeeper });
		await flux.prove();
		expect(flux.proof.getSnapshot().status).toBe('none');
		await flux.renew();
		expect(flux.proof.getSnapshot().status).toBe('none');
		const next = t.client({ board: t.target.pow, seed, sessionKeeper });
		await next.flux.room(freshRoom()).send('no work');
		expect(next.net.requests.some((r) => r.includes('/session'))).toBe(false);
	});

	test('stops when all who wait for it have gone', async () => {
		const { flux } = t.client({ board: t.target.captcha, captcha: () => new Promise(() => {}) });
		const [a, b] = [new AbortController(), new AbortController()];
		const [x, y] = [flux.prove({ signal: a.signal }), flux.prove({ signal: b.signal })];
		await until(() => flux.proof.getSnapshot().status === 'working');
		a.abort();
		await expect(x).rejects.toMatchObject({ code: 'aborted' });
		expect(flux.proof.getSnapshot().status).toBe('working');
		b.abort();
		await expect(y).rejects.toMatchObject({ code: 'aborted' });
		await until(() => flux.proof.getSnapshot().status === 'needed');
	});

	test('of a captcha fails with what went wrong, once', async () => {
		const none = t.client({ board: t.target.captcha }).flux;
		await expect(none.room(freshRoom()).send('x')).rejects.toMatchObject({ code: 'forbidden', reason: 'challenge' });
		expect(none.proof.getSnapshot()).toMatchObject({ status: 'failed', kind: 'captcha' });

		const captcha = vi.fn(() => Promise.reject(new Error('closed')));
		const closed = t.client({ board: t.target.captcha, captcha }).flux;
		const room = closed.room(freshRoom());
		const error = await room.send('x').catch((e: unknown) => e);
		expect(isFluxError(error, 'forbidden') && error.cause).toMatchObject({ message: 'closed' });
		expect(captcha).toHaveBeenCalledTimes(1);
		expect(captcha.mock.calls[0]).toMatchObject([{ provider: 'turnstile', siteKey: 'site' }]);
		expect(room.timeline.getSnapshot().messages[0]).toMatchObject({ status: 'failed', body: 'x' });
	});

	test('of a captcha whose service is away can be tried again', async () => {
		t.target.fake?.setGuard(t.target.captcha, { challenge: { kind: 'captcha', provider: 'turnstile', siteKey: 'site', down: true } });
		const captcha = vi.fn(() => 'good');
		const { flux } = t.client({ board: t.target.captcha, captcha });
		await expect(flux.room(freshRoom()).send('x')).rejects.toMatchObject({ code: 'unavailable', retryable: true });
		expect(captcha).toHaveBeenCalledTimes(1);
		t.target.fake?.setGuard(t.target.captcha, { challenge: { kind: 'captcha', provider: 'turnstile', siteKey: 'site' } });
	});

	test('for whoever signed in meanwhile is over', async () => {
		let token: string | null = null;
		const { flux } = t.client({ board: t.target.captcha, userToken: () => token, captcha: () => new Promise(() => {}) });
		const sent = flux.room(freshRoom()).send('x');
		await until(() => flux.proof.getSnapshot().status === 'working');
		token = t.target.userToken('sue');
		await flux.renew();
		expect((await sent).sender?.kind).toBe('user');
	});
});

describe('slow mode', () => {
	test('is counted down, and refuses without trying again', async () => {
		const { flux, net } = t.client({ board: t.target.slow });
		const room = flux.room(freshRoom());
		expect(await room.info()).toMatchObject({ slowMode: 2, slowWait: 0 });
		const sent = await room.send('one');
		expect(room.wait.getSnapshot()).toBe(2);
		expect(room.state.getSnapshot()).toMatchObject({ slowMode: 2, wait: { reason: 'slow_mode' } });
		await room.react(sent, '👍');
		net.requests.length = 0;
		const refused = await room.send('two').catch((e: FluxError) => e);
		expect(refused).toMatchObject({ code: 'rate_limited', reason: 'slow_mode' });
		expect((refused as FluxError).retryAfter).toBeLessThanOrEqual(2_000);
		expect(net.requests.length).toBe(1);
		const seen: number[] = [];
		room.wait.subscribe(() => seen.push(room.wait.getSnapshot()));
		await until(() => room.state.getSnapshot().wait === null);
		expect(seen.at(-1)).toBe(0);
		await room.send('three');
		// The day is over for them.
		await until(() => room.wait.getSnapshot() === 0);
		await room.send('four');
		await until(() => room.state.getSnapshot().wait === null);
		await expect(room.send('five')).rejects.toMatchObject({ code: 'rate_limited', reason: 'daily' });
		expect(room.state.getSnapshot().wait?.reason).toBe('daily');
		expect(room.wait.getSnapshot()).toBeGreaterThan(0);
	});

	test('is told when a room is read, and is not for writers', async () => {
		const seed = crypto.randomUUID();
		const name = freshRoom();
		await t.client({ board: t.target.slow, seed }).flux.room(name).send('one');
		const again = t.client({ board: t.target.slow, seed }).flux.room(name);
		expect((await again.info()).slowWait).toBeGreaterThan(0);
		expect(again.wait.getSnapshot()).toBeGreaterThan(0);
		const writer = t.client({ board: t.target.slow, userToken: t.target.userToken('w', { roles: ['writer'] }) }).flux.room(name);
		await writer.info();
		for (const x of ['a', 'b', 'c', 'd']) await writer.send(x);
		expect(writer.state.getSnapshot()).toMatchObject({ slowMode: 0, wait: null });
	});

	test('of a room follows what staff set', async () => {
		if (!t.target.fake) return;
		const { flux } = t.client();
		const room = flux.room(freshRoom());
		await room.subscribe().ready;
		await room.info();
		t.target.fake.setRoom(t.target.chat, room.name, { slow_mode: 30 });
		await until(() => room.state.getSnapshot().slowMode === 30);
		await room.send('x');
		expect(room.wait.getSnapshot()).toBe(30);
		t.target.fake.setRoom(t.target.chat, room.name, { slow_mode: null });
		await until(() => room.wait.getSnapshot() === 0);
	});
});

test('newcomers and floods', async () => {
	const name = freshRoom();
	const one = t.client({ board: t.target.guarded }).flux.room(name);
	await expect(one.send('see https://example.com/')).rejects.toMatchObject({ code: 'invalid', reason: 'newcomer_link' });
	const text = `buy it now ${crypto.randomUUID()}`;
	expect((await one.send(text)).held).toBe(false);
	const second = await t.client({ board: t.target.guarded }).flux.room(name).send(text);
	expect(second.held).toBe(true);
	if (t.target.fake) expect(t.target.fake.causeOf(t.target.guarded, name, second.id)).toBe('flood');
});

test('a challenge that began after the session did, and a puzzle that expired', async () => {
	const { fake } = t.target;
	if (!fake) return;
	const { flux } = t.client({ board: t.target.held });
	await flux.open();
	fake.setGuard(t.target.held, { challenge: { kind: 'pow', difficulty: 8 } });
	const room = flux.room(freshRoom());
	expect((await room.send('x')).held).toBe(true);
	const late = t.client({ board: t.target.held }).flux;
	await late.open();
	fake.expirePuzzles();
	await late.prove();
	expect(late.proof.getSnapshot()).toMatchObject({ status: 'none' });
	fake.setGuard(t.target.held, { challenge: undefined });
});

test('the words of the site come with a rejection', async () => {
	const { fake } = t.target;
	if (!fake) return;
	fake.setGuard(t.target.comments, { hook: (body) => (body === 'bad' ? { action: 'reject', reason: 'Be nice.' } : { action: 'replace', body: 'better' }) });
	const room = t.client({ board: t.target.comments }).flux.room(freshRoom());
	await expect(room.send('bad')).rejects.toMatchObject({ code: 'invalid', reason: 'rejected', message: 'Be nice.' });
	expect((await room.send('good')).body).toBe('better');
	fake.setGuard(t.target.comments, { hook: () => ({ action: 'allow' }) });
});
