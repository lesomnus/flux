import type { FluxEvent, Message, Room } from '@lesomnus/flux';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { describe, expect, it } from 'vitest';
import { setup } from './harness.ts';

const t = setup();
const rich = (more = {}) => t.client({ board: t.target.rich, ...more });
const last = (room: Room): Message | undefined => room.timeline.getSnapshot().messages.at(-1);
const live = async (room: Room) => {
	await room.subscribe().ready;
	return room;
};
const lunch = { body: 'Lunch?', poll: { options: ['noodles', 'rice', 'soup'] } };

describe('what a board takes', () => {
	it('is told with the session, and to a reader with the room', async () => {
		const { flux } = rich();
		const said = { format: 'markdown', images: true, previews: 3, polls: { create: true, vote: true }, reactions: null };
		expect((await flux.open()).board!.render).toEqual(said);
		const bare = rich({ publicRead: true });
		const room = bare.flux.room(freshRoom());
		expect((await room.info()).render).toEqual(said);
		expect(bare.net.requests.some((r) => r.includes('/v1/session'))).toBe(false);
		expect(room.state.getSnapshot()).toMatchObject({ canPoll: true, canVote: true, render: said });

		const plain = t.client().flux;
		expect((await plain.open()).board!.render).toEqual({ format: 'markdown', images: false, previews: 0, polls: null, reactions: null });
		await plain.room('x').info();
		expect(plain.room('x').state.getSnapshot()).toMatchObject({ canPoll: false, canVote: false });
	});

	it('is `content` at a server from before v0.1.0', async () => {
		const old = rich();
		const { flux } = rich({
			fetch: async (input: string | URL | Request, init?: RequestInit) => {
				const res = await old.net.fetch(input, init);
				const url = String(input);
				if (!res.ok || !/\/v1\/session$|\/rooms\/[^/]+$/.test(url)) return res;
				const body = await res.json();
				delete (body.board ?? body).render;
				return Response.json(body, { status: res.status });
			},
		});
		const said = { format: 'markdown', images: true, previews: 3, polls: { create: true, vote: true }, reactions: null };
		const { board } = await flux.open();
		expect(board!.render).toEqual(said);
		expect(board).not.toHaveProperty('content');
		expect((await flux.room(freshRoom()).info()).render).toEqual(said);
	});

	it('says that a reaction is none of those', async () => {
		const { flux } = t.client({ board: t.target.picky });
		const room = flux.room(freshRoom());
		const m = await room.send('hello');
		await room.react(m, '👍');
		await expect(room.react(m, '🍜')).rejects.toMatchObject({ code: 'invalid', reason: 'reaction_not_allowed' });
		await flux.emoji.load();
		expect(flux.emoji.getSnapshot().status).toBe('ready');
	});
});

