import { createHmac } from 'node:crypto';
import { verifyWebhook } from '@lesomnus/flux-server';
import { expect, it } from 'vitest';

const secret = 'a secret of 16 bytes or more';
const body = JSON.stringify({ kind: 'message.created', data: { body: '한글' } });
const now = () => Math.floor(Date.now() / 1000);
const sign = (at: number | string, text = body, key = secret) =>
	`v1=${createHmac('sha256', key).update(`${at}.${text}`).digest('hex')}`;
const headers = (at: number | string, signature = sign(at)) => ({ 'flux-timestamp': `${at}`, 'flux-signature': signature });

it('takes what flux signed, however headers and body come', () => {
	const at = now();
	expect(verifyWebhook({ secret, headers: headers(at), body })).toBe(true);
	expect(verifyWebhook({ secret, headers: new Headers(headers(at)), body: Buffer.from(body) })).toBe(true);
	expect(verifyWebhook({ secret, headers: { 'Flux-Timestamp': [`${at}`], 'Flux-Signature': sign(at) }, body })).toBe(true);
});

it('takes nothing else', () => {
	const at = now();
	const refused = (o: Partial<Parameters<typeof verifyWebhook>[0]>) =>
		expect(verifyWebhook({ secret, headers: headers(at), body, ...o })).toBe(false);
	refused({ body: `${body} ` });
	refused({ secret: 'another' });
	refused({ headers: {} });
	refused({ headers: headers(at, 'v1=00') });
	refused({ headers: headers(at, sign(at + 1)) });
	refused({ headers: headers('soon') });
	refused({ headers: headers(at - 301) });
	refused({ headers: headers(at + 310) }); // not 301: the clock may tick between signing and checking
	refused({ headers: headers(at - 10), tolerance: 5 });
	expect(verifyWebhook({ secret, headers: headers(at - 301), body, tolerance: 600 })).toBe(true);
	expect(() => verifyWebhook({ secret: '', headers: headers(at), body })).toThrow(TypeError);
});
