// Two real servers joined by NATS, which goes away in between. scripts/test-real.sh
// sets this up; without it there is nothing to run.
import { execSync } from 'node:child_process';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { expect, it } from 'vitest';
import { setup } from './harness.ts';

const second = process.env['FLUX_TEST_URL_2'];
const compose = process.env['FLUX_TEST_COMPOSE'];
const t = setup();

it.skipIf(!second || !compose)(
	'catches up in a quiet room when the servers find each other again',
	async () => {
		const name = freshRoom();
		const { flux, net } = t.client();
		const here = flux.room(name);
		const there = t.client({ url: second! }).flux.room(name);
		const shown = () => here.timeline.getSnapshot().messages.map((m) => m.body);
		let delivered = 0;
		net.onDelivery = () => {
			delivered++;
			return 'pass';
		};

		await here.subscribe().ready;
		await there.send('joined');
		await until(() => shown().length === 1);
		expect(delivered).toBe(1);

		execSync(`${compose} stop nats`, { stdio: 'pipe' });
		try {
			for (let i = 0; i < 3; i++) await there.send(`apart ${i}`);
			await new Promise((r) => setTimeout(r, 500));
			expect(shown()).toEqual(['joined']);
		} finally {
			execSync(`${compose} start nats`, { stdio: 'pipe' });
		}

		await until(() => shown().length === 4, 'the client to catch up', 30_000);
		expect(shown()).toEqual(['joined', 'apart 0', 'apart 1', 'apart 2']);
		// No event told it: the server's unasked `sub` did, on the same socket.
		expect(delivered).toBe(1);
		expect(net.opened).toBe(1);

		// The other server may be a moment later to find its way back.
		for (let i = 0; delivered < 2 && i < 30; i++) {
			await there.send(`joined again ${i}`);
			await until(() => shown().length === 5 + i);
			await new Promise((r) => setTimeout(r, 200));
		}
		expect(delivered).toBe(2);
	},
	90_000,
);
