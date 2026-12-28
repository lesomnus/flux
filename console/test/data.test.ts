import { create } from '@bufbuild/protobuf';
import { gzipSync } from 'node:zlib';
import { Code, ConnectError } from '@connectrpc/connect';
import { FluxAdminError, type Imported } from '@lesomnus/flux-admin';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BoardSchema, Pinners, Preset, Who } from '../gen/app/board_pb.js';
import { settingsOf } from '../src/pages/changes.tsx';
import { covers, everything } from '../src/api/control.ts';
import { csv, isWhole, keep } from '../src/api/export.ts';
import { BadLine, importRoom, look } from '../src/api/import.ts';
import { failure } from '../src/api/failure.ts';
import { bytes, uuid } from '../src/api/ids.ts';
import { messageServer } from '../src/api/messages.ts';
import { passes } from '../src/api/pass.ts';
import { draftOf, mistakes, newDraft, toAdd, toUpdate } from '../src/draft.ts';
import { ago, compact, duration, size } from '../src/format.ts';
import { aliasOf } from '../src/pages/guide.tsx';
import { marked } from '../src/pages/rooms.tsx';
import { filled, lastDays } from '../src/pages/usage.tsx';
import { ceiling, stepOf } from '../src/ui/chart.tsx';

describe('ids', () => {
	it('go both ways', () => {
		const id = '00000000-0000-8000-8007-0000000000ff';
		expect(uuid(bytes(id) as Uint8Array)).toBe(id);
		expect(bytes('blog')).toBeUndefined();
	});
});

describe('covers', () => {
	// payday's frame.Covers, whose cases these are.
	it.each([
		['/flux.BoardService/List', '/flux.BoardService/List', true],
		['/flux.BoardService/*', '/flux.BoardService/List', true],
		['/flux.*/*', '/flux.Permission/Moderate', true],
		['/*.*/*', '/flux.BoardService/Add', true],
		['/flux.*/Get', '/flux.BoardService/List', false],
		['/roster.*/*', '/flux.BoardService/List', false],
		['/flux.Board*/*', '/flux.BoardService/List', false],
		['*', '/flux.BoardService/List', false],
	])('%s of %s: %s', (held, want, is) => expect(covers(held, want)).toBe(is));
});

describe('passes', () => {
	it('asks once, renews before the end, and drops one that was refused', async () => {
		let now = 0;
		let n = 0;
		const ask = vi.fn(async () => ({ pass: `p${++n}`, expires: now + 300_000 }));
		const t = passes(ask, () => now);
		expect(await Promise.all([t(), t()])).toEqual(['p1', 'p1']);
		now = 200_000;
		expect(await t()).toBe('p1');
		now = 260_000;
		expect(await t()).toBe('p2');
		expect(await t('p1')).toBe('p2');
		expect(await t('p2')).toBe('p3');
		expect(ask).toHaveBeenCalledTimes(3);
	});
	it('asks again after a failure', async () => {
		const ask = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue({ pass: 'p', expires: Number.MAX_SAFE_INTEGER });
		const t = passes(ask);
		await expect(t()).rejects.toThrow('down');
		expect(await t()).toBe('p');
	});
});

describe('what the message server refuses', () => {
	const of = (send: typeof globalThis.fetch) =>
		messageServer('https://msg.test', 'pass', send)
			.tenant('t')
			.unban(1)
			.then(() => undefined, failure);

	it('is told by its code, whoever answered', async () => {
		expect(await of(async () => new Response(null, { status: 204 }))).toBeUndefined();
		expect(await of(async () => Response.json({ error: { code: 'forbidden', message: 'admins' } }, { status: 403 }))).toMatchObject({ code: 'forbidden', message: 'admins', server: true });
		expect(await of(async () => new Response('<h1>proxy</h1>', { status: 502 }))).toMatchObject({ code: 'http_502', server: false });
	});
	it('names the server that did not answer', async () => {
		const e = await of(async () => {
			throw new TypeError('Failed to fetch');
		});
		expect(e).toMatchObject({ code: 'network', server: false });
		expect(e?.message).toContain('https://msg.test');
	});
});

