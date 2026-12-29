// The administration API as the server has it, and what its changes do to the
// clients of visitors. `npm run test:real` runs it; the fake has no such API.
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createFlux, type Flux, type FluxOptions, type Room } from '@lesomnus/flux';
import { createFluxAdmin, type FluxAdmin, type TenantAdmin } from '@lesomnus/flux-admin';
import { signUserToken, verifyWebhook, type WebhookPayload } from '@lesomnus/flux-server';
import { FaultyNet, freshRoom, startTarget, testKeys, type TestTarget, until } from '@lesomnus/flux-testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

let target: TestTarget;
let ann: FluxAdmin;
let moe: FluxAdmin;
let operator: FluxAdmin;
/** An admin of `held` and of the boards that begin with `s` alone. */
let app: FluxAdmin;
let people: TenantAdmin;
const open: Flux[] = [];
beforeAll(async () => {
	target = await startTarget();
	const { staff, url } = target;
	if (!staff) return;
	[ann, moe, operator, app] = [staff.admin, staff.moderator, staff.operator, staff.limited].map((token) => createFluxAdmin({ url, token })) as [
		FluxAdmin,
		FluxAdmin,
		FluxAdmin,
		FluxAdmin,
	];
	people = ann.tenant(staff.tenant);
});
afterEach(() => {
	for (const f of open.splice(0)) f.close();
});
afterAll(() => target?.stop());

function visitor(o: Partial<FluxOptions> = {}): Flux {
	const flux = createFlux({
		url: target.url,
		board: target.chat,
		seed: crypto.randomUUID(),
		retryDelay: 20,
		socket: { minDelay: 20, maxDelay: 200 },
		...o,
	});
	open.push(flux);
	return flux;
}
const idOf = async (f: Flux) => (await f.open()).participant!.id;
const shown = (r: Room) => r.timeline.getSnapshot().messages.map((m) => m.body);
const inAnHour = () => new Date(Math.ceil(Date.now() / 1000) * 1000 + 3_600_000);

async function all<T>(lines: AsyncIterable<T>): Promise<T[]> {
	const out: T[] = [];
	for await (const line of lines) out.push(line);
	return out;
}

