// Serves index.html and the built script next to it, as any web server would.
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

const dist = new URL('../../packages/elements/dist/', import.meta.url);
const port = Number(process.env['PORT'] ?? 5174);
createServer(async (req, res) => {
	const path = (req.url ?? '/').split('?')[0]!;
	// The script loads other files next to it.
	const script = /^\/(flux-elements\.[\w.]+)$/.exec(path)?.[1];
	if (path !== '/' && !script) return void res.writeHead(404).end();
	try {
		const file = await readFile(script ? new URL(script, dist) : new URL('./index.html', import.meta.url));
		res.setHeader('Content-Type', script ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8').end(file);
	} catch {
		res.writeHead(500).end('run `npm run build` first');
	}
}).listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${port}`));