describe('an export', () => {
	const parts = async function* (texts: string[], fails = false) {
		for (const v of texts) yield new TextEncoder().encode(v);
		if (fails) throw new Error('gone');
	};
	it('is kept as it came, up to where it broke off', async () => {
		const sizes: number[] = [];
		const all = await keep(parts(['{"kind":"export"}\n{"kind"', ':"end"}\n']), (n) => sizes.push(n));
		expect([await all.file.text(), all.whole, sizes]).toEqual(['{"kind":"export"}\n{"kind":"end"}\n', true, [25, 33]]);
		const some = await keep(parts(['{"kind":"export"}\n'], true), () => {});
		expect([await some.file.text(), some.whole]).toEqual(['{"kind":"export"}\n', false]);
		await expect(keep(parts([], true), () => {})).rejects.toThrow('gone');
	});
});

it('names what a Connect call was refused with', () => {
	expect(failure(new ConnectError('taken', Code.AlreadyExists))).toMatchObject({ code: 'already_exists', message: 'taken' });
	expect(failure(new ConnectError('x', Code.Unknown, undefined, undefined, new TypeError('Failed to fetch')))).toMatchObject({ code: 'network' });
});

it('reads every page, up to a number', async () => {
	const page = vi.fn(async (after: string) => ({ items: Array(400).fill(0), next: after === 'aa' ? '' : `${after}a` }));
	expect(await everything(page)).toMatchObject({ items: { length: 1200 }, more: false });
	const endless = await everything(async () => ({ items: Array(600).fill(0), next: 'x' }));
	expect(endless).toMatchObject({ items: { length: 1200 }, more: true });
});

describe('a board as a form', () => {
	const board = create(BoardSchema, {
		id: new Uint8Array(16),
		alias: 'blog',
		preset: Preset.CHAT,
		write: Who.ANYONE,
		publicRead: true,
		origins: { items: ['https://a.example'] },
		retention: { maxAgeSeconds: 7200, maxBytes: 5n * 2n ** 20n },
		features: { typing: true, presence: false },
	});

	it('shows numbers in the largest unit that fits', () => {
		expect(draftOf(board)).toMatchObject({ age: '2', ageUnit: 'hours', bytes: '5', bytesUnit: 'MiB', events: '' });
	});
	it('sends what changed and nothing else', () => {
		const d = draftOf(board);
		expect(toUpdate(board, d)).toBeUndefined();
		expect(toUpdate(board, { ...d, age: '120', ageUnit: 'minutes' })).toBeUndefined();
		const v = toUpdate(board, { ...d, publicRead: false, bytes: '', origins: '' });
		expect(Object.keys(v ?? {}).sort()).toEqual(['dateUpdated', 'origins', 'publicRead', 'ref', 'retention']);
		expect(v).toMatchObject({ publicRead: false, origins: { items: [] }, retention: { maxAgeSeconds: 7200, maxEvents: 0, maxBytes: 0n } });
	});
	it('has notifications as the server fills them in, and sends them while they are on', () => {
		const d = draftOf(board);
		expect(d).toMatchObject({ notifications: false, window: '1', windowUnit: 'minutes', pause: '10', daily: '20' });
		expect(toUpdate(board, { ...d, window: '2' })).toBeUndefined();
		expect(toUpdate(board, { ...d, notifications: true, window: '90', windowUnit: 'seconds' })).toMatchObject({ features: { typing: true, notifications: true }, notifications: { windowSeconds: 90, pauseSeconds: 600 } });
		expect(Object.keys(mistakes({ ...d, notifications: true, window: '2', windowUnit: 'hours', pause: '25', pauseUnit: 'hours', daily: '0' }))).toEqual(['window', 'pause', 'daily']);
	});
	it('has what messages may have as the server fills it in, and replaces it whole', () => {
		const d = draftOf(board);
		expect(d).toMatchObject({ format: 2, images: false, previews: 0, previewImages: 1, polls: 1, vote: Who.USERS, reactions: '' });
		expect(toUpdate(board, { ...d, previews: 3, reactions: '👍  :*: 👍' })).toEqual({ content: { format: 2, images: false, previews: 3, previewImages: 1, polls: 1, vote: Who.USERS, reactions: ['👍', ':*:'] }, ref: expect.anything(), dateUpdated: board.dateUpdated });
		expect(toUpdate(board, { ...d, format: 1 })).toMatchObject({ content: { format: 1 } });
		expect(Object.keys(mistakes({ ...d, reactions: '가'.repeat(22) }))).toEqual(['reactions']);
		expect(mistakes({ ...d, reactions: Array.from({ length: 101 }, (_, i) => i).join(' ') }).reactions).toBe('100 reactions at most');
	});
	it('has rooms for members and conversations as the server fills them in', () => {
		const d = draftOf(board);
		expect(d).toMatchObject({ access: 1, makers: 1, ownRooms: '20', directFrom: 1, directAnonymous: false, directPeople: '8', directStaff: 1 });
		expect(toUpdate(board, { ...d, access: 2 })).toMatchObject({ memberRooms: { access: 2, create: 1, max: 20 } });
		expect(toUpdate(board, { ...d, directFrom: 3, directPeople: '2' })).toEqual({ direct: { from: 3, anonymous: false, maxPeople: 2, staff: 1 }, ref: expect.anything(), dateUpdated: board.dateUpdated });
		for (const directPeople of ['1', '21', 'x']) expect(Object.keys(mistakes({ ...d, directFrom: 2, directPeople }))).toEqual(['directPeople']);
		expect(Object.keys(mistakes({ ...d, makers: 3, ownRooms: '10001' }))).toEqual(['ownRooms']);
		// Nobody sees what is typed into what is off.
		expect(mistakes({ ...d, directPeople: 'x', ownRooms: 'x' })).toEqual({});
	});
	it('has who pins and whether ids are shown, each on its own', () => {
		const d = draftOf(board);
		// A board of before either was a choice has 0 and false.
		expect(d).toMatchObject({ pin: Pinners.WRITERS, userIds: false });
		expect(toUpdate(board, { ...d, pin: Pinners.MODERATORS })).toEqual({ pin: Pinners.MODERATORS, ref: expect.anything(), dateUpdated: board.dateUpdated });
		expect(toUpdate(board, { ...d, userIds: true })).toEqual({ userIds: true, ref: expect.anything(), dateUpdated: board.dateUpdated });
		expect(toAdd({ ...newDraft(), pin: Pinners.MODERATORS, userIds: true })).toMatchObject({ pin: Pinners.MODERATORS, userIds: true });
		expect(settingsOf([10, 26, 27, 28])).toEqual(['Public reading', 'Who may pin', 'Show your users’ ids to readers', 'Who is here']);
	});
	it('refuses what the server would', () => {
		expect(mistakes({ ...newDraft(), alias: 'blog', origins: 'https://a.example/\nhttp://localhost:3000' })).toEqual({});
		expect(toAdd({ ...newDraft(), origins: 'https://a.example/, http://b.example' }).origins).toEqual({ items: ['https://a.example', 'http://b.example'] });
		expect(Object.keys(mistakes({ ...newDraft(), alias: 'The Blog', origins: 'a.example', age: '-1', events: '1.5', bytes: '99999999999999' }))).toEqual(['alias', 'age', 'events', 'bytes', 'origins']);
	});
});

