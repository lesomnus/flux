// Serves index.html and the built script next to it, as any web server would.
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

const files: Record<string, [URL, string]> = {
	'/': [new URL('./index.html', import.meta.url), 'text/html; charset=utf-8'],
	'/flux-elements.iife.js': [
		new URL('../../packages/elements/dist/flux-elements.iife.js', import.meta.url),
		'text/javascript; charset=utf-8',
	],
};
const port = Number(process.env['PORT'] ?? 5174);
createServer(async (req, res) => {
	const file = files[(req.url ?? '/').split('?')[0]!];
	if (!file) return void res.writeHead(404).end();
	try {
		res.setHeader('Content-Type', file[1]).end(await readFile(file[0]));
	} catch {
		res.writeHead(500).end('run `npm run build` first');
	}
}).listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${port}`));
