import type { FluxOptions, Room } from '@lesomnus/flux';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { describe, expect, it, vi } from 'vitest';
import { setup } from './harness.ts';

const t = setup();
const as = (sub: string, o: Partial<FluxOptions> = {}) => t.client({ board: t.target.circle, userToken: t.target.userToken(sub, { name: sub }), ...o });
const live = async (r: Room, o = {}) => {
	const s = r.subscribe(o);
	await s.ready;
	return s;
};
const names = (r: Room) => r.present.getSnapshot()?.participants.map((p) => p.name).sort().join() ?? null;
/** Plays a frame that the server did not send, to whoever is there. */
const inject = (net: ReturnType<typeof t.client>['net'], frame: object) => {
	for (const s of net.sockets) (s as unknown as { inject(f: object): void }).inject(frame);
};

describe('who is here', () => {
	it('follows who comes and goes, each once, and counts the anonymous', async () => {
		const name = freshRoom();
		const { flux } = as('ann');
		const a = flux.room(name);
		expect(a.present.getSnapshot()).toBeNull();
		await live(a);
		await until(() => names(a) === 'ann');
		expect(flux.session.getSnapshot().board!.presence).toEqual({ list: 'optional' });
		const tabs = [as('bob').flux, as('bob').flux];
		for (const x of tabs) await live(x.room(name));
		await live(t.client({ board: t.target.circle }).flux.room(name));
		await until(() => a.present.getSnapshot()!.count === 4);
		expect(names(a)).toBe('ann,bob');
		expect(a.present.getSnapshot()!.participants.find((p) => p.name === 'bob')).toMatchObject({ kind: 'user', user: 'bob' });
		expect(names(tabs[1]!.room(name))).toBe('ann,bob');
		tabs[0]!.close();
		await until(() => a.present.getSnapshot()!.count === 3);
		expect(names(a)).toBe('ann,bob');
		tabs[1]!.close();
		await until(() => names(a) === 'ann');
	});

	it('is null where the board has no list, and without a subscription', async () => {
		const plain = t.client().flux.room(freshRoom());
		await live(plain);
		await until(() => plain.presence.getSnapshot() === 1);
		expect(plain.present.getSnapshot()).toBeNull();
		const a = as('ann').flux.room(freshRoom());
		const s = await live(a);
		await until(() => names(a) === 'ann');
		s.close();
		expect(a.present.getSnapshot()).toBeNull();
	});

	it('leaves out who hides, from the first `sub` on and at any time', async () => {
		const name = freshRoom();
		const a = as('ann').flux.room(name);
		await live(a);
		const { flux } = as('bob', { presence: { show: false } });
		const b = flux.room(name);
		await live(b);
		await until(() => a.present.getSnapshot()!.count === 2);
		expect(names(a)).toBe('ann');
		await until(() => names(b) === 'ann');
		flux.presence.show = true;
		await until(() => names(a) === 'ann,bob');
		flux.presence.show = false;
		await until(() => names(a) === 'ann');

		// One subscription that hides is enough.
		flux.presence.show = true;
		await until(() => names(a) === 'ann,bob');
		const s = b.subscribe({ presence: { show: false } });
		await until(() => names(a) === 'ann');
		s.close();
		await until(() => names(a) === 'ann,bob');
	});

	it('lists them all the same where nobody can hide', async () => {
		const name = freshRoom();
		const { flux } = as('ann', { board: t.target.watched, presence: { show: false } });
		const a = flux.room(name);
		await live(a);
		await until(() => names(a) === 'ann');
		expect(flux.session.getSnapshot().board!.presence).toEqual({ list: 'required' });
	});

	it('is told nothing with `receive` off, and all of it when it is on again', async () => {
		const name = freshRoom();
		const { flux, net } = as('ann', { presence: { receive: false } });
		const a = flux.room(name);
		await live(a);
		const b = as('bob').flux;
		await live(b.room(name));
		await until(() => names(b.room(name)) === 'ann,bob');
		await until(() => a.presence.getSnapshot() === 2);
		expect(a.present.getSnapshot()).toBeNull();
		expect(net.received.filter((f) => f['present'] || f['joined'])).toEqual([]);
		flux.presence.receive = true;
		await until(() => names(a) === 'ann,bob');
		expect(a.timeline.getSnapshot().status).toBe('live');
		flux.presence.receive = false;
		expect(a.present.getSnapshot()).toBeNull();
	});

	it('leaves out whom the visitor blocks', async () => {
		const name = freshRoom();
		const { flux } = as('ann');
		const b = as(`bob-${name}`).flux;
		const a = flux.room(name);
		await Promise.all([live(a), live(b.room(name))]);
		const id = (await b.open()).participant!.id;
		await until(() => a.present.getSnapshot()?.participants.length === 2);
		await flux.blocks.block(id);
		await until(() => names(a) === 'ann');
		await flux.blocks.unblock(id);
		await until(() => a.present.getSnapshot()!.participants.length === 2);
	});

	it('has the list again after the socket was away', async () => {
		const name = freshRoom();
		const { flux, net } = as('ann');
		const a = flux.room(name);
		const b = as('bob').flux;
		await Promise.all([live(a), live(b.room(name))]);
		await until(() => names(a) === 'ann,bob');
		net.refuseSockets = true;
		net.cut();
		await until(() => a.present.getSnapshot() === null);
		b.close();
		await live(as('cy').flux.room(name));
		net.refuseSockets = false;
		await until(() => names(a) === 'ann,cy');
	});

	it('reads it anew every 2 minutes while somebody listens, and only then', async () => {
		const name = freshRoom();
		const { flux, net } = as('ann');
		const a = flux.room(name);
		const b = as('bob').flux;
		await Promise.all([live(a), live(b.room(name))]);
		await until(() => names(a) === 'ann,bob');
		const id = (await b.open()).participant!.id;
		const reads = () => net.requests.filter((r) => r.endsWith('/presence')).length;
		// So that a real server has had the room for long enough to know it by itself, or asks; either is right.
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
		try {
			inject(net, { op: 'presence', board: t.target.circle, room: name, count: 2, left: [id] });
			expect(names(a)).toBe('ann');
			vi.advanceTimersByTime(119_000);
			const stop = a.present.subscribe(() => {});
			expect(reads()).toBe(0);
			vi.advanceTimersByTime(2_000);
			await vi.waitFor(() => expect(reads()).toBe(1));
			await vi.waitFor(() => expect(names(a)).toBe('ann,bob'));
			stop();
			vi.advanceTimersByTime(300_000);
			expect(reads()).toBe(1);
			// Whoever listens again is told soon, since it is old.
			a.present.subscribe(() => {})();
			const again = a.present.subscribe(() => {});
			vi.advanceTimersByTime(1);
			await vi.waitFor(() => expect(reads()).toBe(2));
			again();
		} finally {
			vi.useRealTimers();
		}
	});

	it('knows nobody in a room that is too full, until the list is given again', async () => {
		const { flux, net } = as('ann');
		const name = freshRoom();
		const a = flux.room(name);
		await live(a);
		await until(() => names(a) === 'ann');
		const say = (f: object) => inject(net, { op: 'presence', board: t.target.circle, room: name, ...f });
		say({ count: 201, truncated: true });
		expect(a.present.getSnapshot()).toEqual({ participants: [], count: 201, truncated: true });
		say({ count: 202, joined: [{ id: 'x', kind: 'user', name: 'x' }] });
		expect(a.present.getSnapshot()).toEqual({ participants: [], count: 202, truncated: true });
		say({ count: 180, present: [{ id: 'x', kind: 'user', name: 'x' }] });
		expect(a.present.getSnapshot()).toEqual({ participants: [{ id: 'x', kind: 'user', name: 'x' }], count: 180, truncated: false });
	});
});
