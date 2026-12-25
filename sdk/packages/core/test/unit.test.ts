import { allows, createFlux, FluxError, isFluxError, uuidv7 } from '@lesomnus/flux';
import { describe, expect, it, vi } from 'vitest';
import { Derived } from '../src/store.ts';
import { TimelineState } from '../src/timeline-state.ts';
import { decodeEvent, type FluxEvent, type WireEvent } from '../src/types.ts';

let n = 0;
const ev = (seq: number, w: Partial<WireEvent>): FluxEvent =>
	decodeEvent({
		id: w.id ?? `e${++n}`,
		seq,
		type: 'm.message',
		ts: '2026-01-01T00:00:00Z',
		sender: { id: 'p_a', kind: 'anon', name: 'a' },
		...w,
	});

describe('uuidv7', () => {
	it('is canonical, version 7, and sorts in the order made', () => {
		const ids = Array.from({ length: 10_000 }, uuidv7);
		for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(new Set(ids).size).toBe(ids.length);
		expect([...ids].sort()).toEqual(ids);
	});
});

describe('allows', () => {
	it('mirrors the policy table', () => {
		const anon = { id: 'a', kind: 'anon', name: '' } as const;
		const user = { id: 'u', kind: 'user', name: '' } as const;
		const writer = { ...user, roles: ['writer'] };
		expect([null, anon, user, writer].map((p) => allows('anyone', p))).toEqual([false, true, true, true]);
		expect([null, anon, user, writer].map((p) => allows('users', p))).toEqual([false, false, true, true]);
		expect([null, anon, user, writer].map((p) => allows('writers', p))).toEqual([false, false, false, true]);
	});
});

describe('TimelineState', () => {
	const log = [
		ev(1, { id: 'm1', body: 'one' }),
		ev(2, { id: 'r1', type: 'm.reaction', target: 'm1', key: '+' }),
		ev(3, { id: 'm2', body: 'two', thread: 'm1' }),
		ev(4, { id: 'r2', type: 'm.reaction', target: 'm1', key: '+', sender: { id: 'p_b', kind: 'anon', name: '' } }),
		ev(5, { id: 'x1', type: 'm.edit', target: 'm1', body: 'uno' }),
		ev(6, { id: 'd1', type: 'm.redaction', target: 'r1' }),
		ev(7, { id: 'd2', type: 'm.redaction', target: 'm2' }),
	];
	const me = { id: 'p_b', kind: 'anon', name: '' } as const;

	it('gives the same messages whether the log came forwards or as pages of history', () => {
		const whole = new TimelineState();
		whole.add(log, 'end');
		const paged = new TimelineState();
		paged.add(log.slice(5), 'end');
		paged.add(log.slice(2, 5), 'start');
		paged.add(log.slice(0, 2), 'start');
		expect(paged.messages(me)).toEqual(whole.messages(me));

		const [m1, m2] = whole.messages(me);
		expect(m1).toMatchObject({
			body: 'uno',
			edited: true,
			reactions: { '+': 1 },
			myReactions: ['+'],
			replyCount: 1,
			score: 1,
		});
		expect(m2).toMatchObject({ body: '', redacted: true, thread: 'm1' });
	});

	it('does not count twice what the server applied to the target already', () => {
		const s = new TimelineState();
		s.add([{ ...log[0]!, body: 'uno', editedSeq: 5, reactions: { '+': 1 }, score: 1 }, ...log.slice(1)], 'end');
		expect(s.messages(me)[0]).toMatchObject({ body: 'uno', reactions: { '+': 1 }, score: 1 });
	});

	it('does not let an older edit cover a newer one', () => {
		const s = new TimelineState();
		s.add([ev(8, { type: 'm.edit', target: 'a', body: 'new' })], 'end');
		s.add([ev(6, { id: 'a', body: 'first' }), ev(7, { type: 'm.edit', target: 'a', body: 'old' })], 'start');
		expect(s.messages(null)[0]!.body).toBe('new');
	});

	it('keeps the objects of messages that did not change', () => {
		const s = new TimelineState();
		s.add(log.slice(0, 3), 'end');
		const [a1, a2] = s.messages(me);
		s.add([log[3]!], 'end');
		const [b1, b2] = s.messages(me);
		expect(b1).not.toBe(a1);
		expect(b2).toBe(a2);
	});
});

describe('Derived', () => {
	it('gives the same snapshot until told, and tells once per burst', async () => {
		const compute = vi.fn(() => ({}));
		const s = new Derived(compute);
		const heard = vi.fn();
		s.subscribe(heard);
		const a = s.getSnapshot();
		expect(s.getSnapshot()).toBe(a);
		for (let i = 0; i < 100; i++) s.invalidate();
		await new Promise((r) => setTimeout(r, 40));
		expect(heard).toHaveBeenCalledTimes(1);
		expect(s.getSnapshot()).not.toBe(a);
		expect(compute).toHaveBeenCalledTimes(2);
	});
});

describe('errors', () => {
	const failing = (status: number, body: string, headers: Record<string, string> = {}) =>
		createFlux({
			url: 'http://x',
			board: 'b',
			seed: 's',
			retryDelay: 1,
			fetch: async () => new Response(body, { status, headers }),
		});

	it('maps codes of the protocol', async () => {
		const codes = {
			invalid: 400,
			unauthenticated: 401,
			forbidden: 403,
			not_found: 404,
			already: 409,
			too_large: 413,
			rate_limited: 429,
			unavailable: 503,
		};
		for (const [code, status] of Object.entries(codes)) {
			const e = await failing(status, JSON.stringify({ error: { code, message: 'm' } }))
				.open()
				.catch((e: unknown) => e);
			expect(e).toBeInstanceOf(FluxError);
			expect(e).toMatchObject({ code, status, message: 'm' });
		}
	});

	it('makes a code of the status when a proxy answered', async () => {
		const e = await failing(502, '<html>').open().catch((e: unknown) => e);
		expect(isFluxError(e, 'unavailable')).toBe(true);
		expect((e as FluxError).retryable).toBe(true);
	});

	it('refuses a url that is not http', () => {
		expect(() => createFlux({ url: 'flux.example.com', board: 'b' })).toThrow(FluxError);
	});
});
