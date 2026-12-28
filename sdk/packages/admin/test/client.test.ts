// What goes over the wire and what comes of the answers. real.test.ts has the server.
import { type AdminOptions, createFluxAdmin, FluxAdminError, isFluxAdminError } from '@lesomnus/flux-admin';
import { describe, expect, it, vi } from 'vitest';

interface Asked {
	method: string;
	url: string;
	headers: Record<string, string>;
	body: unknown;
}

/** A client whose server gives these answers in turn, the last one for good. */
function client(answers: (Response | Error | object)[], options: Partial<AdminOptions> = {}) {
	const asked: Asked[] = [];
	const admin = createFluxAdmin({
		url: 'https://flux.example/',
		token: 'secret',
		fetch: async (input, init) => {
			asked.push({
				method: init!.method!,
				url: String(input).replace('https://flux.example/v1/admin', ''),
				headers: init!.headers as Record<string, string>,
				body: init!.body === undefined ? undefined : JSON.parse(String(init!.body)),
			});
			const a = answers.length > 1 ? answers.shift()! : answers[0]!;
			if (a instanceof Error) throw a;
			return a instanceof Response ? a.clone() : Response.json(a);
		},
		...options,
	});
	return { admin, asked };
}
const refusal = (status: number, code: string) => Response.json({ error: { code, message: 'no' } }, { status });

async function all<T>(lines: AsyncIterable<T>): Promise<T[]> {
	const out: T[] = [];
	for await (const line of lines) out.push(line);
	return out;
}

