import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// `npm run dev` against a control plane somewhere. Without a roster it believes
// what FLUX_DEV_AS says (`@acme/admin`), and FLUX_DEV_COOKIE is a session of one
// that has a roster.
const control = process.env.FLUX_DEV_CONTROL ?? 'http://127.0.0.1:18080';
const headers: Record<string, string> = {};
if (process.env.FLUX_DEV_AS) headers.authorization = `Plain ${process.env.FLUX_DEV_AS}`;
if (process.env.FLUX_DEV_COOKIE) headers.cookie = process.env.FLUX_DEV_COOKIE;
const target = { target: control, changeOrigin: true, secure: false, headers };

export default defineConfig({
	plugins: [react()],
	// `gen` is a link to what control/ generates, and finds its imports here.
	resolve: {
		preserveSymlinks: true,
		// The source of the package in this repository: it has no dependencies, so it needs no
		// `npm ci` and no build of its own.
		alias: { '@lesomnus/flux-admin': fileURLToPath(new URL('../sdk/packages/admin/src/index.ts', import.meta.url)) },
	},
	server: { proxy: { '^/flux\\.': target, '/oidc': target, '/console.json': target } },
	build: { target: 'es2023', chunkSizeWarningLimit: 700 },
	test: {
		environment: 'jsdom',
		include: ['test/**/*.test.{ts,tsx}'],
		setupFiles: ['test/setup.ts'],
		restoreMocks: true,
	},
});
