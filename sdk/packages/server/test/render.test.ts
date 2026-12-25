import { createFlux, type Flux, type InitialRoom } from '@lesomnus/flux';
import { renderComments, renderCounts } from '@lesomnus/flux-server';
import { FakeServer } from '@lesomnus/flux-testing';
import { afterAll, beforeAll, expect, it } from 'vitest';

// It has no types.
const { JSDOM } = (await import('jsdom' as string)) as { JSDOM: new (html: string) => { window: { document: Document } } };

const server = new FakeServer({
	boards: [{ id: 'blog', preset: 'comments', publicRead: true }, { id: 'chat', preset: 'chat' }],
});
const clients: Flux[] = [];
const visitor = (name: string) => {
	const flux = createFlux({ url: server.url, board: 'blog', seed: `seed-${name}`, name });
	clients.push(flux);
	return flux;
};
const where = () => ({ url: server.url, board: 'blog' });

beforeAll(() => server.start());
afterAll(async () => {
	for (const c of clients) c.close();
	await server.stop();
});

/** What a browser makes of it, with the shadow root as an element of its own. */
function parse(html: string) {
	const { document } = new JSDOM(`<!doctype html><body>${html}</body>`).window;
	const tag = document.querySelector('flux-comments')!;
	const template = tag.querySelector('template')!;
	return { document, tag, shadow: template.content, text: (s: string) => template.content.querySelector(s)?.textContent };
}

it('draws the comments with their replies, as the element would', async () => {
	const ada = visitor('Ada').room('post');
	const first = await ada.send('See https://example.com/a?b=1&c=2 for more.');
	await visitor('Grace').room('post').send({ body: 'A reply', thread: first.id });
	await visitor('Grace').room('post').react(first, '👍');
	const gone = await ada.send('to be gone');
	await ada.redact(gone);

	const out = await renderComments({ ...where(), room: 'post', attributes: { theme: 'dark' }, nonce: 'abc"' });
	expect(out.error).toBeNull();
	const { tag, shadow, text } = parse(out.html);
	expect(Object.fromEntries([...tag.attributes].map((a) => [a.name, a.value]))).toEqual({ url: server.url, board: 'blog', theme: 'dark', room: 'post', lang: 'en' });
	expect(text('[part=title]')).toBe('2 comments');
	expect([...shadow.querySelectorAll('.body')].map((e) => e.textContent)).toEqual(['See https://example.com/a?b=1&c=2 for more.', 'A reply']);
	expect(shadow.querySelector('.body a')!.getAttribute('href')).toBe('https://example.com/a?b=1&c=2');
	expect([...shadow.querySelectorAll('[part=author]')].map((e) => e.textContent)).toEqual(['Ada', 'Ada', 'Grace']);
	expect(shadow.querySelector('.replies .body')!.textContent).toBe('A reply');
	expect(text('.chip')).toBe('👍 1');
	expect(text('.state')).toBe('This was deleted.');
	expect(shadow.querySelector('[style]')).toBeNull(); // a strict policy forbids it
	expect([...shadow.querySelectorAll('style')].every((s) => s.nonce === 'abc"' || s.getAttribute('nonce') === 'abc"')).toBe(true);
	expect(shadow.querySelector('form')!.getAttribute('method')).toBe('dialog');

	expect(out.jsonLd).toMatchObject({
		'@type': 'WebPage',
		commentCount: 2,
		comment: [{
			'@type': 'Comment',
			text: first.body,
			datePublished: first.ts,
			author: { '@type': 'Person', name: 'Ada' },
			commentCount: 1,
			interactionStatistic: { userInteractionCount: 1 },
			comment: [{ text: 'A reply', author: { name: 'Grace' } }],
		}],
	});
	expect((out.jsonLd as { comment: unknown[] }).comment).toHaveLength(1);
	// It passes through JSON, and begins a list.
	const initial = JSON.parse(tag.querySelector('script')!.textContent!) as InitialRoom;
	expect(initial).toEqual(out.data);
	const asked = server.requests.length;
	const flux = createFlux({ url: server.url, board: 'blog', publicRead: true });
	const room = flux.room('post');
	expect(room.prime(initial)).toBe(true);
	const list = room.list({ initial });
	await list.load();
	expect(list.getSnapshot()).toMatchObject({ status: 'ready', messages: [{ id: gone.id }, { id: first.id, replyCount: 1 }] });
	expect(room.state.getSnapshot()).toMatchObject({ canWrite: true, info: { messages: 2 } });
	expect(room.state.getSnapshot()).toEqual(room.preview(initial));
	expect(server.requests.length).toBe(asked);
	// What is old is shown, and read again.
	const old = room.list({ initial: { ...initial, at: 0 } });
	expect(old.getSnapshot().messages).toHaveLength(2);
	await old.load();
	expect(server.requests.length).toBe(asked + 1);
	// Of another room, order or board it is nothing.
	expect(room.list({ initial, order: 'top' }).getSnapshot().messages).toEqual([]);
	expect(flux.room('other').list({ initial }).getSnapshot().messages).toEqual([]);
	expect(room.prime({ ...initial, board: 'x' })).toBe(false);
	flux.close();
});

const hostile = [
	'<script>alert(1)</script>',
	'</template></flux-comments><img src=x onerror=alert(1)>',
	'</script><script>alert(1)</script><!--',
	'"><svg/onload=alert(1)>\'"`',
	'https://example.com/"onmouseover="alert(1) https://e.com/\'><b>',
	'javascript:alert(1) data:text/html,<b>',
	'{{constructor}} ${1} &lt;b&gt; &#60;b&#62;',
	'</textarea></style></title><plaintext>',
	'\u2028\u2029\u0001]]>',
];

