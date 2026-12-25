import { FakeServer } from './server.ts';

// `npm run fake`: a server for the examples to talk to. It also has what the
// suite needs of a server it did not start itself; see startTarget().
const server = await new FakeServer({
	boards: [
		{ id: 'demo', preset: 'chat', publicRead: true, roomList: true, files: { upload: 'anyone' }, search: true, notifications: true },
		{ id: 'chat', preset: 'chat', roomList: true, files: { upload: 'anyone' }, search: true },
		{ id: 'comments', preset: 'comments', publicRead: true },
		{ id: 'circle', preset: 'chat', memberRooms: { create: 'anyone' }, direct: { from: 'users', anonymous: true } },
		{ id: 'news', preset: 'comments', write: 'writers' },
	],
	keys: { test: 'a secret for tests, 32 bytes long' },
	port: Number(process.env['PORT'] ?? 8080),
}).start();
console.log(`fake flux server on ${server.url}. It forgets everything when it stops.`);
