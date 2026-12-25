// The service worker, in a context that has what one has.
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const code = readFileSync(new URL('../flux-push-sw.js', import.meta.url), 'utf8');
const site = 'https://site.example';

function worker(settings: Record<string, string> = {}, { language = 'en-US', windows = [] as any[], answer = undefined as unknown } = {}) {
	const on: Record<string, (e: any) => void> = {};
	const shown: any[] = [];
	const self = {
		location: new URL(`${site}/flux-push/flux-push-sw.js?${new URLSearchParams({ url: '/posts/{room}#{event}', ...settings })}`),
		navigator: { language },
		addEventListener: (type: string, l: (e: any) => void) => (on[type] = l),
		registration: { scope: `${site}/flux-push/`, showNotification: async (title: string, o: object) => shown.push({ title, ...o }) },
		clients: { matchAll: async () => windows, openWindow: vi.fn() },
		skipWaiting: vi.fn(),
	};
	const fetch = vi.fn(async () => {
		if (answer instanceof Error) throw answer;
		return { ok: true, json: async () => ({ events: [answer] }) };
	});
	runInNewContext(code, { self, fetch, URL, AbortController, setTimeout, clearTimeout });
	const fire = async (type: string, e: object) => {
		let done: unknown;
		on[type]!({ ...e, waitUntil: (p: unknown) => (done = p) });
		await done;
	};
	return {
		self,
		fetch,
		push: async (data: unknown) => {
			await fire('push', { data: data === undefined ? null : { json: () => (typeof data === 'string' ? JSON.parse(data) : data) } });
			return shown.at(-1);
		},
		click: (data: object) => fire('notificationclick', { notification: { close: () => {}, data } }),
	};
}
const m = { v: 1, board: 'blog', room: 'a/b 글', event: 'e1', seq: 7, reason: 'reply', count: 1 };

it('shows one for each room, with the text or without', async () => {
	const w = worker({ icon: `${site}/i.png` });
	expect(await w.push(m)).toMatchObject({ title: 'New reply', body: 'Open to read it', tag: 'flux:blog:a/b 글', icon: `${site}/i.png`, data: { room: 'a/b 글', event: 'e1' } });
	expect(await w.push({ ...m, reason: 'mention', count: 3, from: 'Ann', text: 'hey' })).toMatchObject({ title: 'Ann mentioned you', body: 'hey\nand 2 more messages' });
	expect(w.fetch).not.toHaveBeenCalled();
	expect(await worker({}, { language: 'ko-KR' }).push({ ...m, from: 'Ann', text: '안녕' })).toMatchObject({ title: 'Ann님이 답글을 남겼습니다', body: '안녕' });
});

it('always shows something', async () => {
	for (const data of [undefined, 'no json', {}, { ...m, v: 2 }, { ...m, reason: 'constructor' }, 'null']) {
		expect((await worker().push(data)).title).toBe('New message');
	}
});

it('reads the message on a public board, unless it is gone', async () => {
	const event = { id: 'e1', sender: { name: 'Bob' }, body: 'x'.repeat(300) };
	const w = worker({ api: 'https://flux.example/' }, { answer: event });
	expect(await w.push(m)).toMatchObject({ title: 'Bob replied to you', body: `${'x'.repeat(200)}…` });
	expect(w.fetch.mock.calls[0]).toMatchObject(['https://flux.example/v1/boards/blog/rooms/a%2Fb%20%EA%B8%80/events?view=log&after=6&limit=1', { credentials: 'omit' }]);
	for (const answer of [{ ...event, id: 'e2' }, { ...event, held: true }, { ...event, redacted: true }, undefined, new Error('offline')]) {
		expect(await worker({ api: 'https://flux.example' }, { answer }).push(m)).toMatchObject({ title: 'New reply', body: 'Open to read it' });
	}
});

it('goes to the page that is open, or opens it', async () => {
	const page = { url: `${site}/posts/a%2Fb%20%EA%B8%80#other`, focus: vi.fn(), postMessage: vi.fn() };
	const other = { url: `${site}/posts/a`, focus: vi.fn(), postMessage: vi.fn() };
	const w = worker({}, { windows: [other, page] });
	await w.click(m);
	expect(page.focus).toHaveBeenCalled();
	expect(page.postMessage.mock.calls[0]![0]).toMatchObject({ type: 'flux-push:open', url: `${site}/posts/a%2Fb%20%EA%B8%80#e1`, event: 'e1' });
	expect(other.postMessage).not.toHaveBeenCalled();
	expect(w.self.clients.openWindow).not.toHaveBeenCalled();
	const closed = worker({ url: '/{+room}?m={event}&b={board}' });
	await closed.click(m);
	expect(closed.self.clients.openWindow).toHaveBeenCalledWith(`${site}/a/b%20%EA%B8%80?m=e1&b=blog`);
});

it('never leaves the site', async () => {
	for (const [url, room] of [['{+room}', '//evil.example/x'], ['{+room}', 'https://evil.example'], ['{room}', 'javascript:alert(1)'], ['https://evil.example/{room}', 'x']] as const) {
		const w = worker({ url });
		await w.click({ ...m, room });
		const [to] = w.self.clients.openWindow.mock.calls[0]!;
		expect(new URL(to).origin).toBe(site);
	}
});
