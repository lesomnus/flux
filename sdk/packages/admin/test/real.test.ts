// The administration API as the server has it, and what its changes do to the
// clients of visitors. `npm run test:real` runs it; the fake has no such API.
import { createFlux, type Flux, type FluxOptions, type Room } from '@lesomnus/flux';
import { createFluxAdmin, type FluxAdmin, type TenantAdmin } from '@lesomnus/flux-admin';
import { signUserToken } from '@lesomnus/flux-server';
import { freshRoom, startTarget, testKeys, type TestTarget, until } from '@lesomnus/flux-testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

let target: TestTarget;
let ann: FluxAdmin;
let moe: FluxAdmin;
let operator: FluxAdmin;
let people: TenantAdmin;
const open: Flux[] = [];
beforeAll(async () => {
	target = await startTarget();
	const { staff, url } = target;
	if (!staff) return;
	[ann, moe, operator] = [staff.admin, staff.moderator, staff.operator].map((token) => createFluxAdmin({ url, token })) as [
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

describe.skipIf(!process.env['FLUX_TEST_URL'])('the real server', () => {
	it('knows who calls, and what they may not', async () => {
		expect(await ann.me()).toEqual({ id: 'ann', operator: false, tenant: target.staff!.tenant, role: 'admin' });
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
		expect(await staff.messages().take(1)).toMatchObject([{ id: m.id, redacted: true, body: '', content: null }]);
		expect((await staff.events({ limit: 1 }).take(9)).map((e) => e.seq)).toEqual([1, 2]);
		expect((await staff.events({ limit: 1, before: Number.MAX_SAFE_INTEGER }).take(9)).map((e) => e.seq)).toEqual([2, 1]);
		const [entry] = await people.log({ limit: 1 }).take(1);
		expect(entry).toMatchObject({ action: 'redact', by: 'staff/moe', room: name, event: m.id, detail: { reason: 'was rude' } });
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
});