describe('calls', () => {
	it('go where the protocol says', async () => {
		const { admin, asked } = client([{ events: [], bans: [], grants: [], event: {}, filters: [], held: [], results: [], reports: [], webhooks: [], deliveries: [], members: [], emoji: [], set: [], done: true }]);
		const t = admin.tenant('acme');
		const b = admin.board('blog');
		const r = b.room('한글/방 ?');
		const at = `/boards/blog/rooms/${encodeURIComponent('한글/방 ?')}`;
		const T = '/tenants/acme';
		const calls: [() => Promise<unknown>, string, unknown?][] = [
			[() => admin.me(), 'GET /me'],
			[() => admin.tenants({ limit: 3 }).page(), 'GET /tenants?limit=3'],
			[() => admin.usage({ from: '2026-01-01', to: new Date('2026-01-31T23:00:00Z') }), 'GET /usage?from=2026-01-01&to=2026-01-31'],
			[() => admin.analytics({ from: '2026-01-01' }), 'GET /analytics?from=2026-01-01'],
			[() => admin.busiestTenants({ limit: 5 }), 'GET /analytics/tenants?limit=5'],
			[() => admin.stats(), 'GET /stats'],
			[() => b.rooms({ order: 'recent', prefix: 'p/', limit: 2, cursor: 'c' }).page(), 'GET /boards/blog/rooms?order=recent&prefix=p%2F&limit=2&cursor=c'],
			[() => b.usage(), 'GET /boards/blog/usage'],
			[() => b.analytics(), 'GET /boards/blog/analytics'],
			[() => b.busiestRooms(), 'GET /boards/blog/analytics/rooms'],
			[() => b.busiestWriters({ to: '2026-01-31' }), 'GET /boards/blog/analytics/writers?to=2026-01-31'],
			[() => r.get(), `GET ${at}`],
			[() => r.set({ write: 'writers', react: null }), `PATCH ${at}`, { write: 'writers', react: null }],
			[() => r.close(), `PATCH ${at}`, { closed: true }],
			[() => r.reopen(), `PATCH ${at}`, { closed: false }],
			[() => r.delete(), `DELETE ${at}`],
			[() => r.setMembers({ add: [{ user: 'ada' }, 'p_a'], role: 'owner' }), `POST ${at}/members`, { add: ['user:ada', 'p_a'], role: 'owner' }],
			[() => r.setMembers({ remove: ['p_a'] }), `POST ${at}/members`, { remove: ['p_a'] }],
			[() => r.messages({ order: 'top', thread: 'x' }).page(), `GET ${at}/events?order=top&thread=x&view=messages`],
			[() => r.events().page(), `GET ${at}/events?view=log&after=0&limit=50`],
			[() => r.events({ before: 9, limit: 500 }).page(), `GET ${at}/events?view=log&before=9&limit=200`],
			[() => r.presence(), `GET ${at}/presence`, undefined],
			[() => r.members({ limit: 5 }).page(), `GET ${at}/members?limit=5`],
			[() => r.setMembers({ add: ['user:42'], role: 'owner' }), `POST ${at}/members`, { add: ['user:42'], role: 'owner' }],
			[() => r.set({ access: 'members', history: 'since_join', title: 'Plans' }), `PATCH ${at}`, { access: 'members', history: 'since_join', title: 'Plans' }],
			[() => b.openDirect(['user:42', 'user:7']), 'POST /boards/blog/direct', { people: ['user:42', 'user:7'] }],
			[() => r.redact({ id: 'e1' }, { reason: 'rude' }), `POST ${at}/events/e1/redact`, { reason: 'rude' }],
			[() => t.grants({ user: 'ada', role: 'writer' }).page(), `GET ${T}/grants?user=ada&role=writer`],
			[() => t.grant({ user: 'ada', role: 'writer', board: 'blog' }), `POST ${T}/grants`, { user: 'ada', role: 'writer', board: 'blog' }],
			[() => t.revoke(7), `DELETE ${T}/grants/7`],
			[() => t.bans({ kind: 'mute' }).page(), `GET ${T}/bans?kind=mute`],
			[
				() => t.ban({ participant: 'p_a', board: 'blog', expiresAt: new Date(0) }),
				`POST ${T}/bans`,
				{ participant: 'p_a', board: 'blog', kind: 'ban', expires_at: '1970-01-01T00:00:00.000Z' },
			],
			[() => t.mute({ participant: 'p_a', reason: 'spam' }), `POST ${T}/bans`, { participant: 'p_a', kind: 'mute', reason: 'spam' }],
			[() => t.shadowBan({ participant: 'p_a', board: 'blog' }), `POST ${T}/bans`, { participant: 'p_a', board: 'blog', kind: 'shadow' }],
			[() => t.held({ cause: 'shadow' }).page(), `GET ${T}/held?cause=shadow`],
			[() => b.guard(), 'GET /boards/blog/guard'],
			[
				() => b.setGuard({ slowMode: 5, flood: null, hook: { url: 'https://x', timeoutMs: 300, onFailure: 'hold' } }),
				'PATCH /boards/blog/guard',
				{ slow_mode: 5, flood: null, hook: { url: 'https://x', timeout_ms: 300, on_failure: 'hold' } },
			],
			[() => r.set({ slowMode: null }), `PATCH ${at}`, { slow_mode: null }],
			[
				() => t.purgeParticipant('p_a', { board: 'blog', since: new Date(0), reason: 'spam', ban: { board: 'blog' } }),
				`POST ${T}/participants/p_a/purge`,
				{ board: 'blog', since: '1970-01-01T00:00:00.000Z', reason: 'spam', ban: { kind: 'ban', board: 'blog' } },
			],
			[() => t.unban(3), `DELETE ${T}/bans/3`],
			[() => t.participants({ name: 'an', kind: 'anon' }).page(), `GET ${T}/participants?name=an&kind=anon`],
			[() => t.participant('p_a'), `GET ${T}/participants/p_a`],
			[() => t.participantEvents('p_a').page(), `GET ${T}/participants/p_a/events`],
			[() => t.usage(), `GET ${T}/usage`],
			[() => t.analytics(), `GET ${T}/analytics`],
			[() => t.busiestRooms({ from: '2026-01-01', limit: 9 }), `GET ${T}/analytics/rooms?from=2026-01-01&limit=9`],
			[() => t.busiestWriters(), `GET ${T}/analytics/writers`],
			[() => t.log().page(), `GET ${T}/log`],
			[() => r.dismiss('e1'), `POST ${at}/events/e1/dismiss`, {}],
			[() => r.pin('e1'), `POST ${at}/events/e1/pin`],
			[() => r.unpin({ id: 'e1' }), `POST ${at}/events/e1/unpin`],
			[() => r.removePreviews('e1'), `POST ${at}/events/e1/remove_previews`],
			[() => r.closePoll({ id: 'e1' }), `POST ${at}/events/e1/close_poll`],
			[
				() => r.post({ id: 'x', body: 'Lunch?', replyTo: 'e1', poll: { options: ['a', 'b'], closesIn: 60 }, as: { name: 'Bot' } }),
				`POST ${at}/messages`,
				{ id: 'x', body: 'Lunch?', reply_to: 'e1', poll: { options: ['a', 'b'], closes_in: 60 }, as: { name: 'Bot' } },
			],
			[() => b.emoji(), 'GET /boards/blog/emoji'],
			[() => b.deleteEmoji('party'), 'DELETE /boards/blog/emoji/party'],
			[() => t.emoji(), `GET ${T}/emoji`],
			[() => t.deleteEmoji('party'), `DELETE ${T}/emoji/party`],
			[() => t.participantEvents({ user: 'a/b' }).page(), `GET ${T}/participants/user%3Aa%2Fb/events`],
			[() => t.search({ q: 'a b', board: 'b', user: '4' }).page(), `GET ${T}/search?q=a+b&board=b&user=4`],
			[() => b.filters(), 'GET /boards/blog/filters'],
			[() => b.addFilters('rude', 'mask'), 'POST /boards/blog/filters', { patterns: ['rude'], action: 'mask' }],
			[() => b.deleteFilter(5), 'DELETE /boards/blog/filters/5'],
			[() => t.held({ board: 'blog', user: 'ada' }).page(), `GET ${T}/held?board=blog&user=ada`],
			[() => t.approve([12, { id: 13 }]), `POST ${T}/held/approve`, { ids: [12, 13] }],
			[() => t.reject(12, { reason: 'spam' }), `POST ${T}/held/reject`, { ids: [12], reason: 'spam' }],
			[() => t.reports({ board: 'blog' }).page(), `GET ${T}/reports?board=blog`],
			[() => t.webhooks(), `GET ${T}/webhooks`],
			[() => t.addWebhook({ url: 'https://x', kinds: ['room.closed'] }), `POST ${T}/webhooks`, { url: 'https://x', kinds: ['room.closed'] }],
			[() => t.setWebhook(4, { disabled: false }), `PATCH ${T}/webhooks/4`, { disabled: false }],
			[() => t.deleteWebhook(4), `DELETE ${T}/webhooks/4`],
			[() => t.testWebhook(4), `POST ${T}/webhooks/4/test`],
			[() => t.deliveries(4, { limit: 2 }).page(), `GET ${T}/webhooks/4/deliveries?limit=2`],
		];
		for (const [call, want, body] of calls) {
			// What some answers lack here is not what is looked at.
			await call().catch((e: unknown) => {
				if (e instanceof FluxAdminError) throw e;
			});
			const got = asked.at(-1)!;
			expect(`${got.method} ${got.url}`).toBe(want);
			expect(got.body).toEqual(body);
			expect(got.headers['Authorization']).toBe('Bearer secret');
		}
		expect(asked).toHaveLength(calls.length);
	});

	it('are about one board the same way, without naming it again', async () => {
		const { admin, asked } = client([{ events: [], bans: [], grants: [], held: [], results: [], reports: [], webhooks: [], deliveries: [] }]);
		const b = admin.board('a/b');
		const B = '/boards/a%2Fb';
		const calls: [() => Promise<unknown>, string, unknown?][] = [
			[() => b.grants({ user: 'ada', role: 'writer' }).page(), `GET ${B}/grants?user=ada&role=writer`],
			[() => b.grant({ user: 'ada', role: 'writer', room: 'r' }), `POST ${B}/grants`, { user: 'ada', role: 'writer', room: 'r' }],
			[() => b.revoke(7), `DELETE ${B}/grants/7`],
			[() => b.bans().page(), `GET ${B}/bans`],
			[() => b.bans({ kind: 'mute', room: 'r' }).page(), `GET ${B}/bans?kind=mute&room=r`],
			[() => b.ban({ participant: 'p_a', expiresAt: new Date(0) }), `POST ${B}/bans`, { participant: 'p_a', kind: 'ban', expires_at: '1970-01-01T00:00:00.000Z' }],
			[() => b.mute({ user: 'ada', room: 'r', reason: 'spam' }), `POST ${B}/bans`, { user: 'ada', room: 'r', kind: 'mute', reason: 'spam' }],
			[() => b.shadowBan({ participant: 'p_a' }), `POST ${B}/bans`, { participant: 'p_a', kind: 'shadow' }],
			[() => b.unban(3), `DELETE ${B}/bans/3`],
			[() => b.participant({ user: '42' }), `GET ${B}/participants/user%3A42`],
			[() => b.participantEvents('p_a', { limit: 2 }).page(), `GET ${B}/participants/p_a/events?limit=2`],
			[() => b.search({ q: 'a b', room: 'r', user: '4' }).page(), `GET ${B}/search?q=a+b&room=r&user=4`],
			[() => b.held({ cause: 'shadow', room: 'r' }).page(), `GET ${B}/held?cause=shadow&room=r`],
			[() => b.approve([12, { id: 13 }]), `POST ${B}/held/approve`, { ids: [12, 13] }],
			[() => b.reject(12, { reason: 'spam' }), `POST ${B}/held/reject`, { ids: [12], reason: 'spam' }],
			[() => b.reports({ room: 'r' }).page(), `GET ${B}/reports?room=r`],
			[() => b.webhooks(), `GET ${B}/webhooks`],
			[() => b.addWebhook({ url: 'https://x', kinds: ['room.closed'] }), `POST ${B}/webhooks`, { url: 'https://x', kinds: ['room.closed'] }],
			[() => b.setWebhook(4, { disabled: false }), `PATCH ${B}/webhooks/4`, { disabled: false }],
			[() => b.deleteWebhook(4), `DELETE ${B}/webhooks/4`],
			[() => b.testWebhook(4), `POST ${B}/webhooks/4/test`],
			[() => b.deliveries(4, { limit: 2 }).page(), `GET ${B}/webhooks/4/deliveries?limit=2`],
		];
		for (const [call, want, body] of calls) {
			await call().catch((e: unknown) => {
				if (e instanceof FluxAdminError) throw e;
			});
			expect(`${asked.at(-1)!.method} ${asked.at(-1)!.url}`).toBe(want);
			expect(asked.at(-1)!.body).toEqual(body);
		}
		expect(asked).toHaveLength(calls.length);

		// Only the types are looked at, by `npm run typecheck`.
		void (() => {
			// @ts-expect-error the path has the board
			b.ban({ participant: 'p_a', board: 'blog' });
			// @ts-expect-error the path has the board
			b.held({ board: 'blog' });
			// @ts-expect-error a role of the tenant's calls needs one
			admin.tenant('t').grant({ user: 'ada', role: 'writer' });
			// @ts-expect-error nobody is named
			b.ban({ reason: 'spam' });
		});
	});

	it('name fields like the types do, and leave what sites and visitors wrote', async () => {
		const event = { id: 'e', edited_seq: 3, body: null, content: { my_key: 1 }, reactions: { a_b: 1 } };
		const { admin } = client([{ events: [{ board: 'b', room: 'r', event }] }]);
		const [placed] = await admin.tenant('t').participantEvents('p_a').take(1);
		expect(placed!.event).toEqual({ id: 'e', editedSeq: 3, held: false, files: [], body: null, content: { my_key: 1 }, reactions: { a_b: 1 } });
	});

	it('ask for the credential each time', async () => {
		const token = vi.fn(async () => `t${token.mock.calls.length}`);
		const { admin, asked } = client([{}], { token });
		await admin.me();
		await admin.me();
		expect(asked.map((a) => a.headers['Authorization'])).toEqual(['Bearer t1', 'Bearer t2']);
	});

	it('refuse names that would be another path', () => {
		const { admin } = client([{}]);
		for (const name of ['', '.', '..']) expect(() => admin.board('b').room(name)).toThrow(FluxAdminError);
		expect(() => createFluxAdmin({ url: 'flux.example', token: 'x' })).toThrow(FluxAdminError);
	});
});

