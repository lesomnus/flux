// What relates to a message, and who reacted to it, against whichever server there is.
import { freshRoom, until } from '@lesomnus/flux-testing';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { setup } from './harness.ts';

const t = setup();
const people = (n: number, board = t.target.chat) => Array.from({ length: n }, () => t.client({ board }).flux);
const missing = { code: 'not_found' };

describe('relations', () => {
	it('are what targets a message and still holds, page by page', async () => {
		const name = freshRoom();
		const [ann, bob] = people(2);
		const room = ann!.room(name);
		const m = await room.send('hello');
		await room.react(m, '👍');
		await bob!.room(name).react(m, '👍');
		await bob!.room(name).react(m, '🎉');
		await room.edit(m, { body: 'hello there' });
		await room.sendEvent({ type: 'shop.receipt', target: m.id });
		await room.send({ body: 'a reply', thread: m.id, replyTo: m.id });
		await room.pin(m).catch(() => {}); // as far as one may

		const all = await room.relations(m);
		expect(all.events.map((e) => [e.type, e.key])).toEqual([['shop.receipt', null], ['m.edit', null], ['m.reaction', '🎉'], ['m.reaction', '👍'], ['m.reaction', '👍']]);
		expect(all.next).toBeNull();
		expect(all.events[1]).toMatchObject({ body: 'hello there', target: m.id });
		expect((await room.relations(m.id, { type: 'm.edit' })).events).toHaveLength(1);

		const ids: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await room.relations(m, { limit: 2, ...(cursor ? { cursor } : {}) });
			expect(page.events.length).toBeLessThanOrEqual(2);
			ids.push(...page.events.map((e) => e.id));
			cursor = page.next ?? undefined;
		} while (cursor);
		expect(ids).toEqual(all.events.map((e) => e.id));

		await expect(room.relations(m, { type: 'm.vote' })).rejects.toMatchObject({ code: 'invalid' });
		await expect(room.relations(randomUUID())).rejects.toMatchObject(missing);
		await expect(ann!.room(freshRoom()).relations(m)).rejects.toMatchObject(missing);
		await room.redact(m);
		await expect(room.relations(m)).rejects.toMatchObject(missing);
	});

	it('do not say who voted', async () => {
		const name = freshRoom();
		const [ann, bob] = people(2, t.target.rich);
		const room = ann!.room(name);
		const m = await room.send({ body: 'Shall we?', poll: { options: ['yes', 'no'] } });
		await bob!.room(name).vote(m, 0);
		await bob!.room(name).react(m, '👍');
		expect((await room.relations(m)).events.map((e) => e.type)).toEqual(['m.reaction']);
	});
});

describe('who reacted', () => {
	it('is named, the newest first, and not once it was taken back', async () => {
		const name = freshRoom();
		const [ann, bob] = people(2);
		const room = ann!.room(name);
		const m = await room.send('hello');
		await room.react(m, '👍');
		await bob!.room(name).react(m, '👍');
		await bob!.room(name).react(m, '🎉');
		const [a, b] = [ann!, bob!].map((f) => f.session.getSnapshot().participant!.id);
		const who = async (key?: string) => (await room.reactors(m, key)).reactors.map((r) => [r.participant.id, r.key]);
		expect(await who()).toEqual([[b, '🎉'], [b, '👍'], [a, '👍']]);
		expect(await who('👍')).toEqual([[b, '👍'], [a, '👍']]);
		const first = await room.reactors(m, '👍', { limit: 1 });
		expect(first.reactors[0]!.at).toMatch(/^\d{4}-/);
		expect((await room.reactors(m, '👍', { cursor: first.next! })).reactors.map((r) => r.participant.id)).toEqual([a]);
		await bob!.room(name).unreact(m, '👍');
		expect(await who('👍')).toEqual([[a, '👍']]);
		expect(await who('❤️')).toEqual([]);
	});

	it('stays up to date in a list while the room is live', async () => {
		const name = freshRoom();
		const [ann, bob] = people(2);
		const room = ann!.room(name);
		const m = await room.send('hello');
		await room.react(m, '👍');
		await room.subscribe().ready;
		const list = room.reactorList(m, { key: '👍' });
		list.subscribe(() => {});
		expect(list.getSnapshot()).toMatchObject({ status: 'idle', reactors: [] });
		await list.load();
		expect(list.getSnapshot()).toMatchObject({ status: 'ready', hasMore: false });
		expect(list.getSnapshot().reactors).toHaveLength(1);
		await bob!.room(name).react(m, '🎉');
		await bob!.room(name).react(m, '👍');
		await until(() => list.getSnapshot().reactors.length === 2);
		expect(list.getSnapshot().reactors[0]).toMatchObject({ key: '👍', participant: { id: bob!.session.getSnapshot().participant!.id } });
		await bob!.room(name).unreact(m, '👍');
		await until(() => list.getSnapshot().reactors.length === 1);
		await room.redact(m);
		await until(() => list.getSnapshot().reactors.length === 0);
	});

	it('leaves out whom the visitor blocks, and names users by the site\'s id', async () => {
		const name = freshRoom();
		const person = (who: string) => {
			const sub = `${who}-${randomUUID()}`;
			return { sub, flux: t.client({ board: t.target.circle, userToken: t.target.userToken(sub, { name: who }) }).flux };
		};
		const [ann, bob, eve] = [person('Ann'), person('Bob'), person('Eve')];
		const m = await ann.flux.room(name).send('hello');
		await bob.flux.room(name).react(m, '👍');
		await eve.flux.room(name).react(m, '👍');
		const room = ann.flux.room(name);
		expect((await room.reactors(m)).reactors.map((r) => r.participant)).toMatchObject([{ name: 'Eve', user: eve.sub }, { name: 'Bob', user: bob.sub }]);
		await ann.flux.blocks.block({ user: eve.sub });
		expect((await room.reactors(m)).reactors.map((r) => r.participant.name)).toEqual(['Bob']);
		// The log has them, and so has this.
		expect((await room.relations(m)).events).toHaveLength(2);
		expect((await room.messages()).messages[0]!.reactions).toEqual({ '👍': 2 });
	});

	it('is of a room for those who may read it', async () => {
		const [ann, eve] = [0, 1].map((i) => t.client({ board: t.target.circle, userToken: t.target.userToken(`${i}-${randomUUID()}`, { name: 'x' }) }).flux);
		const room = await ann!.createRoom({ title: 'Us' });
		const m = await room.send('hello');
		await room.react(m, '👍');
		expect((await room.reactors(m)).reactors).toHaveLength(1);
		await expect(eve!.room(room.name).reactors(m)).rejects.toMatchObject({ code: 'not_member' });
	});
});
