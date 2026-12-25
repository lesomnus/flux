import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (p: string) => fileURLToPath(new URL(`./packages/${p}/src/index.ts`, import.meta.url));

export default defineConfig({
	resolve: {
		alias: [
			{ find: /^@lesomnus\/flux-react$/, replacement: src('react') },
			{ find: /^@lesomnus\/flux-testing$/, replacement: src('testing') },
			{ find: /^@lesomnus\/flux-admin$/, replacement: src('admin') },
			{ find: /^@lesomnus\/flux-server$/, replacement: src('server') },
			{ find: /^@lesomnus\/flux-elements$/, replacement: src('elements') },
			{ find: /^@lesomnus\/flux$/, replacement: src('core') },
		],
	},
	test: { include: ['packages/*/test/**/*.test.{ts,tsx}'], testTimeout: 20_000 },
});