describe('lists', () => {
	const three = () => [
		{ rooms: [{ room: 'a' }, { room: 'b' }], next: 'n1' },
		{ rooms: [{ room: 'c' }], next: 'n2' },
		{ rooms: [] },
	];

	it('are one page of a conversation of which staff read only what was reported', async () => {
		const { admin, asked } = client([{ events: [{ id: 'a', seq: 3 }, { id: 'b', seq: 4 }], only_reported: true }]);
		const room = admin.board('b').room('~dm-x');
		// The answer is the same whatever is asked for, so a walk that went on would never end.
		expect((await all(room.events({ limit: 2 }))).map((e) => e.seq)).toEqual([3, 4]);
		expect(await room.messages().page()).toMatchObject({ onlyReported: true, next: null });
		expect(asked).toHaveLength(2);
		const { admin: other } = client([{ events: [] }]);
		expect((await other.board('b').room('r').messages().page()).onlyReported).toBe(false);
	});

	it('are walked item by item, page by page, and only as far as asked', async () => {
		const all = client(three());
		const names: string[] = [];
		for await (const r of all.admin.board('b').rooms({ limit: 2 })) names.push(r.room);
		expect(names).toEqual(['a', 'b', 'c']);
		expect(all.asked.map((a) => a.url.split('?')[1])).toEqual(['limit=2', 'limit=2&cursor=n1', 'limit=2&cursor=n2']);

		const pages = client(three());
		const sizes: number[] = [];
		for await (const p of pages.admin.board('b').rooms().pages()) sizes.push(p.items.length);
		expect(sizes).toEqual([2, 1, 0]);

		const some = client(three());
		expect(await some.admin.board('b').rooms().take(2)).toHaveLength(2);
		expect(some.asked).toHaveLength(1);
		expect(await some.admin.board('b').rooms({ cursor: 'n1' }).page()).toEqual({ items: [{ room: 'c' }], next: 'n2' });
	});

	it('of the log end with a page that is not full', async () => {
		const { admin, asked } = client([
			{ events: [{ seq: 9 }, { seq: 7 }], head_seq: 9 },
			{ events: [{ seq: 4 }], head_seq: 9 },
		]);
		const seqs: number[] = [];
		for await (const e of admin.board('b').room('r').events({ before: 10, limit: 2 })) seqs.push(e.seq);
		expect(seqs).toEqual([9, 7, 4]);
		expect(asked.map((a) => /before=\d+/.exec(a.url)![0])).toEqual(['before=10', 'before=7']);
	});

	it('has one page of what staff may read of a conversation', async () => {
		const { admin, asked } = client([{ events: [{ seq: 7 }, { seq: 8 }], head_seq: 99, only_reported: true }]);
		const [page] = await all(admin.board('b').room('~dm').events({ limit: 2 }).pages());
		expect(page).toMatchObject({ onlyReported: true, next: null, items: [{ seq: 7 }, { seq: 8 }] });
		expect(asked).toHaveLength(1);
	});
});

