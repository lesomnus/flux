import { svelte } from '@sveltejs/vite-plugin-svelte';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const src = (p: string) => at(`./packages/${p}/src/index.ts`);

const alias = [
	{ find: /^@lesomnus\/flux-react$/, replacement: src('react') },
	{ find: /^@lesomnus\/flux-testing$/, replacement: src('testing') },
	{ find: /^@lesomnus\/flux-admin$/, replacement: src('admin') },
	{ find: /^@lesomnus\/flux-content$/, replacement: src('content') },
	{ find: /^@lesomnus\/flux-push$/, replacement: src('push') },
	{ find: /^@lesomnus\/flux-server$/, replacement: src('server') },
	{ find: /^@lesomnus\/flux-elements\/static$/, replacement: at('./packages/elements/src/static.ts') },
	{ find: /^@lesomnus\/flux-elements\/count$/, replacement: at('./packages/elements/src/count-only.ts') },
	{ find: /^@lesomnus\/flux-elements$/, replacement: src('elements') },
	{ find: /^@lesomnus\/flux$/, replacement: src('core') },
];
const frameworks = 'packages/elements/test/frameworks.test.ts';

export default defineConfig({
	test: {
		projects: [
			{
				resolve: { alias },
				test: { name: 'sdk', include: ['packages/*/test/**/*.test.{ts,tsx}'], exclude: [frameworks], testTimeout: 20_000 },
			},
			{
				plugins: [vue({ template: { compilerOptions: { isCustomElement: (tag) => tag.startsWith('flux-') } } }), svelte({ configFile: false })],
				resolve: {
					// Svelte has another half for servers, and `ws` nothing for browsers.
					conditions: ['browser'],
					alias: [...alias, { find: /^ws$/, replacement: at('./node_modules/ws/wrapper.mjs') }],
				},
				test: { name: 'frameworks', include: [frameworks], testTimeout: 20_000 },
			},
		],
	},
});
