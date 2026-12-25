import { execFileSync } from 'node:child_process';
import { createHmac, createPrivateKey, createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFlux } from '@lesomnus/flux';
import { type Algorithm, generateKey, signUserToken, type SigningKey } from '@lesomnus/flux-server';
import { startTarget, testKeys, type TestTarget } from '@lesomnus/flux-testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { userTokenRoute } from '../../../examples/user-token/src/route.ts';

let target: TestTarget;
beforeAll(async () => {
	target = await startTarget();
});
afterAll(() => target?.stop());

const secret = 'a secret for tests, 32 bytes long';
const keys: Record<Algorithm, { kid: string; key: string }> = { ...testKeys, HS256: { kid: 'test', key: secret } };
const algs = Object.keys(keys) as Algorithm[];

function parse(token: string) {
	const [h, p, s] = token.split('.') as [string, string, string];
	const json = (x: string) => JSON.parse(Buffer.from(x, 'base64url').toString());
	return { header: json(h), claims: json(p), input: Buffer.from(`${h}.${p}`), signature: Buffer.from(s, 'base64url') };
}

function good(alg: Algorithm, key: string, token: string): boolean {
	const { input, signature } = parse(token);
	if (alg === 'HS256') return createHmac('sha256', key).update(input).digest().equals(signature);
	const pub = createPublicKey(key);
	return verify(alg === 'EdDSA' ? null : 'sha256', input, { key: pub, dsaEncoding: 'ieee-p1363' }, signature);
}

describe('signUserToken', () => {
	it.each(algs)('signs with %s', (alg) => {
		const before = Date.now() / 1000;
		const token = signUserToken({ ...keys[alg], alg, sub: 'ada', name: '에이다', roles: ['writer'], board: 'b', expiresIn: 60 });
		const { header, claims } = parse(token);
		expect(header).toEqual({ alg, typ: 'JWT', kid: keys[alg].kid });
		expect(claims).toEqual({ sub: 'ada', name: '에이다', roles: ['writer'], board: 'b', exp: expect.any(Number) });
		expect(claims.exp - before).toBeGreaterThan(58);
		expect(claims.exp - before).toBeLessThanOrEqual(61);
		expect(good(alg, keys[alg].key, token)).toBe(true);
	});

	it('names rooms for members, and not too many', () => {
		const sign = (rooms: string[]) => signUserToken({ ...keys.HS256, alg: 'HS256', sub: 'ada', rooms });
		expect(parse(sign(['a', 'b'])).claims.rooms).toEqual(['a', 'b']);
		expect(() => sign(Array.from({ length: 51 }, String))).toThrow(TypeError);
		expect(() => sign(['가'.repeat(683)])).toThrow(TypeError);
	});

	it('leaves out what is not given', () => {
		expect(Object.keys(parse(signUserToken({ ...keys.EdDSA, alg: 'EdDSA', sub: 'a' })).claims)).toEqual(['sub', 'exp']);
	});

	it('takes a key as PEM, escaped PEM, JWK and KeyObject, and a secret as bytes', () => {
		const pem = testKeys.ES256.key;
		const object = createPrivateKey(pem);
		const jwk = object.export({ format: 'jwk' }) as { kty: string };
		for (const key of [pem, pem.replaceAll('\n', '\\n'), object, jwk] as SigningKey[]) {
			expect(good('ES256', pem, signUserToken({ key, kid: 'k', alg: 'ES256', sub: 'a' }))).toBe(true);
		}
		expect(good('HS256', secret, signUserToken({ key: Buffer.from(secret), kid: 'k', alg: 'HS256', sub: 'a' }))).toBe(true);
	});

	it('refuses what flux would', () => {
		const ok = { key: testKeys.EdDSA.key, kid: 'k', alg: 'EdDSA' as Algorithm, sub: 'a' };
		const bad: Record<string, object> = {
			sub: { sub: '' },
			'255 bytes': { sub: '가'.repeat(86) },
			string: { sub: 42 },
			kid: { kid: '' },
			expiresIn: { expiresIn: 0 },
			'not a role': { roles: ['admin'] },
			'does not fit ES256': { alg: 'ES256' },
			'does not fit EdDSA': { key: testKeys.RS256.key },
			'not a PEM key': { alg: 'HS256' },
			'32 bytes or more': { alg: 'HS256', key: 'short' },
			'cannot be read': { key: 'nonsense' },
			'a public one': { key: createPublicKey(testKeys.EdDSA.key) },
			'is not EdDSA': { alg: 'none' },
		};
		for (const [says, change] of Object.entries(bad)) {
			expect(() => signUserToken({ ...ok, ...change }), says).toThrow(new RegExp(says));
		}
	});
});

