// Pages with their comments in them, from nothing but Node. In Express, `page` is what
// goes into `app.get('/posts/:slug', …)`.
//
//   npm run build && FLUX_URL=http://localhost:8080 FLUX_BOARD=demo npm start -w flux-example-ssr
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { renderComments, renderCounts } from '@lesomnus/flux-server';

const flux = { url: process.env['FLUX_URL'] ?? 'http://localhost:8080', board: process.env['FLUX_BOARD'] ?? 'demo' };
const posts: Record<string, string> = { hello: 'Hello', second: 'The second post' };
/** The script, and the parts that it loads from next to it. */
const scripts = new URL('./', import.meta.resolve('@lesomnus/flux-elements/flux-elements.iife.js'));

function send(res: ServerResponse, nonce: string, title: string, body: string): void {
	res.setHeader(
		'Content-Security-Policy',
		`default-src 'none'; script-src 'self'; style-src 'nonce-${nonce}'; img-src https: ${flux.url}; connect-src ${flux.url} ${flux.url.replace(/^http/, 'ws')}`,
	);
	// Whoever is in front may keep the page for a minute, and for longer when this is away.
	res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=600');
	res.setHeader('Content-Type', 'text/html; charset=utf-8');
	res.end(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>${title}</title>
<script defer src="/flux-elements.iife.js"></script>
<body>${body}</body>
</html>`);
}

async function page(res: ServerResponse, slug: string): Promise<void> {
	const title = posts[slug]!;
	const nonce = randomBytes(16).toString('base64');
	const comments = await renderComments({
		...flux,
		room: slug,
		nonce,
		subject: { '@type': 'BlogPosting', headline: title, url: `https://example.com/posts/${slug}` },
	});
	if (comments.error) console.error(comments.error);
	send(res, nonce, title, `<h1>${title}</h1>${comments.jsonLdScript}${comments.html}<footer>The end.</footer>`);
}

async function list(res: ServerResponse): Promise<void> {
	const counts = await renderCounts({ ...flux, rooms: Object.keys(posts) });
	const items = Object.entries(posts).map(([slug, title]) => `<li><a href="/posts/${slug}">${title}</a> ${counts.html(slug)}</li>`);
	send(res, randomBytes(16).toString('base64'), 'Posts', `<h1>Posts</h1><ul>${items.join('')}</ul>`);
}

export const server = createServer((req: IncomingMessage, res) => {
	const path = req.url!.split('?')[0]!;
	const slug = /^\/posts\/(\w+)$/.exec(path)?.[1];
	const script = /^\/(flux-elements\.[\w.]+)$/.exec(path)?.[1];
	const file = async (name: string) => void res.setHeader('Content-Type', 'text/javascript').setHeader('Access-Control-Allow-Origin', '*').end(await readFile(new URL(name, scripts)));
	const done = script ? file(script) : path === '/' ? list(res) : slug && Object.hasOwn(posts, slug) ? page(res, slug) : void res.writeHead(404).end();
	done?.catch((e: unknown) => {
		console.error(e);
		res.writeHead(500).end();
	});
}).listen(Number(process.env['PORT'] ?? 5500));
