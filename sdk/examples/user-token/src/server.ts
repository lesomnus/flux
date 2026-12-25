import { createServer } from 'node:http';
import { userTokenRoute } from './route.ts';

// `npm run build` and `npm run fake` in sdk/ first, then `npm start` here and
//   curl -H 'Cookie: user=ada' http://127.0.0.1:3000/api/flux-token
// The key is the one the fake knows. A site makes its own with `npx flux-keygen`.
const key = {
	key: process.env['FLUX_KEY'] ?? 'a secret for tests, 32 bytes long',
	kid: process.env['FLUX_KEY_ID'] ?? 'test',
	alg: 'HS256',
} as const;

// Stands in for the site's sessions. Believing a cookie like this is for a demo only.
const token = userTokenRoute(key, (req) => {
	const id = /(?:^|; )user=(\w+)/.exec(req.headers.cookie ?? '')?.[1];
	return id ? { id, name: id, staff: id === 'ada' } : null;
});

createServer((req, res) => {
	if (req.method === 'GET' && req.url === '/api/flux-token') void token(req, res);
	else res.writeHead(404).end();
}).listen(3000, '127.0.0.1', () => console.log('http://127.0.0.1:3000/api/flux-token'));
