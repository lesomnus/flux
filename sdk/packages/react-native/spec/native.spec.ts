/** @jest-environment node */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Flux, LocalFile, NativeFluxOptions } from '@lesomnus/flux-react-native';
import { freshRoom, startTarget, type TestTarget, until } from '@lesomnus/flux-testing';
import { FakeStorage, pause } from './harness.ts';
import { Realm } from './native/realm.ts';

// The packages as built, bundled by Metro, over React Native's own fetch,
// XMLHttpRequest, WebSocket and AppState, where there are no globals but theirs.

const root = join(__dirname, '..');
let target: TestTarget;
let files: string;
const realms: Realm[] = [];
const open: Flux[] = [];

beforeAll(async () => {
	execFileSync(process.execPath, [join(root, 'spec/native/bundle.cjs'), join(root, 'build/entry.js')], { stdio: 'inherit' });
	files = mkdtempSync(join(tmpdir(), 'flux-rn-'));
	target = await startTarget();
}, 180_000);
afterEach(() => {
	for (const f of open.splice(0)) f.close();
	const all = realms.splice(0);
	for (const r of all) r.close();
	expect(all.flatMap((r) => r.crashes)).toEqual([]);
});
afterAll(async () => {
	rmSync(files, { recursive: true, force: true });
	await target?.stop();
});

function app(options: Partial<NativeFluxOptions> = {}): { flux: Flux; realm: Realm; storage: FakeStorage } {
	const realm = new Realm(join(root, 'build/entry.js'));
	realms.push(realm);
	const storage = new FakeStorage();
	const flux = realm.lib.createNativeFlux({
		url: target.url,
		board: target.chat,
		storage,
		random: realm.random,
		backgroundGrace: 30,
		retryDelay: 20,
		...options,
		socket: { minDelay: 20, maxDelay: 200, ...options.socket },
	});
	open.push(flux);
	return { flux, realm, storage };
}

function onDisk(name: string, bytes: Buffer, type = 'text/plain'): LocalFile {
	const path = join(files, name);
	writeFileSync(path, bytes);
	return { uri: pathToFileURL(path).href, name, type, size: bytes.length };
}

it('has none of the globals of a browser that the core might lean on', () => {
	const { realm } = app();
	for (const name of ['crypto', 'document', 'localStorage', 'addEventListener', 'structuredClone', 'Buffer']) {
		expect([name, typeof (realm.global as unknown as Record<string, unknown>)[name]]).toEqual([name, 'undefined']);
	}
	expect(() => realm.lib.createNativeFlux({ url: 'http://x', board: 'b', storage: null })).toThrow(/getRandomValues/);
});

it('does proof of work in pieces, where there is no worker, and keeps what came of it', async () => {
	const { flux, storage } = app({ board: target.pow });
	const name = freshRoom();
	const seen = new Set<string>();
	flux.proof.subscribe(() => seen.add(flux.proof.getSnapshot().status));
	expect((await flux.room(name).send('hello')).seq).toBe(1);
	expect(flux.proof.getSnapshot().status).toBe('none');
	expect(seen.has('working')).toBe(true);
	const next = app({ board: target.pow, storage }).flux;
	await next.open();
	expect(next.proof.getSnapshot().status).toBe('none');
	expect((await next.room(name).send('again')).seq).toBe(2);
});

it('talks, reacts, reads lists and counts', async () => {
	const [a, b] = [app(), app()];
	const name = freshRoom('방 1/가?&=');
	const [ra, rb] = [a.flux.room(name), b.flux.room(name)];
	await Promise.all([ra.subscribe().ready, rb.subscribe().ready]);
	const hello = await ra.send('안녕 👋');
	const seen = await until(() => rb.timeline.getSnapshot().messages.find((m) => m.id === hello.id));
	expect(seen.body).toBe('안녕 👋');
	await rb.react(seen, '👍');
	await until(() => ra.timeline.getSnapshot().messages[0]?.reactions['👍'] === 1);
	ra.setTyping(true);
	await until(() => rb.typing.getSnapshot().length === 1);
	b.flux.typing.receive = false;
	expect(rb.typing.getSnapshot()).toEqual([]);

	const listed = (sub: string, o = {}) => app({ board: target.circle, userToken: target.userToken(sub, { name: sub }), ...o }).flux.room(name);
	const [rc, rd] = [listed('Cy'), listed('Di', { presence: { show: false } })];
	await Promise.all([rc.subscribe().ready, rd.subscribe().ready]);
	await until(() => rc.presence.getSnapshot() === 2);
	expect(rc.present.getSnapshot()).toMatchObject({ participants: [{ name: 'Cy' }], count: 2 });
	for (const body of ['2', '3', '4']) await ra.send(body);
	const page = await rb.messages({ limit: 2, order: 'old' });
	expect(page.messages.map((m) => m.body)).toEqual(['안녕 👋', '2']);
	const next = await rb.messages({ limit: 2, order: 'old', cursor: page.next! });
	expect(next.messages.map((m) => m.body)).toEqual(['3', '4']);
	const counts = await b.flux.counts([name, freshRoom()]);
	expect(counts.map((c) => c.messages)).toEqual([4, 0]);
});

