#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { generateKey } from './keygen.ts';
import type { Algorithm } from './token.ts';

const usage = `flux-keygen [--alg EdDSA|ES256|RS256|HS256] [--kid ID] [--out FILE]

Makes a key for signing user tokens, and prints what to register with flux.
The private key is printed too, or goes to FILE, which must not be there yet.`;

try {
	const { values } = parseArgs({
		options: {
			alg: { type: 'string' },
			kid: { type: 'string' },
			out: { type: 'string' },
			help: { type: 'boolean', short: 'h' },
		},
	});
	if (values.help) {
		console.log(usage);
	} else {
		const k = generateKey({
			...(values.alg === undefined ? {} : { alg: values.alg as Algorithm }),
			...(values.kid === undefined ? {} : { kid: values.kid }),
		});
		if (values.out !== undefined) writeFileSync(values.out, k.key, { flag: 'wx', mode: 0o600 });
		console.log(`# Under "keys" of the tenant, in flux's directory file:\n${k.registration}`);
		if (k.publicKey) {
			console.log(`# Or register this with the control plane, and sign with the kid that it gives:\n${k.publicKey}`);
		}
		console.log(
			values.out === undefined
				? `# For the site's backend only, to sign with (kid ${k.kid}, ${k.alg}):\n${k.key}`
				: `# The site's backend signs with ${values.out} (kid ${k.kid}, ${k.alg}).`,
		);
	}
} catch (e) {
	console.error(`${e instanceof Error ? e.message : e}\n\n${usage}`);
	process.exitCode = 1;
}