describe('generateKey', () => {
	it.each(algs)('makes a key for %s and says what to register', (alg) => {
		const k = generateKey({ alg, kid: 'acme-2026' });
		expect(good(alg, k.key, signUserToken({ ...k, sub: 'a' }))).toBe(true);
		expect(k.registration).toContain(`- kid: "acme-2026"\n  alg: ${alg}\n`);
		if (alg === 'HS256') expect(k.registration).toContain(`secret: ${k.key}`);
		else {
			expect(k.registration).toContain('    -----BEGIN PUBLIC KEY-----\n');
			expect(k.registration).not.toContain('PRIVATE');
		}
	});

	it('is a command that keeps the private key to a file', () => {
		const file = join(mkdtempSync(join(tmpdir(), 'flux-keygen-')), 'key.pem');
		const run = () =>
			execFileSync(process.execPath, [join(import.meta.dirname, '../src/cli.ts'), '--kid', 'k1', '--out', file], {
				encoding: 'utf8',
				stdio: 'pipe',
			});
		const out = run();
		expect(out).toContain('- kid: "k1"');
		expect(out).not.toContain('PRIVATE');
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(parse(signUserToken({ key: readFileSync(file, 'utf8'), kid: 'k1', alg: 'EdDSA', sub: 'a' })).header.kid).toBe('k1');
		expect(run).toThrow(); // it does not write over a key
	});
});

describe('a session opened with the token', () => {
	const open = async (userToken: string | (() => Promise<string | null>), board = target.news) => {
		const flux = createFlux({ url: target.url, board, seed: 'somebody', userToken, retryDelay: 1 });
		try {
			return await flux.open();
		} finally {
			flux.close();
		}
	};

	// The fake knows HS256 only.
	it.for(algs)('is that of the user, signed with %s', async (alg, { skip }) => {
		if (target.fake && alg !== 'HS256') skip();
		const token = signUserToken({ ...keys[alg], alg, sub: 'grace', name: 'Grace', roles: ['writer'] });
		const session = await open(token);
		expect(session).toMatchObject({ canWrite: true, participant: { kind: 'user', name: 'Grace', roles: ['writer'] } });
		const plain = await open(signUserToken({ ...keys[alg], alg, sub: 'grace' }));
		expect(plain).toMatchObject({ canWrite: false, participant: { id: session.participant!.id, roles: [] } });
	});

	it('is refused on another board, and when the key is not the one registered', async () => {
		const token = signUserToken({ ...keys.HS256, alg: 'HS256', sub: 'a', board: target.chat });
		expect((await open(token, target.chat)).participant!.kind).toBe('user');
		await expect(open(token)).rejects.toMatchObject({ code: 'forbidden' });
		const other = generateKey({ alg: 'HS256', kid: 'test' });
		await expect(open(signUserToken({ ...other, sub: 'a' }))).rejects.toMatchObject({ code: 'unauthenticated' });
	});

	it('comes from a route of the site', async () => {
		const route = userTokenRoute({ ...keys.HS256, alg: 'HS256' }, (req) =>
			req.headers.cookie === 'user=ada' ? { id: 'ada', name: 'Ada', staff: true } : null,
		);
		const site = createServer((req, res) => void route(req, res));
		await new Promise<void>((ok) => site.listen(0, '127.0.0.1', ok));
		try {
			const from = (cookie: string) => async () => {
				const r = await fetch(`http://127.0.0.1:${(site.address() as AddressInfo).port}/`, { headers: { cookie } });
				expect(r.headers.get('cache-control')).toBe('no-store');
				return r.status === 401 ? null : r.text();
			};
			expect((await open(from('user=ada'))).participant).toMatchObject({ name: 'Ada', roles: ['writer'] });
			expect((await open(from(''))).participant).toMatchObject({ kind: 'anon' });
		} finally {
			site.close();
		}
	});
});