it("follows React Native's AppState: no socket in the background, no gap after", async () => {
	const [a, b] = [app(), app()];
	const name = freshRoom();
	const room = a.flux.room(name);
	await room.subscribe().ready;
	a.realm.appState('background');
	await until(() => a.flux.connection.getSnapshot().status === 'waiting');
	const opened = a.realm.sockets.length;
	for (let i = 0; i < 60; i++) await b.flux.room(name).send(`m${i}`);
	await pause(300);
	expect(a.realm.sockets).toHaveLength(opened);
	a.realm.appState('active');
	await until(() => room.timeline.getSnapshot().messages.length === 60);
	expect(room.timeline.getSnapshot().messages.map((m) => m.body)).toEqual(Array.from({ length: 60 }, (_, i) => `m${i}`));
});

it('is the same visitor at the next start, and opens no session for it', async () => {
	const first = app();
	const me = (await first.flux.open()).participant!.id;
	await until(() => first.storage.items.size === 2);
	const second = app({ storage: first.storage });
	await second.flux.room(freshRoom()).send('back again');
	expect(second.flux.session.getSnapshot().participant!.id).toBe(me);
	expect(second.realm.sent.some((r) => r.url.endsWith('/v1/session'))).toBe(false);
});

it('says where a socket comes from when it is told to', async () => {
	const plain = app();
	await plain.flux.room(freshRoom()).subscribe().ready;
	expect(plain.realm.sockets[0]!['origin']).toBe(target.url);
	const told = app({ origin: 'https://example.com' });
	await told.flux.room(freshRoom()).subscribe().ready;
	expect(told.realm.sockets[0]!['origin']).toBe('https://example.com');
});

describe('an upload', () => {
	const board = () => ({ board: target.files });

	it('sends a file from the disk, with just the headers it was told, and says how far it is', async () => {
		const { flux, realm } = app(board());
		const room = flux.room(freshRoom());
		const bytes = Buffer.alloc(80_000, 'flux ');
		const progress: number[] = [];
		const upload = room.upload(
			{ ...onDisk('a.png', bytes, 'image/png'), width: 20, height: 10 },
			{ onProgress: (sent, size) => progress.push(sent / size) },
		);
		const file = await upload.done;
		expect(file).toMatchObject({ name: 'a.png', size: 80_000, type: 'image/png', width: 20, height: 10 });
		expect(progress.length).toBeGreaterThan(2);
		expect(progress).toEqual([...progress].sort((x, y) => x - y));
		expect(progress.at(-1)).toBe(1);

		const put = realm.sent.find((r) => r.method === 'PUT')!;
		expect(put.body).toBe('uri'); // JavaScript never had the bytes
		expect(put.headers['content-type']).toBe('image/png');
		expect(put.headers).not.toHaveProperty('authorization');

		const { files } = await room.send({ body: 'look', files: [upload] });
		const got = await fetch((await room.fileUrl(files[0]!))!);
		expect(Buffer.from(await got.arrayBuffer()).equals(bytes)).toBe(true);
	});

	it('goes with a message by its uri alone', async () => {
		const { flux } = app(board());
		const e = await flux.room(freshRoom()).send({ files: [onDisk('b.txt', Buffer.from('hello'))] });
		expect(e.files.map((f) => f.name)).toEqual(['b.txt']);
	});

	it('is cancelled', async () => {
		const { flux, realm } = app(board());
		realm.chunk = 512;
		const upload = flux.room(freshRoom()).upload(onDisk('c.txt', Buffer.alloc(90_000, 'x')));
		await until(() => upload.getSnapshot().sent > 0);
		upload.cancel();
		await expect(upload.done).rejects.toMatchObject({ code: 'aborted' });
		expect(upload.getSnapshot()).toMatchObject({ status: 'cancelled' });
		const { sent } = upload.getSnapshot();
		await pause(100);
		expect(upload.getSnapshot().sent).toBe(sent);
	});

	it('starts over when it broke off', async () => {
		const { flux, realm } = app(board());
		realm.breakAfter = 30_000;
		const upload = flux.room(freshRoom()).upload(onDisk('d.txt', Buffer.alloc(80_000, 'y')));
		expect((await upload.done).size).toBe(80_000);
		expect(realm.sent.filter((r) => r.method === 'PUT')).toHaveLength(2);
	});

	it('fails for a file that is gone', async () => {
		const { flux } = app(board());
		const upload = flux.room(freshRoom()).upload({ uri: 'file:///nowhere/e.txt', name: 'e.txt', type: 'text/plain', size: 5 });
		await expect(upload.done).rejects.toMatchObject({ code: 'network' });
	});

	it('finds out the size, and takes a Blob', async () => {
		const { flux, realm } = app(board());
		const { uri } = onDisk('f.txt', readFileSync(__filename).subarray(0, 1234));
		const file = await realm.lib.deviceFile({ uri });
		expect({ ...file }).toEqual({ uri, name: 'f.txt', type: 'text/plain', size: 1234 });
		const blob = await (await realm.global.fetch(uri)).blob();
		const upload = flux.room(freshRoom()).upload(blob.slice(0, 1000, 'text/plain'), { name: 'g.txt' });
		expect(await upload.done).toMatchObject({ name: 'g.txt', size: 1000 });
	});
});
