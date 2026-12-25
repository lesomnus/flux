// A real server whose tenant does not pay, and pays again. This plays the control plane that says so;
// scripts/test-real.sh sets the server up, and without it there is nothing to run.
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { freshRoom, until } from '@lesomnus/flux-testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { setup } from './harness.ts';

const url = process.env['FLUX_TEST_URL_REMOTE'];
const port = Number(process.env['FLUX_SDK_TEST_CONTROL_PORT']);
const t = setup();

const [board, tenant] = [randomUUID(), randomUUID()];
let restricted = '';
let changes = 0;
let told = 0;
const secret = randomBytes(32).toString('base64');
const answers: Record<string, () => object> = {
	GetBoard: () => ({
		id: board, tenant, preset: 'chat', anonymity: 'tenant', limits: { participant: 'off', room: 'off' },
		features: { typing: true, presence: true, files: true }, files: { upload: 'anyone' }, anonymousSecret: secret, restricted,
	}),
	GetTenant: () => ({ id: tenant, anonymousSecret: secret }),
	GetChanges: () => {
		told = changes;
		return { boards: [board], next: String(changes) };
	},
};
const control = createServer((req, res) => {
	const answer = answers[req.url!.split('/').pop()!];
	res.statusCode = answer ? 200 : 404;
	res.setHeader('Content-Type', 'application/json').end(JSON.stringify(answer?.() ?? { code: 'not_found' }));
});
beforeAll(async () => {
	// The server is in a container, and comes from outside.
	if (url) await new Promise<void>((r) => control.listen(port, '0.0.0.0', r));
});
afterAll(() => {
	control.closeAllConnections();
	control.close();
});

/** Tells the server, which knows from its second question on. */
async function restrict(reason: string): Promise<void> {
	restricted = reason;
	changes++;
	await until(() => told === changes);
	changes++;
	await until(() => told === changes);
}

it.skipIf(!url)('a real server that takes nothing for now is told apart, and goes on after', async () => {
	const { flux, net } = t.client({ url: url!, board });
	const room = flux.room(freshRoom());
	const early = await room.send('from before');
	expect((await room.info()).canWrite).toBe(true);

	await restrict('billing');
	const refusal = { code: 'restricted', reason: 'billing', status: 403, retryable: false };
	const posts = () => net.requests.filter((r) => /^POST .*\/events/.test(r)).length;
	const before = posts();
	await expect(room.send('x')).rejects.toMatchObject(refusal);
	expect(posts() - before).toBe(1);
	expect(room.state.getSnapshot()).toMatchObject({ canWrite: false, restriction: { code: 'restricted', until: null, reason: 'billing' } });
	await expect(room.react(early, '👍')).rejects.toMatchObject(refusal);
	await expect(room.upload(new File(['x'], 'x.txt', { type: 'text/plain' })).done).rejects.toMatchObject({ code: expect.stringMatching(/restricted|forbidden/) });

	// Whoever comes now sees it before they try, though not why.
	const late = t.client({ url: url!, board }).flux.room(room.name);
	await late.subscribe().ready;
	await late.info();
	expect(late.state.getSnapshot()).toMatchObject({ canWrite: false, canReact: false, closed: false, restriction: { code: 'restricted', reason: null } });
	await expect(late.send('x')).rejects.toMatchObject({ code: 'restricted', reason: 'billing' }); // over the socket
	expect((await late.messages()).messages.map((m) => m.body)).toEqual(['from before']);

	await room.redact(early);
	expect(room.state.getSnapshot().restriction?.code).toBe('restricted');

	await restrict('');
	await room.info();
	expect(room.state.getSnapshot()).toMatchObject({ canWrite: true, restriction: null });
	await room.send('again');
});
