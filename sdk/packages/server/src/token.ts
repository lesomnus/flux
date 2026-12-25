import { createHmac, createPrivateKey, KeyObject, sign } from 'node:crypto';

/** How a user token is signed. The key registered at flux says which. */
export type Algorithm = 'EdDSA' | 'ES256' | 'RS256' | 'HS256';

/** What a user may be made on the boards the token is good for. */
export type UserRole = 'writer' | 'moderator';

/** A private key as a JSON Web Key. */
export interface PrivateJwk {
	readonly kty: string;
	readonly [field: string]: unknown;
}

/**
 * A private key as PEM, as a JWK or as Node's own `KeyObject`; for HS256 the
 * shared secret, whose text is taken as its UTF-8 bytes.
 */
export type SigningKey = string | Uint8Array | PrivateJwk | KeyObject;

/** What {@link signUserToken} takes. */
export interface UserTokenOptions {
	key: SigningKey;
	/** The id the key is registered under at flux. The control plane gives one of its own. */
	kid: string;
	alg: Algorithm;
	/** The site's own id of the user, 1 to 255 bytes. The same `sub` is the same participant on every board. */
	sub: string;
	/** What to call them. Without it they are `user-7f3a` or the like. */
	name?: string | undefined;
	roles?: readonly UserRole[] | undefined;
	/**
	 * Rooms for members that it lets the user in to, 50 at most of 2048 bytes together. It cannot be taken back
	 * before the session it opens ends, up to an hour later; `setMembers` of `@lesomnus/flux-admin` can.
	 */
	rooms?: readonly string[] | undefined;
	/** Makes the token good for this board only. */
	board?: string | undefined;
	/**
	 * For how long it opens sessions, in seconds; 600 by default. A session it
	 * opened outlives it, so keep it short and sign a new one when asked again.
	 */
	expiresIn?: number | undefined;
}

/**
 * Signs a token that says who a user is, for `userToken` of `createFlux`. Call it
 * for a user the site has authenticated, on the server. Throws a `TypeError`
 * for what flux would refuse.
 *
 * ```ts
 * signUserToken({ key: process.env.FLUX_KEY!, kid: 'acme-2026', alg: 'EdDSA', sub: user.id, name: user.name });
 * ```
 */
export function signUserToken(options: UserTokenOptions): string {
	const { key, kid, alg, sub, name, roles, rooms, board, expiresIn = 600 } = options;
	if (!kid) throw new TypeError('kid is missing');
	// A number that slipped through from a database would be refused by flux.
	if (typeof sub !== 'string' || sub === '' || Buffer.byteLength(sub) > 255 || sub.includes('\0')) {
		throw new TypeError('sub must be a string of 1 to 255 bytes');
	}
	if (!(expiresIn > 0 && Number.isFinite(expiresIn))) throw new TypeError('expiresIn must be a number of seconds over 0');
	for (const role of roles ?? []) {
		if (role !== 'writer' && role !== 'moderator') throw new TypeError(`${JSON.stringify(role)} is not a role`);
	}

	if (rooms && (rooms.length > 50 || rooms.reduce((n, r) => n + Buffer.byteLength(r), 0) > 2048)) {
		throw new TypeError('rooms are 50 at most, of 2048 bytes together');
	}

	const signer = signerOf(alg, key);
	const claims = { sub, exp: Math.floor(Date.now() / 1000 + expiresIn), name, roles, rooms, board };
	const input = `${encode({ alg, typ: 'JWT', kid })}.${encode(claims)}`;
	return `${input}.${signer(Buffer.from(input)).toString('base64url')}`;
}

function encode(v: object): string {
	return Buffer.from(JSON.stringify(v)).toString('base64url');
}

function signerOf(alg: Algorithm, key: SigningKey): (data: Buffer) => Buffer {
	if (alg === 'HS256') {
		const secret = secretOf(key);
		if (secret.length < 32) throw new TypeError('a secret for HS256 has 32 bytes or more');
		return (data) => createHmac('sha256', secret).update(data).digest();
	}
	const k = privateKeyOf(key);
	const { asymmetricKeyType: type, asymmetricKeyDetails: details } = k;
	switch (alg) {
		case 'EdDSA':
			if (type !== 'ed25519') break;
			return (data) => sign(null, data, k);
		case 'ES256':
			if (type !== 'ec' || details?.namedCurve !== 'prime256v1') break;
			return (data) => sign('sha256', data, { key: k, dsaEncoding: 'ieee-p1363' });
		case 'RS256':
			if (type !== 'rsa' || (details?.modulusLength ?? 0) < 2048) break;
			return (data) => sign('sha256', data, k);
		default:
			throw new TypeError(`${JSON.stringify(alg)} is not EdDSA, ES256, RS256 or HS256`);
	}
	throw new TypeError(`the key does not fit ${alg}, which takes ${needs[alg]}`);
}

const needs = {
	EdDSA: 'an Ed25519 key',
	ES256: 'a P-256 key',
	RS256: 'an RSA key of 2048 bits or more',
};

function secretOf(key: SigningKey): Uint8Array {
	if (typeof key === 'string') {
		// Most likely a key meant for another algorithm, whose public side is no secret.
		if (key.includes('-----BEGIN')) throw new TypeError('HS256 takes a shared secret, not a PEM key');
		return Buffer.from(key);
	}
	if (key instanceof Uint8Array) return key;
	if (key instanceof KeyObject && key.type === 'secret') return key.export();
	throw new TypeError('HS256 takes a shared secret: a string or bytes');
}

/** Reading a PEM costs more than signing with it does, and a site has one or two. */
const parsed = new Map<string, KeyObject>();

function privateKeyOf(key: SigningKey): KeyObject {
	if (key instanceof KeyObject) {
		if (key.type !== 'private') throw new TypeError(`a private key signs, not a ${key.type} one`);
		return key;
	}
	if (key instanceof Uint8Array) throw new TypeError('the private key must be PEM, a JWK or a KeyObject');
	const known = typeof key === 'string' ? parsed.get(key) : undefined;
	if (known) return known;
	let k: KeyObject;
	try {
		// A PEM in an environment variable often has its line breaks written out.
		k =
			typeof key === 'string'
				? createPrivateKey(key.replaceAll('\\n', '\n'))
				: createPrivateKey({ key: { ...key }, format: 'jwk' });
	} catch (e) {
		throw new TypeError('the private key cannot be read: it must be PEM, a JWK or a KeyObject', { cause: e });
	}
	if (typeof key === 'string') {
		if (parsed.size >= 16) parsed.clear();
		parsed.set(key, k);
	}
	return k;
}