describe('polls', () => {
	it('count along in a timeline and in lists, the same for who votes and who looks', async () => {
		const name = freshRoom();
		const [a, b] = [await live(rich().flux.room(name)), await live(rich().flux.room(name))];
		const list = b.list();
		list.subscribe(() => {});
		const poll = await a.send(lunch);
		await until(() => last(b)?.poll);
		await list.load();
		expect(last(b)).toMatchObject({ body: 'Lunch?', myVote: null, poll: { options: lunch.poll.options, votes: [0, 0, 0], voters: 0, closed: false, multiple: false } });

		await a.vote(poll, 0);
		await b.vote(poll, 1);
		for (const m of [() => last(a), () => last(b), () => list.getSnapshot().messages[0]]) await until(() => m()?.poll?.votes?.join() === '1,1,0');
		expect(last(a)!.myVote?.options).toEqual([0]);
		expect(last(b)!.myVote?.options).toEqual([1]);

		await a.vote(poll, 2);
		await until(() => last(b)?.poll?.votes?.join() === '0,1,1');
		expect(last(a)).toMatchObject({ myVote: { options: [2] }, poll: { votes: [0, 1, 1], voters: 2 } });
		await b.unvote(poll);
		expect(await b.unvote(poll)).toBeNull();
		await until(() => last(a)?.poll?.votes?.join() === '0,0,1');
		expect(last(b)!.myVote).toBeNull();

		await expect(b.closePoll(poll)).rejects.toMatchObject({ code: 'forbidden' });
		await a.closePoll(poll);
		expect(await a.closePoll(poll)).toBeNull();
		await until(() => last(b)?.poll?.closed && list.getSnapshot().messages[0]?.poll?.closed);
		await expect(b.vote(poll, 0)).rejects.toMatchObject({ code: 'forbidden' });
		await expect(a.edit(poll, { body: 'x' })).rejects.toMatchObject({ code: 'invalid' });
	});

	it('know what the visitor voted before, and votes of another tab', async () => {
		const name = freshRoom();
		const seed = crypto.randomUUID();
		const [one, two] = [rich({ seed }).flux.room(name), rich({ seed }).flux.room(name)];
		const poll = await one.send(lunch);
		await one.vote(poll, 1);
		await live(two);
		await until(() => last(two)?.myVote);
		expect(last(two)).toMatchObject({ myVote: { options: [1] }, poll: { votes: [0, 1, 0], voters: 1 } });
		// It is not told whose a vote is, so this tab still takes the old one for its own.
		await one.vote(poll, 0);
		await until(() => last(two)?.poll?.votes?.join() === '1,0,0');
		await two.vote(poll, 2);
		expect(last(two)).toMatchObject({ myVote: { options: [2] }, poll: { votes: [0, 0, 1], voters: 1 } });

		const page = await rich({ seed }).flux.room(name).messages();
		expect(page.messages[0]).toMatchObject({ myVote: { options: [2] }, poll: { votes: [0, 0, 1] } });
	});

	it('hide what may not be seen yet, and ask for it once for several votes', async () => {
		const name = freshRoom();
		const { flux, net } = rich();
		const a = await live(flux.room(name));
		const others = [rich(), rich(), rich()].map((c) => c.flux.room(name));
		const voted = await others[0]!.send({ ...lunch, poll: { ...lunch.poll, results: 'voted', multiple: true } });
		await until(() => last(a)?.poll);
		const asked = () => net.requests.filter((r) => r.includes('/poll')).length;
		const before = asked();
		await Promise.all(others.map((r) => r.vote(voted, [0, 1])));
		await until(() => last(a)?.poll?.voters === 3);
		expect(last(a)!.poll!.votes).toBeNull();
		await until(() => asked() > before, 'asking', 8_000);
		expect(asked() - before).toBe(1);

		await a.vote(voted, 1);
		await until(() => last(a)?.poll?.votes?.join() === '3,4,0');
		await a.unvote(voted);
		expect(last(a)!.poll!.votes).toBeNull();

		const closed = await others[0]!.send({ ...lunch, poll: { ...lunch.poll, results: 'closed' } });
		await a.vote(closed, 2);
		expect(last(a)).toMatchObject({ poll: { votes: null, voters: 1 }, myVote: { options: [2] } });
		await others[0]!.closePoll(closed);
		await until(() => last(a)?.poll?.votes?.join() === '0,0,1');
	}, 30_000);

	it('tell who voted when they are named', async () => {
		const a = rich({ name: 'Ann' }).flux.room(freshRoom());
		const named = await a.send({ ...lunch, poll: { ...lunch.poll, named: true } });
		await a.vote(named, 1);
		const { votes, next } = await a.votes(named);
		expect(votes).toMatchObject([{ participant: { name: 'Ann' }, options: [1] }]);
		expect(next).toBeNull();
		await expect(a.votes(await a.send(lunch))).rejects.toMatchObject({ code: 'forbidden' });
	});

	it('are for whom the board says', async () => {
		const { flux } = t.client({ board: t.target.picky });
		const room = flux.room(freshRoom());
		const poll = await room.send(lunch);
		await room.info();
		expect(room.state.getSnapshot()).toMatchObject({ canPoll: true, canVote: false });
		await expect(room.vote(poll, 0)).rejects.toMatchObject({ code: 'forbidden' });
		const user = t.client({ board: t.target.picky, userToken: t.target.userToken('ann') }).flux.room(room.name);
		await user.vote(poll, 0);
	});

	it('are asked for again when the results did not come', async (ctx) => {
		const { fake } = t.target;
		if (!fake) return ctx.skip('no server fails when told');
		const room = await live(rich().flux.room(freshRoom()));
		const poll = await room.send({ ...lunch, poll: { ...lunch.poll, results: 'closed' } });
		const other = rich().flux.room(room.name);
		await other.vote(poll, 0);
		await until(() => last(room)!.poll!.voters === 1);
		await room.closePoll(poll);
		await until(() => last(room)!.poll!.closed);
		fake.failRequests(1, 404, 'not_found');
		await until(() => last(room)!.poll!.votes?.join() === '1,0,0');
		const asked = fake.requests.length;
		await new Promise((r) => setTimeout(r, 100));
		expect(fake.requests.length).toBe(asked);
	});

	it('close by the clock, without an event', async () => {
		const { flux } = rich();
		const room = await live(flux.room(freshRoom()));
		const poll = await room.send({ ...lunch, poll: { ...lunch.poll, results: 'closed', closesIn: 10 } });
		await room.vote(poll, 0);
		expect(last(room)!.poll).toMatchObject({ closed: false, votes: null });
		await until(() => last(room)!.poll!.closed, 'the end', 15_000);
		await until(() => last(room)!.poll!.votes?.join() === '1,0,0');
	}, 30_000);
});

