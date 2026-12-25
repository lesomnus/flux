// Files of messages, against whichever server there is; what needs faults, against the fake.
import { checkFile, type Upload } from '@lesomnus/flux';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { describe, expect, it } from 'vitest';
import { setup } from './harness.ts';

const t = setup();
const PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
	'base64',
);
const text = (body: string, name = 'a.txt') => new File([body], name, { type: 'text/plain' });
const png = () => new File([PNG], 'dot.png', { type: 'image/png' });
const client = () => t.client({ board: t.target.files });
const got = async (url: string | null) => (await fetch(url!)).text();

describe('uploading', () => {
	it('sends files with a message, which shows meanwhile', async () => {
		const name = freshRoom();
		const { flux, net } = client();
		const room = flux.room(name);
		await room.subscribe().ready;
		const steps: number[] = [];
		const upload = room.upload(text('한글'), { name: '사진.txt', onProgress: (sent) => steps.push(sent) });
		const sending = room.send({ body: 'look', files: [upload, png()] });
		const [shown] = room.timeline.getSnapshot().messages;
		expect(shown).toMatchObject({ status: 'pending', files: [{ name: '사진.txt', size: 6 }, { name: 'dot.png' }] });
		expect(shown!.files[0]!.upload).toBe(upload);
		const e = await sending;
		expect(e.files).toMatchObject([
			{ name: '사진.txt', size: 6, type: 'text/plain', width: null },
			{ name: 'dot.png', size: PNG.length, type: 'image/png' },
		]);
		expect(upload.getSnapshot()).toMatchObject({ status: 'done', progress: 1, sent: 6, file: { id: e.files[0]!.id } });
		expect((await upload.done).id).toBe(e.files[0]!.id);
		expect(steps).toEqual([6]);
		expect(await got(e.files[0]!.url)).toBe('한글');
		const puts = net.requests.filter((r) => r.startsWith('PUT'));
		expect(puts).toHaveLength(2);

		const other = client().flux.room(name);
		const { messages } = await other.messages();
		expect(messages[0]!.files.map((f) => f.name)).toEqual(['사진.txt', 'dot.png']);
		expect(messages[0]!.files[0]!.upload).toBeUndefined();
		const fresh = await other.fileUrl(messages[0]!.files[1]!);
		expect((await fetch(fresh!)).headers.get('content-type')).toBe('image/png');

		await room.redact(e);
		expect(room.timeline.getSnapshot().messages[0]!.files).toEqual([]);
		expect(await other.fileUrl(e.files[0]!)).toBeNull();
	});

	it('needs no text, and an edit leaves the files', async () => {
		const room = client().flux.room(freshRoom());
		await room.subscribe().ready;
		const e = await room.send({ files: [text('x')] });
		await room.edit(e, { body: 'said later' });
		expect(room.timeline.getSnapshot().messages).toMatchObject([{ body: 'said later', files: [{ name: 'a.txt' }] }]);
	});

	it('refuses what the board does not take before anything is sent', async () => {
		const { flux, net } = client();
		const room = flux.room(freshRoom());
		const why = (u: Upload) => u.done.then(() => null, (e) => [e.code, e.reason]);
		expect(await why(room.upload(new Blob(['x'], { type: 'video/mp4' })))).toEqual(['invalid', 'file_type']);
		expect(await why(room.upload(text('x'.repeat(100_001))))).toEqual(['too_large', 'file_size']);
		expect(await why(room.upload(text('')))).toEqual(['invalid', 'file_empty']);
		await expect(room.send({ files: [1, 2, 3, 4].map((i) => ({ id: `${i}` })) })).rejects.toMatchObject({ code: 'too_large', reason: 'file_count' });
		expect(net.requests.filter((r) => r.includes('/files'))).toEqual([]);
		expect(flux.session.getSnapshot().board).toMatchObject({
			features: { files: true },
			files: { maxBytes: 100_000, maxCount: 3, types: ['image/*', 'text/plain'] },
		});

		const { flux: none } = t.client();
		expect(await why(none.room(freshRoom()).upload(text('x')))).toEqual(['forbidden', undefined]);
		expect(none.session.getSnapshot().board).toMatchObject({ features: { files: false }, files: null });
	});

	it('shortens a name that is too long, and keeps its end', async () => {
		const room = client().flux.room(freshRoom());
		const f = await room.upload(text('x', `${'가'.repeat(120)}.txt`)).done;
		expect(f.name).toMatch(/^가+\.txt$/);
		expect(Buffer.byteLength(f.name)).toBeLessThanOrEqual(255);
	});

	it('is tried again, and what fails for good can be retried with its message', async () => {
		const { flux, net } = client();
		const room = flux.room(freshRoom());
		await room.subscribe().ready;
		let fail = 2;
		net.onRequest = (method) => (method === 'PUT' && fail-- > 0 ? 'before' : 'pass');
		expect((await room.upload(text('x')).done).name).toBe('a.txt');

		fail = 3;
		await expect(room.send({ body: 'b', files: [text('y')] })).rejects.toMatchObject({ code: 'network' });
		const [m] = room.timeline.getSnapshot().messages;
		expect(m).toMatchObject({ status: 'failed', files: [{ name: 'a.txt' }] });
		const e = await room.retry(m!.id);
		expect(await got(e.files[0]!.url)).toBe('y');
		expect(room.timeline.getSnapshot().messages).toHaveLength(1);
	});

	it('can be cancelled, alone or with its message', async () => {
		const { flux, net } = client();
		const room = flux.room(freshRoom());
		await room.subscribe().ready;
		const abort = new AbortController();
		const a = room.upload(text('a'), { signal: abort.signal });
		abort.abort();
		await expect(a.done).rejects.toMatchObject({ code: 'aborted' });
		expect(a.getSnapshot().status).toBe('cancelled');

		const sending = room.send({ body: 'never', files: [text('b')] });
		const [m] = room.timeline.getSnapshot().messages;
		room.discard(m!.id);
		await expect(sending).rejects.toMatchObject({ code: 'aborted' });
		expect(room.timeline.getSnapshot().messages).toEqual([]);
		expect(net.requests.filter((r) => r.startsWith('PUT'))).toEqual([]);

		a.retry();
		expect((await a.done).size).toBe(1);
	});

	it('does not hold up what is sent meanwhile', async () => {
		const { flux, net } = client();
		const room = flux.room(freshRoom());
		await room.subscribe().ready;
		const slow = room.send({ body: 'with a file', files: [text('x')] });
		await room.send('quick');
		expect((await slow).seq).toBe(2);
		expect(net.requests.length).toBeGreaterThan(0);
	});
});