it('lets nothing out of a text, a name, a reaction or a file', async () => {
	const post = visitor('x').room('hostile');
	for (const h of hostile) {
		const m = await visitor(h).room('hostile').send(h);
		await visitor(h).room('hostile').send({ body: h, thread: m.id });
		await post.react(m, '"><i onclick=alert(1)>').catch(() => {});
	}
	const { html, jsonLd, jsonLdScript } = await renderComments({ ...where(), room: 'hostile', limit: 50, replies: 50 });
	const { document, tag, shadow } = parse(html + jsonLdScript);
	const bodies = [...shadow.querySelectorAll('.body')].map((e) => e.textContent);
	expect(bodies.sort()).toEqual([...hostile, ...hostile].sort());
	const names = new Set([...shadow.querySelectorAll('[part=author]')].map((e) => e.textContent));
	expect(names.size).toBeGreaterThan(5);

	const all = [...document.querySelectorAll('*'), ...shadow.querySelectorAll('*')];
	const allowed = new Set('html head body flux-comments template style noscript div section h2 select option form textarea button span ol li time a p script svg path'.split(' '));
	expect(all.map((e) => e.localName).filter((n) => !allowed.has(n))).toEqual([]);
	for (const e of all) {
		for (const { name, value } of e.attributes) {
			expect(name).not.toMatch(/^on/);
			if (name === 'href' || name === 'src') expect(value).toMatch(/^https?:\/\//);
		}
	}
	// Both scripts are data, whole, and say what was meant.
	const scripts = [...document.querySelectorAll('script')];
	expect(scripts.map((s) => s.type)).toEqual(['application/json', 'application/ld+json']);
	expect(tag.children).toHaveLength(2);
	expect(JSON.parse(scripts[1]!.textContent!)).toEqual(jsonLd);
	const said = JSON.stringify(JSON.parse(scripts[0]!.textContent!));
	for (const h of hostile) expect(said).toContain(JSON.stringify(h).slice(1, -1));
});

it('does not take attributes that do something', async () => {
	for (const attributes of [{ onclick: 'x' }, { 'a b': 'x' }, { 'x><b': '' }] as Record<string, string>[]) {
		await expect(renderComments({ ...where(), room: 'post', attributes })).rejects.toThrow(TypeError);
	}
	const { html } = await renderComments({ ...where(), room: 'post', attributes: { label: '"><script>' }, strings: { reply: '<b>' } });
	expect(parse(html).text('h2')).toBe('"><script>');
	expect(parse(html).shadow.querySelector('b')).toBeNull();
});

it('speaks the language that is asked for, and keeps what the page is about', async () => {
	const { html, jsonLd } = await renderComments({ ...where(), room: 'post', lang: 'ko', subject: { '@type': 'BlogPosting', headline: 'H' } });
	expect(parse(html).text('h2')).toBe('댓글 2개');
	expect(jsonLd).toMatchObject({ '@type': 'BlogPosting', headline: 'H', commentCount: 2 });
});

it('is the tag alone while flux is away, and says no to a board that is not public', async () => {
	server.failRequests(9);
	const out = await renderComments({ ...where(), room: 'post', publicUrl: 'https://flux.example' });
	server.failRequests(0);
	expect(out).toMatchObject({ data: null, jsonLd: null, jsonLdScript: '', html: '<flux-comments url="https://flux.example" board="blog" room="post" lang="en"></flux-comments>' });
	expect(out.error).toBeInstanceOf(Error);
	const never = (_: unknown, init?: RequestInit) => new Promise<Response>((_, no) => init!.signal!.addEventListener('abort', () => no(init!.signal!.reason)));
	expect((await renderComments({ ...where(), room: 'post', timeout: 20, fetch: never as typeof fetch })).error).toMatchObject({ name: 'TimeoutError' });
	await expect(renderComments({ ...where(), board: 'chat', room: 'r' })).rejects.toThrow('public_read');
	await expect(renderCounts({ ...where(), board: 'chat', rooms: ['r'] })).rejects.toThrow('public_read');
	await expect(renderComments({ ...where(), room: '..' })).rejects.toThrow(TypeError);
});

it('is an empty list for a room that nobody wrote to', async () => {
	const { html, jsonLd } = await renderComments({ ...where(), room: 'none' });
	expect(parse(html).text('.center')).toBe('No comments yet. Write the first one.');
	expect(jsonLd).toEqual({ '@context': 'https://schema.org', '@type': 'WebPage', commentCount: 0 });
});

it('counts many rooms, a hundred at a time', async () => {
	const asked = server.requests.length;
	const rooms = ['post', ...Array.from({ length: 150 }, (_, i) => `r&${i}`)];
	const counts = await renderCounts({ ...where(), rooms });
	expect(server.requests.length - asked).toBe(2);
	expect(counts.count('post')).toBe(2);
	expect(counts.count('r&1')).toBe(0);
	expect(counts.count('nobody asked')).toBeNull();
	expect(counts.html('post')).toBe(`<flux-count url="${server.url}" board="blog" room="post" lang="en">2 comments</flux-count>`);
	expect(counts.html('r&1')).toContain('room="r&amp;1" lang="en">0 comments<');
	expect((await renderCounts({ ...where(), rooms: ['post'], plain: true })).html('post')).toContain('plain="">2<');

	const flux = createFlux({ url: server.url, board: 'blog', publicRead: true });
	const before = server.requests.length;
	expect(flux.primeCounts(counts.initial!)).toBe(true);
	expect(flux.countList(['post']).getSnapshot()).toMatchObject({ status: 'ready', counts: [{ messages: 2 }] });
	expect(server.requests.length).toBe(before);
	flux.close();
});
