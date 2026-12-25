// Following rooms, and what a participant is told of, against whichever server there is.
import { createDecipheriv, createECDH, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { describe, expect, it } from 'vitest';
import { setup } from './harness.ts';

const t = setup();

describe('notifications', () => {
	it('are off for a board without them', async () => {
		const { flux } = t.client();
		expect((await flux.open()).board?.features.notifications).toBe(false);
		await expect(flux.notificationPrefs()).rejects.toMatchObject({ code: 'forbidden' });
		await expect(flux.room('a').follow()).rejects.toMatchObject({ code: 'forbidden' });
	});

	it('have a level, which goes back to the default', async () => {
		const { flux } = t.client({ board: t.target.notified });
		expect((await flux.open()).board?.features.notifications).toBe(true);
		const prefs = await flux.notificationPrefs();
		expect(prefs).toMatchObject({ level: 'all', default: 'all', autoFollow: true });
		expect(Buffer.from(prefs.pushKey!, 'base64url')).toHaveLength(65);
		expect(await flux.setNotificationLevel('mentions')).toMatchObject({ level: 'mentions', default: 'all' });
		expect((await flux.notificationPrefs()).level).toBe('mentions');
		expect((await flux.setNotificationLevel(null)).level).toBe('all');
		await expect(flux.setNotificationLevel('loud' as 'all')).rejects.toMatchObject({ code: 'invalid' });
	});

	it('follow rooms, by hand and by writing', async () => {
		const { flux } = t.client({ board: t.target.notified });
		const names = ['b/글', 'a', 'c'].map((n) => freshRoom(n)).sort();
		for (const n of names) await flux.room(n).follow();
		await flux.room(names[2]!).unfollow();
		expect(await flux.room(names[0]!).following()).toBe(true);
		expect(await flux.room(names[2]!).following()).toBe(false);
		const page = await flux.follows({ limit: 1 });
		expect(page.follows.map((f) => f.room)).toEqual([names[0]]);
		expect(await flux.follows({ cursor: page.next! })).toMatchObject({ follows: [{ room: names[1] }], next: null });

		const wrote = flux.room(freshRoom());
		await wrote.send('hello');
		await flux.room(names[2]!).send('hello');
		let on = false;
		await until(() => {
			void wrote.following().then((v) => (on = v));
			return on;
		}, 'writing to follow the room');
		expect(await flux.room(names[2]!).following()).toBe(false);
	});

	it('go to a browser, which can read them', async (ctx) => {
		if (t.target.fake) return ctx.skip('the fake sends none');
		const got: { path: string; body: Buffer }[] = [];
		const service = createServer(async (req, res) => {
			const parts: Buffer[] = [];
			for await (const c of req) parts.push(c as Buffer);
			got.push({ path: req.url!, body: Buffer.concat(parts) });
			res.writeHead(201).end();
		});
		await new Promise<void>((r) => service.listen(0, '0.0.0.0', r));
		try {
			const { flux } = t.client({ board: t.target.notified });
			const ecdh = createECDH('prime256v1');
			const p256dh = ecdh.generateKeys();
			const auth = randomBytes(16);
			const path = `/push/${randomUUID()}`;
			const endpoint = `http://host.docker.internal:${(service.address() as AddressInfo).port}${path}`;
			await flux.addPushSubscription({ endpoint, keys: { p256dh: p256dh.toString('base64url'), auth: auth.toString('base64url') } });
			const name = freshRoom();
			await flux.room(name).follow();
			const m = await t.client({ board: t.target.notified, name: 'Bob' }).flux.room(name).send('안녕');
			const { body } = await until(() => got.find((g) => g.path === path), 'the push message', 15_000);

			const mac = (key: Buffer, ...parts: (Buffer | string)[]) => parts.reduce((h, p) => h.update(p), createHmac('sha256', key)).digest();
			const [salt, server, sealed] = [body.subarray(0, 16), body.subarray(21, 86), body.subarray(86)];
			const ikm = mac(mac(auth, ecdh.computeSecret(server)), 'WebPush: info\0', p256dh, server, '\x01');
			const prk = mac(salt, ikm);
			const key = mac(prk, 'Content-Encoding: aes128gcm\0\x01').subarray(0, 16);
			const open = createDecipheriv('aes-128-gcm', key, mac(prk, 'Content-Encoding: nonce\0\x01').subarray(0, 12));
			open.setAuthTag(sealed.subarray(-16));
			const plain = Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]);
			expect(JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString())).toMatchObject({
				v: 1, board: t.target.notified, room: name, event: m.id, reason: 'follow', count: 1, from: 'Bob', text: '안녕',
			});
			await flux.removePushSubscription(endpoint);
		} finally {
			service.close();
		}
	}, 30_000);
});