it('says whether a search has seen everything', async () => {
	const { admin } = client([{ results: [], complete: false, next: 'c' }, { results: [], complete: true }]);
	const found = admin.tenant('t').search({ q: 'x' });
	expect(await found.page()).toEqual({ items: [], complete: false, next: 'c' });
	expect(await found.page()).toEqual({ items: [], complete: true, next: null });
});

describe('errors', () => {
	it('have the code of the protocol, or one made of the status', async () => {
		for (const [status, code] of [[400, 'invalid'], [401, 'unauthenticated'], [403, 'forbidden'], [404, 'not_found'], [409, 'already'], [413, 'too_large']] as const) {
			await expect(client([refusal(status, code)]).admin.me()).rejects.toMatchObject({ code, status, message: 'no', retryable: false });
			await expect(client([new Response('<p>', { status })]).admin.me()).rejects.toMatchObject({ code, status });
		}
		const e = await client([new Response('<p>', { status: 502 })], { retries: 0 }).admin.me().catch((e: unknown) => e);
		expect(isFluxAdminError(e, 'unavailable')).toBe(true);
		await expect(client([new Response('hi')], { retries: 0 }).admin.me()).rejects.toMatchObject({ code: 'unavailable' });
	});

	it('that may pass have a read made again, and a change not', async () => {
		const read = client([refusal(503, 'unavailable'), new TypeError('gone'), { id: 'ann' }]);
		expect(await read.admin.me()).toEqual({ id: 'ann' });
		expect(read.asked).toHaveLength(3);
		const change = client([new TypeError('gone')]);
		await expect(change.admin.board('b').room('r').close()).rejects.toMatchObject({ code: 'network', retryable: true });
		expect(change.asked).toHaveLength(1);
	});

	it('have a pass that ended replaced once, for changes too', async () => {
		let pass = 1;
		const token = vi.fn((refused?: string) => (refused === `p${pass}` ? `p${++pass}` : `p${pass}`));
		const { admin, asked } = client([refusal(401, 'unauthenticated'), {}], { token });
		await admin.board('b').room('r').close();
		expect(asked.map((x) => x.headers['Authorization'])).toEqual(['Bearer p1', 'Bearer p2']);
		const never = client([refusal(401, 'unauthenticated')], { token: () => `x${Math.random()}` });
		await expect(never.admin.me()).rejects.toMatchObject({ code: 'unauthenticated' });
		expect(never.asked).toHaveLength(2);
	});

	it('come of a signal that fired', async () => {
		const { admin, asked } = client([{}]);
		await expect(admin.me({ signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'aborted' });
		expect(asked).toHaveLength(0);
		const slow = client([{}], {
			fetch: (_, init) => new Promise((_, no) => init!.signal!.addEventListener('abort', () => no(new Error('x')))),
		});
		const abort = new AbortController();
		const call = slow.admin.me({ signal: abort.signal });
		setTimeout(() => abort.abort(), 10);
		await expect(call).rejects.toMatchObject({ code: 'aborted' });
	});
});

describe('personal data', () => {
	const lines = (...l: object[]) => new Response(l.map((x) => `${JSON.stringify(x)}\n`).join(''));
	const event = { kind: 'event', board: 'b', room: 'r', event: { id: 'e', reply_to: null, content: { my_key: 1 } }, original: { body: 'x', content: { my_key: 2 } } };

	it('is imported as lines, those of an export as they are', async () => {
		const sent: (BodyInit | null | undefined)[] = [];
		const answer = { imported: 1, duplicates: 0, dangling: 0, expiring: 0, head_seq: 1 };
		const { admin } = client([], {
			fetch: async (_, init) => {
				sent.push((init!.headers as Record<string, string>)['Content-Type'], init!.body);
				return Response.json(answer);
			},
		});
		const event = { id: 'e', type: 'm.message', ts: '2020-01-01T00:00:00Z', sender: { kind: 'user', user: '42' }, body: 'x', reply_to: 'f' } as const;
		const line = { kind: 'event', event } as const;
		const room = admin.board('b').room('r');
		expect(await room.import([line, line])).toMatchObject({ imported: 1, headSeq: 1 });
		await room.import('{"kind":"end"}\n');
		const type = 'application/x-ndjson';
		expect(sent).toEqual([type, `${JSON.stringify(line)}\n${JSON.stringify(line)}`, type, '{"kind":"end"}\n']);
	});

	it('sends the image of an emoji as it is', async () => {
		const sent: unknown[] = [];
		const admin = createFluxAdmin({
			url: 'https://flux.example.com',
			token: 'x',
			fetch: async (url, init) => {
				sent.push(init!.method, new URL(String(url)).pathname, init!.body);
				return Response.json({ name: 'party', created_at: 'now' });
			},
		});
		const image = new Uint8Array([1, 2, 3]);
		expect(await admin.tenant('t').setEmoji('party', image)).toEqual({ name: 'party', createdAt: 'now' });
		await admin.board('b').setEmoji('party', image);
		expect(sent).toEqual(['PUT', '/v1/admin/tenants/t/emoji/party', image, 'PUT', '/v1/admin/boards/b/emoji/party', image]);
	});

	it('is exported line by line, however it is cut up', async () => {
		const bytes = new TextEncoder().encode(
			`${JSON.stringify({ kind: 'export', participant_id: 'p_한글' })}\n${JSON.stringify(event)}\n${JSON.stringify({ kind: 'end', lines: 2 })}\n`,
		);
		const body = new ReadableStream({
			start(c) {
				for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
				c.close();
			},
		});
		const { admin, asked } = client([refusal(401, 'unauthenticated'), new Response(body)], { token: (old) => (old ? 'new' : 'old') });
		const got = await all(admin.tenant('t').exportParticipant({ user: '42' }));
		expect(asked.map((a) => `${a.method} ${a.url}`)).toEqual(Array(2).fill('POST /tenants/t/participants/user%3A42/export'));
		expect(got).toMatchObject([
			{ kind: 'export', participantId: 'p_한글' },
			{ kind: 'event', event: { replyTo: null, content: { my_key: 1 }, files: [] }, original: { content: { my_key: 2 } } },
			{ kind: 'end', lines: 2 },
		]);
	});

	it('is not taken for whole without its last line', async () => {
		const { admin } = client([lines({ kind: 'export' }, event)]);
		const got: string[] = [];
		const walk = async () => {
			for await (const line of admin.tenant('t').export()) got.push(line.kind);
		};
		await expect(walk()).rejects.toMatchObject({ code: 'unavailable' });
		expect(got).toEqual(['export', 'event']);
	});

	it('is had as the protocol has it, whole or not', async () => {
		const { admin, asked } = client([lines({ kind: 'export', participant_id: 'p' })]);
		const text = async (o?: { participant: string }) => new Blob(await all(admin.tenant('t').exportBytes(o))).text();
		expect(await text({ participant: 'p' })).toBe('{"kind":"export","participant_id":"p"}\n');
		await text();
		expect(asked.map((a) => a.url)).toEqual(['/tenants/t/participants/p/export', '/tenants/t/export']);
	});

	it('is erased, and a tenant purged, call by call until it is done', async () => {
		const erase = client([{ done: false, events: 5 }, { done: true, events: 2 }]);
		const steps: number[] = [];
		expect(await erase.admin.tenant('t').eraseParticipant('p_a', { onProgress: (v) => steps.push(v.events) })).toEqual({ events: 7 });
		expect(steps).toEqual([5, 7]);
		expect(erase.asked.map((a) => a.url)).toEqual(Array(2).fill('/tenants/t/participants/p_a/erase'));

		const purge = client([{ done: false, rooms: 1, events: 5, files: 9 }, { done: true, rooms: 2, events: 1, files: 3 }]);
		await expect(purge.admin.tenant('t').purge('u')).rejects.toMatchObject({ code: 'invalid' });
		expect(await purge.admin.tenant('t').purge('t')).toEqual({ rooms: 3, events: 6, files: 3 });
		expect(purge.asked).toMatchObject(Array(2).fill({ method: 'DELETE', url: '/tenants/t/data', body: { tenant: 't' } }));
	});
});
