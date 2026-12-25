import { highlight } from '@lesomnus/flux';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { describe, expect, it } from 'vitest';
import { setup } from './harness.ts';

const t = setup();
const client = () => t.client({ board: t.target.search });

describe('search', () => {
	it('finds pieces of words, in Korean too, and says where', async () => {
		const { flux } = client();
		const room = flux.room(freshRoom());
		await room.send('회의실의자를 옮겼어요');
		await room.send('Party at the meeting room');
		await room.send('😀 의자 meeting');
		const bodies = async (q: string) => (await room.search(q)).results.map((r) => r.event.body);
		// The server hears of a new board with its first message, and what is there then is found at once.
		await expect.poll(() => bodies('의자'), { timeout: 15_000 }).toHaveLength(2);
		expect(await bodies('의')).toEqual(['😀 의자 meeting', '회의실의자를 옮겼어요']);
		expect(await bodies('ART')).toEqual(['Party at the meeting room']);
		expect(await bodies('meeting 의자')).toEqual(['😀 의자 meeting']);
		expect(await bodies('"meeting room"')).toEqual(['Party at the meeting room']);
		expect(await bodies('"room meeting"')).toEqual([]);
		expect(await bodies('“meeting room”')).toEqual(['Party at the meeting room']);
		// One that is not closed goes to the end.
		expect(await bodies('"meeting ro')).toEqual(['Party at the meeting room']);
		expect(await bodies('"room meeting')).toEqual([]);

		const { results } = await flux.search('의자', { room: room.name, limit: 1 });
		expect(results[0]!.room).toBe(room.name);
		expect(highlight(results[0]!.event.body, results[0]!.matches)).toEqual([
			{ text: '😀 ', match: false },
			{ text: '의자', match: true },
			{ text: ' meeting', match: false },
		]);
	});

	it('goes over the whole board, page by page, and not to what was redacted', async () => {
		const { flux } = client();
		const word = `w${crypto.randomUUID().slice(0, 8)}`;
		const [a, b] = [flux.room(freshRoom()), flux.room(freshRoom())];
		await a.send(`one ${word}`);
		await b.send(`two ${word}`);
		const gone = await b.send(`three ${word}`);
		await a.send(`four ${word}`);
		await b.redact(gone);
		const found: string[] = [];
		let before: string | null = null;
		do {
			const page = await flux.search(word, { limit: 1, ...(before ? { before } : {}) });
			found.push(...page.results.map((r) => `${r.room === a.name ? 'a' : 'b'} ${r.event.body}`));
			before = page.next;
		} while (before);
		expect(found).toEqual([`a four ${word}`, `b two ${word}`, `a one ${word}`]);
	});

	it('refuses what it cannot do', async () => {
		const { flux } = client();
		for (const q of [' ', '"', '""', '“', '\u200b']) await expect(flux.search(q)).rejects.toMatchObject({ code: 'invalid', status: 400 });
		await expect(flux.search('x'.repeat(101))).rejects.toMatchObject({ code: 'too_large' });
		await expect(t.client().flux.search('x')).rejects.toMatchObject({ code: 'forbidden' });
		await flux.open();
		expect(flux.session.getSnapshot().board!.features.search).toBe(true);
	});

	it('follows somebody who types', async () => {
		const { flux } = client();
		const room = flux.room(freshRoom());
		for (let i = 0; i < 3; i++) await room.send(`needle ${i}`);
		await room.send('noodle');
		const list = flux.searchList({ room: room.name, limit: 2, delay: 20 });
		const ready = () => until(() => list.getSnapshot().status === 'ready');
		expect(list.getSnapshot()).toMatchObject({ status: 'idle', results: [], complete: true });
		for (const q of ['n', 'ne', 'nee', 'need ']) list.search(q);
		expect(list.getSnapshot()).toMatchObject({ status: 'loading', query: 'need' });
		await ready();
		expect(list.getSnapshot()).toMatchObject({ results: [{ event: { body: 'needle 2' } }, { event: { body: 'needle 1' } }], hasMore: true });
		await Promise.all([list.loadMore(), list.loadMore()]);
		while (list.getSnapshot().hasMore) await list.loadMore();
		expect(list.getSnapshot().results.map((r) => r.event.body)).toEqual(['needle 2', 'needle 1', 'needle 0']);
		if (t.target.fake) {
			expect(t.target.fake.requests.filter((r) => r.includes('/search?') && r.includes(encodeURIComponent(room.name)))).toHaveLength(2);
		}

		list.search('noo');
		expect(list.getSnapshot().results).toHaveLength(3); // until the answer is there
		await ready();
		expect(list.getSnapshot().results.map((r) => r.event.body)).toEqual(['noodle']);
		list.search('"'); // nothing to look for yet, and no failure
		await until(() => list.getSnapshot().status === 'idle');
		expect(list.getSnapshot()).toMatchObject({ query: '"', error: null, results: [], hasMore: false });
		list.search('y'.repeat(101));
		await until(() => list.getSnapshot().status === 'error');
		expect(list.getSnapshot()).toMatchObject({ error: { code: 'too_large' }, results: [] });
		list.clear();
		expect(list.getSnapshot()).toMatchObject({ status: 'idle', error: null, results: [] });
	});
});

it('cuts a text at its matches', () => {
	expect(highlight(null, [])).toEqual([]);
	expect(highlight('abc', [])).toEqual([{ text: 'abc', match: false }]);
	expect(highlight('abcdef', [[2, 4], [0, 1], [3, 5], [5, 99]])).toEqual([
		{ text: 'a', match: true },
		{ text: 'b', match: false },
		{ text: 'cd', match: true },
		{ text: 'e', match: true },
		{ text: 'f', match: true },
	]);
});
