// Stands in for Next.js: it runs the server component, sends what React makes of it, and
// has the browser take it over. An app has none of this.
import react from '@vitejs/plugin-react';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createServer as createVite } from 'vite';

const vite = await createVite({
	root: fileURLToPath(new URL('.', import.meta.url)),
	configFile: false,
	appType: 'custom',
	logLevel: 'error',
	server: { middlewareMode: true, hmr: false, ws: false },
	plugins: [react()],
	// All that the page loads, so that Vite does not find some of it later and load it again.
	optimizeDeps: { include: ['react', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
});
export const server = createServer((req, res) => {
	const slug = /^\/posts\/(\w+)$/.exec(req.url!)?.[1];
	if (!slug) return vite.middlewares(req, res, () => void res.writeHead(404).end());
	vite.ssrLoadModule('/entry-server.tsx')
		.then(({ render }) => render(slug))
		.then((html: string) => res.setHeader('Content-Type', 'text/html; charset=utf-8').end(html))
		.catch((e: unknown) => {
			console.error(e);
			res.writeHead(500).end();
		});
}).listen(Number(process.env['PORT'] ?? 5501));
server.on('close', () => void vite.close());
