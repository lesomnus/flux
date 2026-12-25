import { FakeServer } from './server.ts';

// `npm run fake`: a server for the examples to talk to.
const server = await new FakeServer({
	boards: [
		{ id: 'demo', preset: 'chat', publicRead: true },
		{ id: 'news', preset: 'comments', publicRead: true, write: 'writers' },
	],
	port: Number(process.env['PORT'] ?? 8080),
}).start();
console.log(`fake flux server on ${server.url}, boards: demo, news. It forgets everything when it stops.`);
