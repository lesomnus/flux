import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import type { UserConfig } from 'vite';

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// The files that are served as they are, next to the modules that tsc makes:
//
//   flux-elements.iife.js      for a plain <script>
//   flux-elements.js           the same for `import`
//   flux-elements.<part>.js    what these two load when something needs it
//   flux-elements.all.iife.js  all of it in one file
//   flux-elements.count.iife.js, flux-elements.count.js   <flux-count> alone, small
//
// Each is built by itself, so that a part never loads the first files again. The console
// builds with this too, with a Vite of its own (`npm run elements` there), so nothing here
// may import what sdk/node_modules has.
const parts: Record<string, string> = {
	rich: 'src/rich.ts',
	poll: 'src/poll.ts',
	files: 'src/files.ts',
	bell: 'src/bell.ts',
	chat: 'src/chat-view.ts',
	panels: 'src/panels.ts',
	directs: 'src/directs-view.ts',
	pow: '../core/src/pow.ts',
	worker: '../core/src/pow-worker.ts',
};

/** Of all the sources, so that the first file asks for parts of its own build and no cache has others. */
const build = createHash('sha256');
for (const dir of ['src/', '../core/src/', '../content/src/'])
	for (const name of readdirSync(at(dir)).sort()) if (name.endsWith('.ts')) build.update(`${name}\n`).update(readFileSync(at(dir + name)));

const lib = (entry: string, files: { es?: string; iife?: string }, name = 'FluxElements') => ({
	build: {
		lib: {
			entry: at(entry),
			name,
			formats: Object.keys(files) as ('es' | 'iife')[],
			fileName: (format: string) => files[format as 'es']!,
		},
	},
});

export default {
	resolve: {
		alias: [
			{ find: /^@lesomnus\/flux$/, replacement: at('../core/src/index.ts') },
			{ find: /^@lesomnus\/flux-content$/, replacement: at('../content/src/index.ts') },
		],
	},
	define: { __FLUX_BUILD__: JSON.stringify(build.digest('hex').slice(0, 8)) },
	build: {
		target: 'es2022',
		emptyOutDir: false,
		sourcemap: true,
		// Vite leaves the spaces in an ES library otherwise.
		rolldownOptions: {
			output: { minify: true, codeSplitting: false },
			// next.ts has another way where there is none.
			checks: { emptyImportMeta: false },
		},
	},
	environments: {
		client: lib('src/index.ts', { es: 'flux-elements.js', iife: 'flux-elements.iife.js' }),
		all: { consumer: 'client', ...lib('src/all.ts', { iife: 'flux-elements.all.iife.js' }) },
		// Another name, so that it takes nothing from the elements on a page with both.
		count: { consumer: 'client', ...lib('src/count-only.ts', { es: 'flux-elements.count.js', iife: 'flux-elements.count.iife.js' }, 'FluxCount') },
		...Object.fromEntries(Object.entries(parts).map(([name, entry]) => [`part_${name}`, { consumer: 'client' as const, ...lib(entry, { es: `flux-elements.${name}.js` }) }])),
	},
	// Has `vite build` build all of them.
	builder: {},
	plugins: [
		{
			name: 'parts',
			enforce: 'pre',
			resolveId(id) {
				if (this.environment.name !== 'client') return null;
				if (id === './parts.ts') return at('src/parts.built.ts');
				return id === './pow.ts' ? at('src/pow.built.ts') : null;
			},
		},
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