it('knows an export that was cut off', () => {
	expect(isWhole('{"kind":"event"}\n{"kind":"end","events":1}\n')).toBe(true);
	for (const v of ['', '{"kind":"event"}\n', '{"kind":"event"}\n{"kind":"en']) expect(isWhole(v)).toBe(false);
});

describe('an import', () => {
	const user = (id: string) => ({ kind: 'participant', participant: { id, kind: 'user', user: `u-${id}` } });
	const event = (room: string, n: number, more = {}) => ({ kind: 'event', board: 'b', room, event: { id: String(n), type: 'm.message', ts: new Date(1e12 + n * 1000).toISOString(), sender: { id: `p${n % 3}`, kind: 'user' }, body: 'x', ...more } });
	const fileOf = (lines: unknown[]) => new Blob([lines.map((l) => `${JSON.stringify(l)}\n`).join('')]);
	const key = JSON.stringify(['b', 'r1']);
	const done: Imported = { imported: 1, duplicates: 0, dangling: 0, expiring: 0, headSeq: 1 };

	it('finds the rooms of a file, packed or not, and says where it is no export', async () => {
		const file = fileOf([{ kind: 'export' }, user('p0'), { kind: 'room', board: 'b', room: 'empty' }, event('r1', 1), event('r1', 2), event('방', 3), { kind: 'end' }]);
		const want = { rooms: [{ key, board: 'b', room: 'r1', events: 2 }, { board: 'b', room: '방', events: 1 }], cut: false };
		expect(await look(file)).toMatchObject(want);
		expect(await look(new Blob([gzipSync(new Uint8Array(await file.arrayBuffer()))]))).toMatchObject(want);
		expect((await look(fileOf([{ kind: 'export' }, event('r1', 1)]))).cut).toBe(true);
		await expect(look(new Blob(['{"kind":"export"}\n\n<xml>\n']))).rejects.toEqual(new BadLine(3));
	});
	it('goes in calls that the server takes, each with the users in it', async () => {
		const events = Array.from({ length: 2500 }, (_, i) => event(i % 5 ? 'r1' : 'r2', i));
		const calls: string[][] = [];
		const sent: number[] = [];
		await importRoom(fileOf([{ kind: 'export' }, user('p0'), user('p1'), ...events, { kind: 'end' }]), key, async (v) => (calls.push(v.split('\n')), done), (n) => sent.push(n));
		expect(sent.reduce((a, b) => a + b)).toBe(2000);
		expect(calls.map((c) => c.length)).toEqual([1000, 1000, 6]);
		for (const c of calls) expect(c.filter((l) => l.includes('"participant"'))).toHaveLength(2);
		const big = Array.from({ length: 6 }, (_, i) => event('r1', i, { body: '가'.repeat(500_000) }));
		calls.length = 0;
		await importRoom(fileOf(big), key, async (v) => (calls.push([v]), done), () => {});
		expect(calls).toHaveLength(3);
		for (const [c] of calls) expect(new TextEncoder().encode(c).length).toBeLessThan(4 * 2 ** 20);
	});
	it('names the line of the file that was refused, and puts right a clock that went back in an export only', async () => {
		const refused = importRoom(fileOf([{ kind: 'export' }, user('p1'), { kind: 'room' }, event('r1', 1), event('r1', 2)]), key, async () => { throw new FluxAdminError('invalid', 'line 3: no such type'); }, () => {});
		await expect(refused).rejects.toMatchObject({ message: 'line 5: no such type' });
		const times = async (first: object[]) => {
			let got = '';
			await importRoom(fileOf([...first, event('r1', 5), event('r1', 4)]), key, async (v) => ((got = v), done), () => {});
			return got.split('\n').map((l) => JSON.parse(l).event.ts);
		};
		const [a, b] = await times([{ kind: 'export' }]);
		expect(a).toBe(b);
		const [c, d] = await times([]);
		expect(c > d).toBe(true);
	});
});