describe('previews', () => {
	it('replace each other', async () => {
		const { fake } = t.target;
		if (!fake) return; // the server asks the internet
		const name = freshRoom();
		const room = await live(rich().flux.room(name));
		const list = room.list();
		list.subscribe(() => {});
		await list.load();
		const m = await room.send('see https://example.com/a');
		fake.preview(t.target.rich, name, m.id, [{ url: 'https://example.com/a', title: 'A' }]);
		await until(() => last(room)?.previews.length === 1);
		expect(list.getSnapshot().messages[0]!.previews).toEqual([{ url: 'https://example.com/a', title: 'A' }]);
		fake.preview(t.target.rich, name, m.id, []);
		await until(() => last(room)?.previews.length === 0);

		fake.preview(t.target.rich, name, m.id, [{ url: 'https://example.com/a', title: 'B' }]);
		const late = await live(rich().flux.room(name));
		expect(last(late)!.previews[0]!.title).toBe('B');
		await room.redact(m);
		expect(last(room)!.previews).toEqual([]);
	});
});

describe('quiet and short-lived ones', () => {
	it('mention without telling, and end here before the server says so', async () => {
		const name = freshRoom();
		const { flux } = rich();
		const me = (await flux.open()).participant!;
		const told: string[] = [];
		flux.onMention((m) => told.push(m.event.body!));
		const room = await live(flux.room(name));
		const list = room.list();
		list.subscribe(() => {});
		await list.load();
		const other = rich().flux.room(name);
		await other.send({ body: 'psst', mentions: [me.id], silent: true });
		await other.send({ body: 'hey', mentions: [me.id] });
		await until(() => told.length > 0);
		expect(told).toEqual(['hey']);
		expect(room.timeline.getSnapshot().messages[0]).toMatchObject({ silent: true, mentions: [me.id] });

		const e: FluxEvent = await other.send({ body: 'soon gone', expiresIn: 10 });
		await until(() => last(room)?.body === 'soon gone');
		const left = Date.parse(e.expiresAt!) - Date.now();
		expect(left).toBeGreaterThan(5_000);
		await until(() => last(room)!.redacted && list.getSnapshot().messages[0]!.redacted, 'the end', 15_000);
		expect(last(room)).toMatchObject({ body: '', redacted: true });
		// One without a session goes by its own clock, which may be a second behind.
		await new Promise((r) => setTimeout(r, 1_500));
		expect((await rich().flux.room(name).messages()).messages[0]).toMatchObject({ body: '', redacted: true });
	}, 30_000);
});

it('shows who a message of the site is from', async () => {
	const { fake } = t.target;
	if (!fake) return; // packages/admin/test has it of the real one
	const name = freshRoom();
	const room = await live(rich().flux.room(name));
	fake.sayAs(t.target.rich, name, { id: 'bot', name: 'Bot', avatar: 'https://example.com/b.png' }, 'hi');
	await until(() => last(room));
	expect(last(room)!.sender).toEqual({ id: 'system:bot', kind: 'system', name: 'Bot', avatar: 'https://example.com/b.png' });
});

it('reads emoji', async () => {
	const { fake } = t.target;
	if (!fake) return; // packages/admin/test makes some
	fake.addEmoji(t.target.picky, 'party', Buffer.from('x'));
	const { flux } = t.client({ board: t.target.picky });
	await flux.emoji.load();
	expect(flux.emoji.getSnapshot().emoji).toMatchObject([{ name: 'party', shared: false }]);
	expect(flux.emoji.url(':party:')).toBe(flux.emoji.url('party'));
	expect(flux.emoji.url('nope')).toBeUndefined();
	const room = flux.room(freshRoom());
	expect(await room.react(await room.send('x'), ':party:')).toMatchObject({ key: ':party:' });
});