it('a list of uploads keeps what failed, and gives the rest to a message', async () => {
	const { flux } = client();
	await flux.open();
	const room = flux.room(freshRoom());
	const list = room.uploadList();
	list.add([text('1'), new File(['x'], 'v.mp4', { type: 'video/mp4' }), text('2'), text('3')]);
	expect(list.getSnapshot()).toMatchObject({ uploading: true, error: { reason: 'file_count' } });
	expect(list.getSnapshot().uploads).toHaveLength(3);
	await until(() => !list.getSnapshot().uploading);
	expect(list.getSnapshot()).toMatchObject({ failed: true });
	const e = await room.send({ files: list.take() });
	expect(e.files).toHaveLength(2);
	const [bad] = list.getSnapshot().uploads;
	expect(bad).toMatchObject({ status: 'failed', error: { reason: 'file_type' } });
	list.remove(bad!.key);
	expect(list.getSnapshot().uploads).toEqual([]);
});

it('checkFile knows the patterns', () => {
	const limits = { maxBytes: 10, maxCount: 1, types: ['image/*', 'text/plain'] };
	expect(checkFile(limits, { size: 1, type: 'image/PNG' })).toBeNull();
	expect(checkFile(limits, { size: 1, type: 'text/plain;charset=utf-8' })).toBeNull();
	expect(checkFile(limits, { size: 1, type: '' })).toMatchObject({ reason: 'file_type' });
	expect(checkFile({ ...limits, types: ['*/*'] }, { size: 1, type: '' })).toBeNull();
	expect(checkFile(null, { size: 1, type: 'image/png' })).toMatchObject({ code: 'forbidden' });
});

describe('with a server that misbehaves', () => {
	const fake = () => t.target.fake!;

	it.skipIf(process.env['FLUX_TEST_URL'])('a link that expired is asked for anew, and an upload that was refused as well', async () => {
		const { flux, net } = client();
		const name = freshRoom();
		const room = flux.room(name);
		const e = await room.send({ files: [text('x')] });
		fake().expireLinks();
		expect((await fetch(e.files[0]!.url!)).status).toBe(403);
		const [a, b] = await Promise.all([room.fileUrl(e.files[0]!.id), room.fileUrl(e.files[0]!.id)]);
		expect(await got(a)).toBe('x');
		expect(b).toBe(a);
		expect(net.requests.filter((r) => /GET.*\/files\//.test(r))).toHaveLength(1);

		fake().failUploads(1, 403);
		await room.upload(text('y')).done;
		expect(net.requests.filter((r) => /POST.*\/files$/.test(r))).toHaveLength(3);
		fake().failUploads(1, 413);
		await expect(room.upload(text('z')).done).rejects.toMatchObject({ code: 'too_large' });
	});

	it.skipIf(process.env['FLUX_TEST_URL'])('a file that the server lost is uploaded again on retry', async () => {
		const room = client().flux.room(freshRoom());
		await room.subscribe().ready;
		const upload = room.upload(text('x'));
		await upload.done;
		fake().loseFiles();
		await expect(room.send({ files: [upload] })).rejects.toMatchObject({ code: 'invalid', reason: 'not_uploaded' });
		const [m] = room.timeline.getSnapshot().messages;
		expect((await room.retry(m!.id)).files).toHaveLength(1);
	});
});
