import { createHmac, timingSafeEqual } from 'node:crypto';

/** What {@link verifyWebhook} takes. */
export interface VerifyWebhookOptions {
	/** The secret of the webhook. */
	secret: string;
	/** The headers of the request: those of Node, of Express, or a `Headers`. */
	headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>;
	/** The body as it came, before any `JSON.parse`. */
	body: string | Uint8Array;
	/** How old or how far ahead the request may be, in seconds. 300 by default. */
	tolerance?: number;
}

export type WebhookKind =
	| 'message.created'
	| 'message.held'
	| 'report.opened'
	| 'mention.created'
	| 'ban.created'
	| 'room.closed'
	| 'room.deleted'
	| 'notify'
	| 'notify.digest'
	| 'webhook.test';

/** Why a message waits, as `cause` in the `data` of `message.held` has it. `shadow` is of somebody shadow banned: nobody waits for it. */
export type HeldCause = 'policy' | 'links' | 'filter' | 'newcomer' | 'flood' | 'hook' | 'reports' | 'shadow' | (string & {});

/** What `data` of a webhook has besides, and each of the `items` of a digest, when it is about a room for members. */
export interface WebhookPrivacy {
	/** Not everybody who reads the board may see it: do not post it where they do. */
	private?: true;
	/** It is from a conversation between a few people. */
	direct?: true;
}

/** The body of a webhook, with the names of the protocol. */
export interface WebhookPayload<Data = Record<string, unknown>> {
	/** The same when it is sent again: remember those of the last hours. */
	id: string;
	/** A later server may have more kinds. */
	kind: WebhookKind | (string & {});
	at: string;
	tenant: string;
	board: string | null;
	room: string | null;
	data: Data & WebhookPrivacy;
}

/**
 * Whether a request is a webhook that flux sent, and sent lately. Answer anything
 * but a 2xx when it is not, and do nothing else.
 */
export function verifyWebhook({ secret, headers, body, tolerance = 300 }: VerifyWebhookOptions): boolean {
	// Anybody can sign with an empty one.
	if (!secret) throw new TypeError('secret is empty');
	const at = header(headers, 'flux-timestamp');
	const signature = header(headers, 'flux-signature');
	if (at === undefined || signature === undefined || !/^\d{1,15}$/.test(at)) return false;
	if (Math.abs(Date.now() / 1000 - Number(at)) > tolerance) return false;
	const want = Buffer.from(`v1=${createHmac('sha256', secret).update(`${at}.`).update(body).digest('hex')}`);
	const got = Buffer.from(signature);
	return got.length === want.length && timingSafeEqual(got, want);
}

function header(headers: VerifyWebhookOptions['headers'], name: string): string | undefined {
	if (headers instanceof Headers) return headers.get(name) ?? undefined;
	const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
	const v = key === undefined ? undefined : headers[key];
	return typeof v === 'string' ? v : v?.[0];
}