describe.skipIf(!process.env['FLUX_TEST_URL'])('the real server', () => {
	it('knows who calls, and what they may not', async () => {
		expect(await ann.me()).toEqual({ id: 'ann', operator: false, tenant: target.staff!.tenant, role: 'admin', boards: null });
		expect(await moe.me()).toMatchObject({ role: 'moderator' });
		expect(await operator.me()).toMatchObject({ operator: true, tenant: null });
		const nobody = createFluxAdmin({ url: target.url, token: 'nobody' });
		await expect(nobody.me()).rejects.toMatchObject({ code: 'unauthenticated', status: 401 });
		await expect(moe.board(target.chat).room('x').set({ write: 'writers' })).rejects.toMatchObject({ code: 'forbidden' });
		await expect(ann.stats()).rejects.toMatchObject({ code: 'forbidden' });
		await expect(ann.board('nope').rooms().page()).rejects.toMatchObject({ code: 'not_found' });
		await expect(ann.board(target.chat).room(freshRoom()).get()).rejects.toMatchObject({ code: 'not_found' });
	});

	it('has an announcement room, where the site says who writes', async () => {
		const name = freshRoom('news');
		const set = await ann.board(target.chat).room(name).set({ write: 'writers' });
		expect(set).toMatchObject({
			board: target.chat,
			room: name,
			write: 'writers',
			react: null,
			effective: { write: 'writers', react: 'anyone' },
			headSeq: 0,
			lastActivity: null,
		});
		const { kid, key } = testKeys.EdDSA;
		const editor = visitor({ userToken: () => signUserToken({ key, kid, alg: 'EdDSA', sub: 'editor', roles: ['writer'] }) });
		const news = await editor.room(name).send('news');

		const reader = visitor();
		const room = reader.room(name);
		expect(await room.info()).toMatchObject({ canWrite: false, canReact: true, closed: false });
		await expect(room.send('me too')).rejects.toMatchObject({ code: 'forbidden' });
		await room.react(news, '👍');

		// Staff can make a writer of anybody, in this room alone.
		const participant = await idOf(reader);
		const grant = await people.grant({ participant, role: 'writer', board: target.chat, room: name });
		expect(grant).toMatchObject({ participant, role: 'writer', room: name, createdBy: 'staff/ann' });
		expect(await people.grant({ participant, role: 'writer', board: target.chat, room: name })).toMatchObject({ id: grant.id });
		await room.send('me too');
		expect(await room.info()).toMatchObject({ canWrite: true });
		expect(await people.grants({ participant }).take(9)).toMatchObject([{ id: grant.id }]);
		await people.revoke(grant);
		await expect(room.send('again')).rejects.toMatchObject({ code: 'forbidden' });
	});

	it('tells those who are there when a room is closed, opened and deleted', async () => {
		const name = freshRoom();
		const room = visitor().room(name);
		await room.info();
		await room.subscribe().ready;
		for (let i = 0; i < 3; i++) await room.send(`old ${i}`);
		const staff = moe.board(target.chat).room(name);
		expect(await staff.close()).toMatchObject({ closed: true, events: 3 });
		await until(() => room.state.getSnapshot().closed);
		expect(room.state.getSnapshot().canWrite).toBe(false);
		await expect(room.send('x')).rejects.toMatchObject({ code: 'forbidden' });
		await staff.reopen();
		await until(() => room.state.getSnapshot().canWrite);

		await expect(staff.delete()).rejects.toMatchObject({ code: 'forbidden' });
		await ann.board(target.chat).room(name).delete();
		await until(() => shown(room).filter((b) => b !== 'x').length === 0);
		await visitor().room(name).send('new');
		await until(() => shown(room).includes('new'));
		expect(room.timeline.getSnapshot()).toMatchObject({ headSeq: 1, status: 'live' });
	});

	it('redacts, and shows readers no more than that staff did', async () => {
		const name = freshRoom();
		const room = visitor().room(name);
		await room.subscribe().ready;
		const m = await room.send('rude');
		const staff = moe.board(target.chat).room(name);
		const redaction = await staff.redact(m, { reason: 'was rude' });
		expect(redaction).toMatchObject({ type: 'm.redaction', target: m.id, sender: { id: 'staff', kind: 'staff', name: 'staff' } });
		await until(() => room.timeline.getSnapshot().messages[0]!.redacted);
		await expect(staff.redact(m.id)).rejects.toMatchObject({ code: 'already' });
		expect(await staff.messages().take(1)).toMatchObject([{ id: m.id, redacted: true, body: null, content: null }]);
		expect((await staff.events({ limit: 1 }).take(9)).map((e) => e.seq)).toEqual([1, 2]);
		expect((await staff.events({ limit: 1, before: Number.MAX_SAFE_INTEGER }).take(9)).map((e) => e.seq)).toEqual([2, 1]);
		const [entry] = await people.log({ limit: 1 }).take(1);
		expect(entry).toMatchObject({ action: 'redact', by: 'staff/moe', room: name, event: m.id, detail: { reason: 'was rude' } });
	});

	it('imports what was said elsewhere', async () => {
		const staff = ann.board(target.chat).room(freshRoom());
		const said = (ts: string, body: string, more = {}) => ({
			kind: 'event' as const,
			event: { id: crypto.randomUUID(), type: 'm.message', ts, sender: { kind: 'anon' as const, id: 'old:1', name: 'Grace' }, body, ...more },
		});
		const first = said('2020-01-01T00:00:00Z', 'first');
		const lines = [first, said('2020-01-02T00:00:00Z', 'a reply', { thread: first.event.id })];
		expect(await staff.import(lines)).toEqual({ imported: 2, duplicates: 0, dangling: 0, expiring: 0, headSeq: 2 });
		expect(await staff.import(lines)).toMatchObject({ imported: 0, duplicates: 2 });
		expect(await staff.messages().take(9)).toMatchObject([{ body: 'first', replyCount: 1, ts: '2020-01-01T00:00:00Z', sender: { name: 'Grace' } }]);
		await expect(staff.import([said('2019-01-01T00:00:00Z', 'before')])).rejects.toMatchObject({ code: 'already' });
		await expect(moe.board(target.chat).room(staff.name).import(lines)).rejects.toMatchObject({ code: 'forbidden' });
	});

	it('has history that a visitor looks into anywhere, however long it is, until the room is deleted', async () => {
		const name = freshRoom();
		const staff = ann.board(target.chat).room(name);
		const n = 20_000;
		for (let from = 0; from < n; from += 1_000) {
			await staff.import(
				Array.from({ length: 1_000 }, (_, i) => ({
					kind: 'event' as const,
					event: { id: crypto.randomUUID(), type: 'm.message', ts: new Date(Date.UTC(2020, 0, 1) + (from + i) * 1_000).toISOString(), sender: { kind: 'anon' as const, id: 'old:1', name: 'Grace' }, body: `m${from + i}` },
				})),
			);
		}
		const net = new FaultyNet();
		const flux = visitor({ fetch: net.fetch });
		const room = flux.room(name);
		const [m] = await room.log({ after: 99, limit: 1 });
		const was = net.requests.filter((r) => r.includes('view=log')).length;
		const w = room.around(m!);
		w.subscribe(() => {});
		await w.load();
		expect(net.requests.filter((r) => r.includes('view=log')).length - was).toBe(2);
		expect(w.getSnapshot()).toMatchObject({ status: 'ready', atStart: false, atEnd: false });
		expect(w.getSnapshot().messages.map((x) => x.body)).toEqual(Array.from({ length: 100 }, (_, i) => `m${i + 49}`));

		await staff.delete();
		await visitor().room(name).send('another life');
		await w.loadOlder();
		expect(w.getSnapshot()).toMatchObject({ status: 'gone', messages: [] });
		const again = visitor().room(name).around(m!);
		await again.load();
		expect(again.getSnapshot()).toMatchObject({ status: 'gone', messages: [] });
	});

	it('mutes, and the visitor hears until when', async () => {
		const flux = visitor();
		const room = flux.room(freshRoom());
		await room.info();
		await room.subscribe().ready;
		await room.send('hi');
		const participant = await idOf(flux);
		const till = inAnHour();
		const mute = await people.mute({ participant, board: target.chat, reason: 'loud', expiresAt: till });
		expect(mute).toMatchObject({ kind: 'mute', room: null, reason: 'loud' });
		expect(Date.parse(mute.expiresAt!)).toBe(till.getTime());
		const e = await room.send('hello?').catch((e: unknown) => e);
		expect(e).toMatchObject({ code: 'muted' });
		expect(Date.parse((e as { until: string }).until)).toBe(till.getTime());
		expect(room.state.getSnapshot()).toMatchObject({ canWrite: false, restriction: { code: 'muted' } });
		expect(await room.info()).toMatchObject({ canWrite: false, canReact: false });
		await people.unban(mute);
		await room.send('thanks');
		await until(() => room.state.getSnapshot().canWrite);
	});

	it('bans from a board, and the visitor reads on as nobody', async () => {
		const name = freshRoom();
		const flux = visitor();
		const room = flux.room(name);
		await room.subscribe().ready;
		const participant = await idOf(flux);
		await room.send('bad');
		const ban = await people.ban({ participant, board: target.chat, expiresAt: inAnHour() });
		await until(() => flux.session.getSnapshot().restriction);
		expect(flux.session.getSnapshot()).toMatchObject({ participant: null, restriction: { code: 'banned' } });
		await visitor().room(name).send('good');
		await until(() => shown(room).length === 2);

		expect(await people.bans({ participant }).take(9)).toMatchObject([{ id: ban.id, kind: 'ban' }]);
		expect(await people.participant(participant)).toMatchObject({
			participant: { id: participant, kind: 'anon', user: null },
			bans: [{ id: ban.id }],
			events: [{ board: target.chat, room: name, event: { body: 'bad' } }],
		});
		await people.unban(ban.id);
		expect((await flux.renew()).participant!.id).toBe(participant);
	});

	it('bans from a room, and the others go on', async () => {
		const [name, other] = [freshRoom(), freshRoom()];
		const flux = visitor();
		const [a, b] = [flux.room(name), flux.room(other)];
		await Promise.all([a.subscribe().ready, b.subscribe().ready]);
		await people.ban({ participant: await idOf(flux), board: target.chat, room: name });
		await until(() => a.timeline.getSnapshot().status === 'error');
		expect(a.state.getSnapshot().restriction).toEqual({ code: 'banned', until: null });
		await until(() => b.timeline.getSnapshot().status === 'live');
		await b.send('here still');
	});

	it('names a user the way the site does, before they come', async () => {
		const user = `u-${crypto.randomUUID()}`;
		const grant = await people.grant({ user, role: 'moderator', board: target.chat });
		expect(grant.name).toBeNull();
		expect(await people.participant(grant.participant)).toMatchObject({ participant: null, grants: [{ id: grant.id }] });
		const flux = visitor({ userToken: target.userToken(user, { name: user }) });
		expect((await flux.open()).participant).toMatchObject({ id: grant.participant, roles: ['moderator'] });
		await flux.room(freshRoom()).send('x');
		expect(await people.participants({ user }).take(9)).toMatchObject([{ id: grant.participant, user, name: user }]);
		expect(await people.participants({ name: user.toUpperCase() }).take(9)).toHaveLength(1);
	});

	it('lists rooms page by page, and says what they use', async () => {
		const prefix = `list-${crypto.randomUUID()}/`;
		const flux = visitor();
		for (const n of ['c', 'a', 'b']) await flux.room(prefix + n).send(n);
		const board = ann.board(target.chat);
		const names = async (order: 'name' | 'recent') => {
			const out: string[] = [];
			for await (const r of board.rooms({ prefix, order, limit: 1 })) out.push(r.room.slice(prefix.length));
			return out.join('');
		};
		expect(await names('name')).toBe('abc');
		expect(await names('recent')).toBe('bac');

		// Servers write down every 10 seconds what they counted for the day.
		const end = Date.now() + 14_000;
		let usage = await board.usage();
		while (usage.days.length === 0 && Date.now() < end) {
			await new Promise((r) => setTimeout(r, 500));
			usage = await board.usage();
		}
		expect(usage).toMatchObject({ board: target.chat, tenant: target.staff!.tenant });
		expect(usage.totals.rooms).toBeGreaterThanOrEqual(3);
		expect(usage.days.at(-1)!.active).toBeGreaterThan(0);
		expect((await people.usage()).boards.map((b) => b.board)).toContain(target.chat);
	});

	it('answers the operator', async () => {
		expect((await operator.tenants().take(9)).map((t) => t.tenant)).toContain(target.staff!.tenant);
		expect((await operator.usage({ from: new Date(), to: new Date() })).days.length).toBeLessThanOrEqual(1);
		const stats = await operator.stats();
		expect(stats.database.max).toBeGreaterThan(0);
		expect(typeof stats.uptimeSeconds).toBe('number');
	});

	it('has messages wait for staff', async () => {
		const name = freshRoom();
		const author = visitor({ board: target.held });
		const room = author.room(name);
		const reader = visitor({ board: target.held }).room(name);
		await room.subscribe().ready;
		await reader.subscribe().ready;
		const sent = [await room.send('one'), await room.send('two'), await room.send('three')];
		expect(sent.map((e) => [e.held, e.seq])).toEqual([[true, 0], [true, 0], [true, 0]]);
		const status = (r: Room) => r.timeline.getSnapshot().messages.map((m) => `${m.status} ${m.body}`);
		expect(status(room)).toEqual(['held one', 'held two', 'held three']);

		await room.redact(sent[2]!);
		const queue = await moe.tenant(target.staff!.tenant).held({ board: target.held, room: name }).take(9);
		expect(queue).toMatchObject([
			{ cause: 'policy', room: name, event: { id: sent[0]!.id, body: 'one', held: true } },
			{ event: { body: 'two' } },
		]);
		expect(await moe.tenant(target.staff!.tenant).approve(queue[0]!)).toMatchObject([{ id: queue[0]!.id, event: { seq: 1 } }]);
		const again = await moe.tenant(target.staff!.tenant).approve(queue[0]!.id);
		expect(again).toMatchObject([{ error: { code: 'not_found' } }]);
		await moe.tenant(target.staff!.tenant).reject([queue[1]!], { reason: 'no' });
		await until(() => status(reader).join() === 'sent one');
		await until(() => status(room).includes('sent one'));
		expect((await room.held()).map((m) => m.status)).toEqual(['rejected']);
		await until(() => status(room).length === 2);
		expect(status(room).sort()).toEqual(['rejected ', 'sent one']);
	});

	it('does not post what waits or was rejected when a page sends it again after the room holds nothing back', async () => {
		const names = { held: freshRoom(), rejected: freshRoom() };
		const tenant = moe.tenant(target.staff!.tenant);
		const kept = new Map<string, string>();
		const same = {
			board: target.held,
			seed: crypto.randomUUID(),
			storage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) },
		};
		const net = new FaultyNet();
		const first = visitor({ ...same, fetch: net.fetch, retryDelay: 600_000 });
		await first.open();
		net.onRequest = (method, url) => (method === 'POST' && url.endsWith('/events') ? 'after' : 'pass');
		const waiting = (room: string) => tenant.held({ board: target.held, room }).take(9);
		for (const room of Object.values(names)) {
			first.room(room).send('please').catch(() => {});
			await expect.poll(async () => (await waiting(room)).length).toBe(1);
		}
		await tenant.reject(await waiting(names.rejected));

		const next = visitor(same);
		for (const [status, name] of Object.entries(names)) {
			await ann.board(target.held).room(name).set({ moderation: 'none' });
			const room = next.room(name);
			await room.subscribe().ready;
			await until(() => !kept.get(`flux.outbox.${target.held}`)!.includes(JSON.stringify(name)));
			await until(() => room.timeline.getSnapshot().messages.map((m) => m.status).join() === status);
			expect(await room.log()).toEqual([]);
			expect(await waiting(name)).toHaveLength(status === 'held' ? 1 : 0);
		}
		await tenant.approve(await waiting(names.held));
		await expect.poll(async () => (await next.room(names.held).log()).map((e) => e.body)).toEqual(['please']);
	});

	it('refuses, masks and holds by a blocklist and the rules of a board', async () => {
		const board = moe.board(target.strict);
		const word = crypto.randomUUID().slice(0, 8);
		const added = [
			...(await board.addFilters(`no${word}`, 'reject')),
			...(await board.addFilters([`mask${word}`], 'mask')),
			...(await board.addFilters([`wait${word}`], 'hold')),
		];
		expect(added).toMatchObject([{ action: 'reject', createdBy: 'staff/moe' }, { action: 'mask' }, { action: 'hold' }]);
		expect((await board.filters()).map((f) => f.id)).toEqual(expect.arrayContaining(added.map((f) => f.id)));
		const room = visitor({ board: target.strict }).room(freshRoom());
		const why = (body: string) => room.send(body).then((e) => (e.held ? 'held' : e.body), (e) => e.reason);
		expect(await why(`it NO${word}`)).toBe('blocked_word');
		expect(await why(`it mask${word}!`)).toBe(`it ${'*'.repeat(12)}!`);
		expect(await why(`it wait${word}`)).toBe('held');
		expect(await why('see https://a.example')).toBe('held');
		expect(await why('https://a.example https://b.example https://c.example')).toBe('too_many_links');
		expect([await why('same'), await why('same'), await why('same')]).toEqual(['same', 'same', 'repeated']);
		expect(await room.info()).toMatchObject({ moderation: 'hold_links' });
		for (const f of added) await board.deleteFilter(f);
		expect(await why(`it no${word}`)).toBe(`it no${word}`);

		const name = freshRoom();
		const set = await ann.board(target.strict).room(name).set({ moderation: 'hold_all' });
		expect(set).toMatchObject({ moderation: 'hold_all', effective: { moderation: 'hold_all' } });
		expect(await visitor({ board: target.strict }).room(name).send('hi')).toMatchObject({ held: true });
	});

	it('hides what was reported, until staff look', async () => {
		const name = freshRoom();
		const author = visitor({ board: target.strict }).room(name);
		const [a, b, late] = [0, 1, 2].map(() => visitor({ board: target.strict }).room(name)) as [Room, Room, Room];
		const m = await author.send('edgy');
		await a.subscribe().ready;
		expect(await a.report(m, 'rude')).toBe(true);
		expect(await a.report(m)).toBe(false);
		await b.report(m);
		const seen = (r: Room) => r.timeline.getSnapshot().messages[0]!;
		await until(() => seen(a).hidden);
		expect(seen(a).body).toBe('');
		await late.subscribe().ready;
		expect(seen(late)).toMatchObject({ hidden: true, body: '' });
		expect((await author.messages()).messages).toMatchObject([{ hidden: true, body: 'edgy' }]);

		const [reported] = await moe.tenant(target.staff!.tenant).reports({ board: target.strict, room: name }).take(9);
		expect(reported).toMatchObject({ count: 2, event: { id: m.id, body: 'edgy', held: true } });
		expect(reported!.reports.map((r) => r.reason).sort()).toEqual(['', 'rude']);
		const staff = moe.board(target.strict).room(name);
		expect(await staff.dismiss(m)).toMatchObject({ type: 'm.release', target: m.id });
		await until(() => [a, late].every((r) => !seen(r).hidden && seen(r).body === 'edgy'));
		await expect(staff.dismiss(m)).rejects.toMatchObject({ code: 'already' });
	});

	it('has a credential of some boards see and change those alone', async () => {
		const tenant = target.staff!.tenant;
		expect(await app.me()).toEqual({ id: 'app', operator: false, tenant, role: 'admin', boards: ['held', 's*'] });

		// Nothing of the whole tenant, also where a board would narrow it down, and no other board.
		const T = app.tenant(tenant);
		const whole = [
			() => T.bans({ board: target.held }).page(),
			() => T.ban({ user: 'x', board: target.held }),
			() => T.held({ board: target.held }).page(),
			() => T.participants().page(),
			() => T.webhooks(),
			() => T.log().page(),
			() => T.purgeParticipant({ user: 'x' }, { board: target.held }),
		];
		for (const call of whole) await expect(call()).rejects.toMatchObject({ code: 'forbidden', status: 403 });
		for (const id of [target.chat, 'nope']) {
			const other = app.board(id);
			for (const call of [() => other.bans().page(), () => other.ban({ user: 'x' }), () => other.held().page(), () => other.rooms().page()]) {
				await expect(call()).rejects.toMatchObject({ code: 'not_found', status: 404 });
			}
		}

		// The same person on a board of theirs and on another, where a message waits, too.
		const name = freshRoom();
		await ann.board(target.chat).room(name).set({ moderation: 'hold_all' });
		const seed = crypto.randomUUID();
		const [here, there] = [visitor({ board: target.held, seed }), visitor({ seed })];
		const participant = await idOf(here);
		expect(await idOf(there)).toBe(participant);
		const board = app.board(target.held);
		await there.room(name).send('there');
		await expect(board.participant(participant)).rejects.toMatchObject({ code: 'not_found' });
		await here.room(name).send('here');

		const queue = await board.held({ participant }).take(9);
		expect(queue).toMatchObject([{ board: target.held, room: name, event: { body: 'here', held: true } }]);
		const [theirs] = await people.held({ board: target.chat, participant }).take(9);
		expect(await board.approve([theirs!, queue[0]!])).toMatchObject([
			{ id: theirs!.id, error: { code: 'not_found' } },
			{ id: queue[0]!.id, event: { seq: 1, body: 'here' } },
		]);
		expect(await board.reject(theirs!)).toMatchObject([{ error: { code: 'not_found' } }]);
		expect(await people.held({ board: target.chat, participant }).take(9)).toHaveLength(1);

		// A ban holds on that board alone; one that another made elsewhere is not to be seen or lifted.
		const elsewhere = await people.mute({ participant, board: target.chat, room: 'elsewhere' });
		const ban = await board.ban({ participant, reason: 'spam', expiresAt: inAnHour() });
		expect(ban).toMatchObject({ kind: 'ban', board: target.held, room: null, createdBy: 'staff/app' });
		await expect(here.room(name).send('again')).rejects.toMatchObject({ code: 'banned' });
		await there.room(name).send('still here');
		expect((await board.bans({ participant }).take(9)).map((b) => b.id)).toEqual([ban.id]);
		await expect(board.unban(elsewhere)).rejects.toMatchObject({ code: 'not_found' });
		const grant = await board.grant({ participant, role: 'writer', room: name });
		expect(grant).toMatchObject({ board: target.held, room: name });

		expect(await board.participant(participant)).toMatchObject({
			participant: { id: participant, kind: 'anon', firstSeen: null, lastSeen: null },
			bans: [{ id: ban.id }],
			grants: [{ id: grant.id }],
			events: [{ board: target.held, event: { body: 'here' } }],
		});
		expect((await people.participant(participant)).participant!.lastSeen).toBeTruthy();
		expect(await board.participantEvents(participant).take(9)).toMatchObject([{ board: target.held }]);
		await board.revoke(grant);
		await board.unban(ban);
		await people.unban(elsewhere);

		// Reports and search.
		const reported = await visitor({ board: target.strict }).room(name).send('edgy');
		await visitor({ board: target.strict }).room(name).report(reported, 'rude');
		expect(await app.board(target.strict).reports({ room: name }).take(9)).toMatchObject([{ count: 1, event: { id: reported.id } }]);
		const word = `w${crypto.randomUUID().slice(0, 8)}`;
		await visitor({ board: target.search }).room(name).send(`a ${word}`);
		expect(await app.board(target.search).search({ q: word, room: name }).take(9)).toMatchObject([{ board: target.search, event: { body: `a ${word}` } }]);
		await expect(board.search({ q: word }).page()).rejects.toMatchObject({ code: 'forbidden' });

		// Webhooks: that of the tenant hears of this board as well, and is none of theirs. Nobody listens at the address.
		const url = 'http://host.docker.internal:9/';
		const all = await people.addWebhook({ url, kinds: ['room.deleted'] });
		const own = await board.addWebhook({ url, kinds: ['room.deleted'] });
		try {
			expect(own).toMatchObject({ board: target.held, secret: expect.any(String) });
			expect((await board.webhooks()).map((w) => w.id)).toEqual([own.id]);
			const sent = await board.testWebhook(own);
			expect(sent).toMatchObject({ kind: 'webhook.test', board: target.held });
			expect((await board.deliveries(own).take(9)).map((d) => d.id)).toEqual([sent.id]);
			expect(await board.setWebhook(own, { disabled: true })).toMatchObject({ disabled: true });
			await expect(board.deliveries(all).page()).rejects.toMatchObject({ code: 'not_found' });
			await expect(board.deleteWebhook(all)).rejects.toMatchObject({ code: 'not_found' });
		} finally {
			await board.deleteWebhook(own);
			await people.deleteWebhook(all);
		}

		// Staff of the whole tenant may use the same calls, by their role.
		expect(await moe.board(target.held).bans({ participant }).take(9)).toEqual([]);
		await expect(moe.board(target.held).webhooks()).rejects.toMatchObject({ code: 'forbidden' });
	});

	it('sends webhooks that can be verified', async () => {
		const got: { headers: IncomingHttpHeaders; body: Buffer }[] = [];
		const receiver = createServer(async (req, res) => {
			const parts: Buffer[] = [];
			for await (const p of req) parts.push(p as Buffer);
			got.push({ headers: req.headers, body: Buffer.concat(parts) });
			res.end();
		});
		await new Promise<void>((ok) => receiver.listen(0, '0.0.0.0', ok));
		const url = `http://host.docker.internal:${(receiver.address() as AddressInfo).port}/`;
		const hook = await people.addWebhook({ url, board: target.chat, kinds: ['message.created'] });
		try {
			expect(hook.secret.length).toBeGreaterThanOrEqual(16);
			expect(await people.webhooks()).toMatchObject([{ id: hook.id, url, disabled: false }]);
			expect(await people.testWebhook(hook)).toMatchObject({ kind: 'webhook.test', state: 'delivered', status: 200 });
			const name = freshRoom();
			const sent = await visitor().room(name).send('한글');
			const mine = await until(() => got.find((g) => g.body.includes(sent.id)));
			expect(verifyWebhook({ secret: hook.secret, ...mine })).toBe(true);
			expect(verifyWebhook({ secret: `${hook.secret}x`, ...mine })).toBe(false);
			const payload = JSON.parse(mine.body.toString()) as WebhookPayload;
			expect(payload).toMatchObject({ kind: 'message.created', room: name, data: { event: { body: '한글' } } });
			expect(mine.headers['flux-delivery']).toBe(payload.id);
			expect((await people.deliveries(hook).take(200)).map((d) => d.id)).toContain(payload.id);
			expect(await people.setWebhook(hook, { disabled: true })).toMatchObject({ disabled: true });
		} finally {
			await people.deleteWebhook(hook);
			receiver.close();
		}
		expect(await people.webhooks()).toEqual([]);
	});

	it('pins for staff, and has a name for who did it', async () => {
		const name = freshRoom();
		const room = visitor().room(name);
		const m = await room.send('look here');
		await room.info();
		await room.subscribe().ready;
		const staff = moe.board(target.chat).room(name);
		await staff.close();
		expect(await staff.pin(m)).toMatchObject({ type: 'm.pin', target: m.id, sender: { kind: 'staff' } });
		await until(() => room.state.getSnapshot().pins.length === 1);
		expect((await staff.get()).pins).toMatchObject([{ id: m.id, body: 'look here' }]);
		await expect(staff.pin(m)).rejects.toMatchObject({ code: 'already' });
		await staff.unpin(m);
		await until(() => room.state.getSnapshot().pins.length === 0);
		const log = (await people.log({ limit: 200 }).page()).items.filter((l) => l.room === name);
		expect(log.map((l) => l.action)).toEqual(['unpin', 'pin', 'set_room']);
		expect(log[0]).toMatchObject({ by: 'staff/moe', byName: 'moe' });
		expect(await moe.board(target.chat).usage()).toMatchObject({ board: target.chat, tenant: 'sdk' });
	});

	it('posts as the site, closes polls and has emoji', async () => {
		const board = ann.board('rich');
		const name = freshRoom();
		const room = board.room(name);
		const id = crypto.randomUUID();
		const notice = { id, body: 'Lunch?', silent: true, as: { id: 'greeter', name: 'Greeter', avatar: 'https://example.com/a.png' }, poll: { options: ['yes', 'no'] } };
		await expect(moe.board('rich').room(name).post(notice)).rejects.toMatchObject({ code: 'forbidden' });
		const { event, duplicate } = await room.post(notice);
		expect(duplicate).toBe(false);
		expect(event).toMatchObject({ silent: true, sender: { id: 'system:greeter', kind: 'system', name: 'Greeter' }, poll: { options: ['yes', 'no'], closed: false } });
		expect((await room.post(notice)).duplicate).toBe(true);
		expect((await room.post({ body: 'gone soon', expiresIn: 600 })).event.expiresAt).toBeTruthy();

		const reader = visitor({ board: 'rich' }).room(name);
		await reader.vote(id, 0);
		expect(await moe.board('rich').room(name).closePoll(id)).toMatchObject({ type: 'm.poll_close', target: id });
		const seen = (await reader.messages()).messages.find((m) => m.id === id)!;
		expect(seen).toMatchObject({ silent: true, sender: { kind: 'system', avatar: 'https://example.com/a.png' }, poll: { closed: true, votes: [1, 0] } });
		expect(await moe.board('rich').room(name).removePreviews(id)).toMatchObject({ type: 'm.preview' });

		const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
		await expect(board.setEmoji('admin_party', new TextEncoder().encode('no image'))).rejects.toMatchObject({ code: 'invalid' });
		expect(await board.setEmoji('admin_party', png)).toMatchObject({ name: 'admin_party', type: 'image/png', width: 1 });
		await people.setEmoji('admin_all', new Blob([png]));
		expect((await board.emoji()).map((e) => e.name)).toEqual(expect.arrayContaining(['admin_all', 'admin_party']));
		const { emoji } = visitor({ board: 'rich' });
		await emoji.load();
		expect((await fetch(emoji.url('admin_party')!)).headers.get('content-type')).toBe('image/png');
		await board.deleteEmoji('admin_party');
		await people.deleteEmoji('admin_all');
		expect((await board.emoji()).filter((e) => e.name.startsWith('admin_'))).toEqual([]);
		const log = (await people.log().take(12)).map((l) => l.action);
		expect(log).toEqual(expect.arrayContaining(['post', 'close_poll', 'remove_previews', 'set_emoji', 'delete_emoji']));
	});

	it('tells of a mute, a role and a ban from a room, without a write', async () => {
		const [name, other] = [freshRoom(), freshRoom()];
		const flux = visitor();
		const [room, second] = [flux.room(name), flux.room(other)];
		await Promise.all([room.info(), second.info()]);
		await Promise.all([room.subscribe().ready, second.subscribe().ready]);
		const participant = await idOf(flux);
		const mute = await people.mute({ participant, board: target.chat, room: name });
		await until(() => room.state.getSnapshot().restriction);
		expect(room.state.getSnapshot()).toMatchObject({ canWrite: false, restriction: { code: 'muted', until: null } });
		expect(second.state.getSnapshot()).toMatchObject({ canWrite: true, restriction: null });
		await people.unban(mute);
		await until(() => room.state.getSnapshot().canWrite);
		await people.grant({ participant, role: 'moderator', board: target.chat });
		await until(() => room.state.getSnapshot().canPin && second.state.getSnapshot().canPin);

		const ban = await people.ban({ participant, board: target.chat, room: name });
		await until(() => room.timeline.getSnapshot().status === 'error');
		await until(() => second.timeline.getSnapshot().status === 'live');
		await second.send('here still');
		await people.unban(ban);
		await until(() => room.timeline.getSnapshot().status === 'live');
	});

	it('guards a board and a room, and changes both back', async () => {
		const board = ann.board(target.guarded);
		expect(await moe.board(target.guarded).guard()).toMatchObject({ set: [], guard: { newcomers: { anonymous: true, links: 'reject' }, flood: { writers: 2 }, challenge: { kind: 'none', hasSecret: false } } });
		await expect(moe.board(target.guarded).setGuard({ slowMode: 1 })).rejects.toMatchObject({ code: 'forbidden' });
		const { set, guard } = await board.setGuard({ slowMode: 20, newcomers: null, challenge: { kind: 'pow', difficulty: 8 }, hook: { url: 'https://example.com/check', timeoutMs: 100, onFailure: 'hold' } });
		expect(set).toEqual(expect.arrayContaining(['challenge', 'hook', 'slowMode']));
		expect(guard).toMatchObject({ slowMode: 20, hook: { url: 'https://example.com/check', timeoutMs: 100, onFailure: 'hold', hasSecret: true } });
		expect(guard.hook.secret).toBeTruthy();
		expect((await board.guard()).guard.hook.secret).toBeUndefined();
		expect((await people.log().take(5)).find((l) => l.action === 'set_guard')).toMatchObject({ board: target.guarded, detail: { slowMode: 20 } });
		await board.setGuard({ hook: null });

		// Everybody who comes now works for it.
		const flux = visitor({ board: target.guarded });
		await flux.open();
		expect(flux.proof.getSnapshot()).toMatchObject({ status: 'needed', kind: 'pow' });
		const room = flux.room(freshRoom());
		await room.info();
		await room.subscribe().ready;
		await room.send('hello');
		expect(room.wait.getSnapshot()).toBeGreaterThan(10);
		expect(await moe.board(target.guarded).room(room.name).set({ slowMode: 0 })).toMatchObject({ slowMode: 0, effective: { slowMode: 0 } });
		await until(() => room.state.getSnapshot().wait === null);
		expect(await board.setGuard({ slowMode: null, challenge: null, newcomers: null, flood: null })).toMatchObject({ set: [], guard: { slowMode: 0 } });
	});

	it('shadow bans somebody, who sees no difference, and purges them', async () => {
		const name = freshRoom();
		const [troll, other] = [visitor(), visitor()];
		const participant = await idOf(troll);
		await troll.room(name).send('before');
		const ban = await people.shadowBan({ participant, board: target.chat });
		expect(ban).toMatchObject({ kind: 'shadow', room: null });
		await expect.poll(async () => {
			await troll.room(name).send('unseen');
			return (await people.held({ cause: 'shadow', participant }).take(9)).length;
		}).toBeGreaterThan(0);
		expect((await troll.room(name).messages()).messages.map((m) => m.body)).toContain('unseen');
		expect((await other.room(name).messages()).messages.map((m) => m.body)).not.toContain('unseen');
		expect(troll.room(name).state.getSnapshot().restriction).toBeNull();
		expect((await people.bans({ kind: 'shadow', participant }).take(9)).map((b) => b.id)).toEqual([ban.id]);
		await people.unban(ban);

		const purged = await moe.tenant(target.staff!.tenant).purgeParticipant(participant, { board: target.chat, reason: 'spam', ban: { board: target.chat } });
		expect(purged.events).toBeGreaterThan(0);
		expect(purged.ban).toMatchObject({ kind: 'ban', participant });
		expect((await other.room(name).messages()).messages.every((m) => m.redacted)).toBe(true);
		const log = (await people.log().take(8)).map((l) => l.action);
		expect(log).toEqual(expect.arrayContaining(['purge', 'shadow', 'unshadow', 'ban']));
		await people.unban(purged.ban!);
	});

	it('says who is in a room, and closes it to the others', async () => {
		const name = freshRoom();
		const room = ann.board(target.chat).room(name);
		const flux = visitor({ userToken: target.userToken(`in-${name}`, { name: 'Ada' }) });
		const other = visitor().room(name);
		const id = await idOf(flux);
		await flux.room(name).send('for all');
		await other.subscribe().ready;

		expect(await room.setMembers({ add: [{ user: `in-${name}` }, { user: `new-${name}` }] })).toMatchObject({ added: expect.arrayContaining([id]), removed: [] });
		expect(await room.set({ access: 'members', title: 'Plans' })).toMatchObject({ access: 'members', title: 'Plans', history: 'all', direct: null, effective: { access: 'members' } });
		await until(() => other.timeline.getSnapshot().error?.code === 'not_member');
		expect(await flux.room(name).info()).toMatchObject({ access: 'members', title: 'Plans', role: 'member' });
		expect(await room.setMembers({ add: [id], role: 'owner' })).toEqual({ added: [], removed: [] });
		const members = await all(room.members({ limit: 1 }));
		expect(members).toHaveLength(2);
		expect(members.find((m) => m.id === id)).toMatchObject({ kind: 'user', name: 'Ada', role: 'owner' });
		await expect(moe.board(target.chat).room(name).setMembers({ remove: [id] })).rejects.toMatchObject({ code: 'forbidden' });
		const [entry] = await people.log().take(1);
		expect(entry).toMatchObject({ action: 'set_members', room: name, detail: { add: [id], role: 'owner' } });
	});

	it('says who has a room open, also who hides', async () => {
		const name = freshRoom();
		const enter = async (options: object) => {
			const flux = visitor({ board: target.circle, ...options });
			await flux.room(name).subscribe().ready;
			return flux;
		};
		const ada = await enter({ userToken: target.userToken(`in-${name}`, { name: 'Ada' }) });
		await enter({ userToken: target.userToken(`hid-${name}`, { name: 'Hal' }), presence: { show: false } });
		await enter({});
		await until(() => ada.room(name).presence.getSnapshot() === 3);
		expect(ada.room(name).present.getSnapshot()!.participants.map((p) => p.name)).toEqual(['Ada']);
		const here = await moe.board(target.circle).room(name).presence();
		expect(here).toMatchObject({ count: 3, truncated: false });
		expect(here.participants.map((p) => [p.kind, p.name.replace(/-.*/, ''), p.user, p.hidden, p.shadowed]).sort()).toEqual([
			['anon', 'anon', undefined, false, false],
			['user', 'Ada', `in-${name}`, false, false],
			['user', 'Hal', `hid-${name}`, true, false],
		]);
	});

	it('begins a conversation, and reads of it what was reported', async () => {
		const board = ann.board(target.closed);
		const users = ['a', 'b'].map((u) => `${u}-${crypto.randomUUID()}`);
		const { room: name, created, people: two } = await board.openDirect(users.map((user) => ({ user })));
		expect({ created, two: two.length }).toEqual({ created: true, two: 2 });
		const [a, b] = users.map((u) => visitor({ board: target.closed, userToken: target.userToken(u, { name: u }) }).room(name)) as [Room, Room];
		const m = await a.send('psst');
		await expect(board.room(name).set({ access: 'open' })).rejects.toMatchObject({ code: 'invalid' });
		expect(await board.room(name).get()).toMatchObject({ direct: 2, access: 'members', pins: [] });
		expect(await board.room(name).events().page()).toEqual({ items: [], next: null, onlyReported: true });
		await b.report(m, 'rude');
		expect(await board.room(name).messages().page()).toMatchObject({ onlyReported: true, items: [{ body: 'psst' }] });
		const actions = (await people.log().take(5)).filter((e) => e.room === name).map((e) => e.action);
		expect(actions).toEqual(expect.arrayContaining(['open_direct', 'read_direct']));

		const lines = await all(people.exportParticipant({ user: users[0]! }));
		expect(lines).toContainEqual(expect.objectContaining({ kind: 'member', room: name, participantId: two.find((p) => p.name === users[0])?.id ?? expect.any(String) }));
	});

	it('hands out, erases, and leaves nobody named', async () => {
		const name = freshRoom();
		const user = `gone-${name}`;
		const flux = visitor({ userToken: target.userToken(user, { name: 'Ada' }) });
		const m = await flux.room(name).send('my words');
		await flux.room(name).edit(m, { body: 'my better words' });
		const reader = visitor().room(name);
		await reader.subscribe().ready;

		const lines = await all(people.exportParticipant({ user }));
		expect(lines[0]).toMatchObject({ kind: 'export', participantId: await idOf(flux) });
		expect(lines).toContainEqual(expect.objectContaining({ kind: 'event', room: name, original: expect.objectContaining({ body: 'my words' }) }));
		expect(lines.at(-1)).toEqual({ kind: 'end', lines: lines.length - 1 });
		await expect(moe.tenant('sdk').exportParticipant({ user }).next()).rejects.toMatchObject({ code: 'forbidden' });

		expect((await people.eraseParticipant({ user })).events).toBeGreaterThan(0);
		await until(() => reader.timeline.getSnapshot().messages[0]!.redacted);
		expect(reader.timeline.getSnapshot().messages[0]!.sender).toMatchObject({ id: 'erased', kind: 'user' });
		expect((await reader.log()).filter((e) => e.type !== 'm.redaction')).toMatchObject([
			{ sender: { id: 'erased' }, body: null },
			{ sender: { id: 'erased' }, body: null },
		]);
	});

	it('exports a whole tenant, and purges it', async () => {
		const gone = operator.tenant('leaving');
		await visitor({ board: 'leaving' }).room('r').send('bye');
		const lines = await all(gone.export());
		expect(lines.map((l) => l.kind)).toEqual(expect.arrayContaining(['export', 'participant', 'room', 'event', 'end']));
		expect(await gone.purge('leaving')).toMatchObject({ rooms: 1, events: 1 });
		expect(await operator.board('leaving').rooms().take(9)).toEqual([]);
	});

	it('searches the boards of a tenant', async () => {
		const name = freshRoom();
		const flux = visitor({ board: target.search });
		const word = `의자${name.slice(-6)}`;
		await flux.room(name).send(`회의실${word}`);
		await visitor({ board: target.search }).room(name).send(word);
		const bodies = async (q: object) => (await all(moe.tenant('sdk').search({ q: word, limit: 1, ...q }))).map((r) => r.event.body);
		await expect.poll(() => bodies({}), { timeout: 15_000 }).toEqual([word, `회의실${word}`]);
		expect(await bodies({ board: target.search, room: name, participant: await idOf(flux) })).toEqual([`회의실${word}`]);
		const [first] = await moe.tenant('sdk').search({ q: word, board: target.search }).take(1);
		expect(first).toMatchObject({ board: target.search, room: name, matches: [[0, word.length]] });
		await expect(moe.tenant('sdk').search({ q: word, board: target.chat }).page()).rejects.toMatchObject({ code: 'forbidden' });
	});
});