it('writes a file for spreadsheets, in which nothing is a formula', async () => {
	const text = await csv([['room', 'n'], ['=HYPERLINK("http://x")', -1], ['a,b', 2], ['방', 3]]).arrayBuffer();
	expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(text)).toBe('\ufeffroom,n\r\n"\'=HYPERLINK(""http://x"")",-1\r\n"a,b",2\r\n방,3\r\n');
});

it('has a step of the scale for each hour, and one for none', () => {
	expect([0, 1, 20, 21, 100].map((v) => stepOf(v, 100))).toEqual([0, 1, 1, 2, 5]);
	expect(stepOf(0, 0)).toBe(0);
});

it('marks by places in UTF-16, those that touch or overlap too', () => {
	const at = (v: [number, number][]) => renderToStaticMarkup(createElement('p', null, marked('😀abcd', v)));
	expect(at([[3, 5], [2, 4], [5, 6]])).toBe('<p>😀<mark>ab</mark><mark>c</mark><mark>d</mark></p>');
	expect(at([])).toBe('<p>😀abcd</p>');
});

it('makes an alias of a name where it can', () => {
	expect([aliasOf('My Blog!', Preset.COMMENTS), aliasOf('우리 블로그', Preset.COMMENTS), aliasOf('수다', Preset.CHAT)]).toEqual(['my-blog', 'comments', 'chat']);
});

describe('usage', () => {
	it('has a bar for each day', () => {
		expect(lastDays(3, new Date('2027-01-01T01:00:00Z'))).toEqual({ from: '2026-12-30', to: '2027-01-01' });
		const days = filled({ from: '2026-12-30', to: '2027-01-01', days: [{ day: '2026-12-31', events: 5, bytes: 1, active: 1 }] });
		expect(days.map((d) => d.events)).toEqual([0, 5, 0]);
	});
	it('has a round top', () => {
		expect([0, 3, 7, 12, 41, 100, 101].map(ceiling)).toEqual([4, 4, 10, 20, 50, 100, 200]);
	});
});

it('writes numbers for people', () => {
	expect([compact(1284), compact(12_900), size(500), size(1536), size(5 * 2 ** 30)]).toEqual(['1,284', '12.9K', '500 B', '1.5 KiB', '5 GiB']);
	expect([duration(86_400), duration(5400), duration(2_592_000)]).toEqual(['1 day', '1.5 hours', '30 days']);
	const now = new Date('2026-12-25T00:00:00Z');
	expect(ago(new Date('2026-12-24T22:00:00Z'), now)).toBe('2 hours ago');
	expect(ago(new Date('2026-12-26T00:00:00Z'), now)).toBe('in 1 day');
});
