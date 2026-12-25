import { generateKeyPairSync, type KeyObject, randomBytes } from 'node:crypto';
import type { Algorithm } from './token.ts';

export interface GenerateKeyOptions {
	/** `EdDSA` by default. */
	alg?: Algorithm;
	/** The id to register it under, unique in the deployment. One is made up without it. */
	kid?: string;
}

/** A new key, with both of its sides. */
export interface GeneratedKey {
	readonly kid: string;
	readonly alg: Algorithm;
	/** What `signUserToken` takes as `key`: PEM, or the secret for HS256. Only the site's backend has it. */
	readonly key: string;
	/** The public key as PEM; null for HS256, where flux has to know the secret itself. */
	readonly publicKey: string | null;
	/** The entry for `keys` of the tenant in flux's directory file, as YAML. */
	readonly registration: string;
}

/** Makes a key for signing user tokens. On a shell, `npx flux-keygen` does it. */
export function generateKey({ alg = 'EdDSA', kid = `key-${randomBytes(4).toString('hex')}` }: GenerateKeyOptions = {}): GeneratedKey {
	if (!/^[\w.-]+$/.test(kid)) throw new TypeError('kid takes letters, digits, and any of . _ -');
	const head = `- kid: ${JSON.stringify(kid)}\n  alg: ${alg}\n`;
	if (alg === 'HS256') {
		const key = randomBytes(32).toString('base64url');
		return { kid, alg, key, publicKey: null, registration: `${head}  secret: ${key}\n` };
	}
	const pair = pairOf(alg);
	const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }) as string;
	return {
		kid,
		alg,
		key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
		publicKey,
		registration: `${head}  public_key: |\n${publicKey.trimEnd().replace(/^/gm, '    ')}\n`,
	};
}

function pairOf(alg: Algorithm): { publicKey: KeyObject; privateKey: KeyObject } {
	switch (alg) {
		case 'EdDSA':
			return generateKeyPairSync('ed25519');
		case 'ES256':
			return generateKeyPairSync('ec', { namedCurve: 'P-256' });
		case 'RS256':
			return generateKeyPairSync('rsa', { modulusLength: 2048 });
		default:
			throw new TypeError(`${JSON.stringify(alg)} is not EdDSA, ES256, RS256 or HS256`);
	}
}
