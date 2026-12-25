import { fileURLToPath } from 'node:url';
import type { UserConfig } from 'vite';

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Puts what render.ts draws with into it, over the module that tsc made, so that a backend
// installs this package and nothing else.
export default {
	resolve: {
		alias: [
			{ find: '@lesomnus/flux-elements/static', replacement: at('../elements/src/static.ts') },
			// What is loaded later in a page is not for here.
			{ find: /^\.\/parts\.ts$/, replacement: at('../elements/src/parts.none.ts') },
			{ find: /^@lesomnus\/flux-content$/, replacement: at('../content/src/index.ts') },
			{ find: /^@lesomnus\/flux$/, replacement: at('../core/src/index.ts') },
		],
	},
	build: {
		target: 'es2023',
		emptyOutDir: false,
		sourcemap: true,
		minify: false,
		ssr: true,
		rolldownOptions: { output: { codeSplitting: false } },
		lib: { entry: at('src/render.ts'), formats: ['es'], fileName: () => 'render.js' },
	},
} satisfies UserConfig;
