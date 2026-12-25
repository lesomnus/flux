import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import type { UserConfig } from 'vite';

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Two files with everything in them, next to the modules that tsc makes: one for
// `import`, one for a plain <script>. The console builds with this too, with a Vite of its
// own (`npm run elements` there), so nothing here may import what sdk/node_modules has.
export default {
	resolve: { alias: [
			{ find: /^@lesomnus\/flux$/, replacement: at('../core/src/index.ts') },
			{ find: /^@lesomnus\/flux-content$/, replacement: at('../content/src/index.ts') },
		] },
	build: {
		target: 'es2022',
		emptyOutDir: false,
		sourcemap: true,
		// Vite leaves the spaces in an ES library otherwise.
		rolldownOptions: { output: { minify: true } },
		lib: {
			entry: at('src/index.ts'),
			name: 'FluxElements',
			formats: ['es', 'iife'],
			fileName: (format) => (format === 'es' ? 'flux-elements.js' : 'flux-elements.iife.js'),
		},
	},
	plugins: [
		{
			name: 'size',
			writeBundle(_, bundle) {
				for (const f of Object.values(bundle)) {
					if (f.type === 'chunk') console.log(`${f.fileName}: ${(gzipSync(f.code).length / 1000).toFixed(1)} kB gzip`);
				}
			},
		},
	],
} satisfies UserConfig;
