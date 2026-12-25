import { createServer, type IncomingMessage } from 'node:http';
import { verifyWebhook, type WebhookPayload } from '@lesomnus/flux-server';

// The site's part of push messages for its app: it remembers which devices belong to
// whom, and passes on what flux says with the webhook `notify` to Expo's push service,
// which passes it on to Apple and Google.
//
//   FLUX_WEBHOOK_SECRET=... node server/push.ts

interface Notify {
	participant: { id: string; user: string; name: string };
	/** `mention`, `reply`, or that somebody wrote in a room they follow. */
	reason: string;
	count: number;
	event: { id: string; body: string | null; sender: { name: string } | null };
}

const secret = process.env['FLUX_WEBHOOK_SECRET'] ?? '';
const expo = process.env['EXPO_PUSH_URL'] ?? 'https://exp.host/--/api/v2/push/send';
if (!secret) throw new Error('FLUX_WEBHOOK_SECRET is not set');

/** By the site's own id of a user. A real one is a table, and forgets a device that signs out. */
const devices = new Map<string, Set<string>>();
/** Deliveries that were taken: flux may send one twice. A real one forgets them after some hours. */
const taken = new Set<string>();

/** Stands in for the site's own sign-in. Believing a header like this is for a demo only. */
const userOf = (req: IncomingMessage): string | null => /^Bearer (\w+)$/.exec(req.headers.authorization ?? '')?.[1] ?? null;

async function push({ room, board, data }: WebhookPayload<Notify>): Promise<void> {
	const to = [...(devices.get(data.participant.user) ?? [])];
	if (to.length === 0) return;
	const who = data.event.sender?.name || 'Somebody';
	const res = await fetch(expo, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			to,
			title: data.count > 1 ? `${data.count} new messages` : who,
			// It shows on a locked screen: leave the text out if that is not for everybody.
			body: data.event.body?.slice(0, 200) || `${who} wrote something`,
			// One notification for each room, and what the app opens on a tap.
			collapseId: `${board}/${room}`.slice(0, 64),
			data: { board, room, event: data.event.id },
		}),
		signal: AbortSignal.timeout(4_000), // flux waits for 5 seconds
	});
	if (!res.ok) throw new Error(`the push service answered ${res.status}`);
	// Each device has its own answer. One that is gone would be tried for ever.
	const { data: tickets } = (await res.json()) as { data: { status: string; details?: { error?: string } }[] };
	tickets.forEach((t, i) => {
		if (t.details?.error === 'DeviceNotRegistered') devices.get(data.participant.user)?.delete(to[i]!);
	});
}

async function read(req: IncomingMessage): Promise<Buffer> {
	const parts: Buffer[] = [];
	for await (const part of req) parts.push(part as Buffer);
	return Buffer.concat(parts);
}

createServer(async (req, res) => {
	const answer = (status: number) => void res.writeHead(status).end();
	try {
		const body = await read(req);
		if (req.method === 'POST' && req.url === '/devices') {
			const user = userOf(req);
			if (!user) return answer(401);
			const { token } = JSON.parse(body.toString()) as { token: string };
			// A device is of whoever signed in there last.
			for (const others of devices.values()) others.delete(token);
			devices.set(user, (devices.get(user) ?? new Set()).add(token));
			return answer(204);
		}
		if (req.method === 'POST' && req.url === '/flux') {
			if (!verifyWebhook({ secret, headers: req.headers, body })) return answer(401);
			const hook = JSON.parse(body.toString()) as WebhookPayload<Notify>;
			if (hook.kind === 'notify' && !taken.has(hook.id)) {
				await push(hook);
				taken.add(hook.id);
			}
			return answer(204);
		}
		answer(404);
	} catch (e) {
		console.error(e);
		answer(500); // flux sends it again
	}
}).listen(Number(process.env['PORT'] ?? 3000), () => console.log('listening'));
