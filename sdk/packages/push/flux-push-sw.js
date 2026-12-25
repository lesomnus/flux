// The service worker of @lesomnus/flux-push: it shows what flux pushes, and opens the
// page when that is clicked. Copy it to the site's own origin, to a directory of its
// own such as /flux-push/, so that it does not take the place of another one. It is a
// plain script with nothing to build, and `createPush` gives it these settings as the
// query of its address:
//
//   url    where a message is: a template with {room}, {event}, {board} and {+room},
//          which leaves the slashes of a name as they are
//   api    the message server, to show the text of a message on a board with public reads
//   icon   an image for the notification
'use strict';

const settings = new URL(self.location.href).searchParams;
const origin = self.location.origin;

const words = {
	en: {
		mention: (who) => (who ? `${who} mentioned you` : 'You were mentioned'),
		reply: (who) => (who ? `${who} replied to you` : 'New reply'),
		follow: (who) => (who ? `New message from ${who}` : 'New message'),
		more: (n) => (n === 1 ? 'and 1 more message' : `and ${n} more messages`),
		open: 'Open to read it',
	},
	ko: {
		mention: (who) => (who ? `${who}님이 나를 언급했습니다` : '나를 언급한 메시지가 있습니다'),
		reply: (who) => (who ? `${who}님이 답글을 남겼습니다` : '새 답글이 있습니다'),
		follow: (who) => (who ? `${who}님의 새 메시지` : '새 메시지가 있습니다'),
		more: (n) => `외 ${n}개의 메시지`,
		open: '눌러서 확인하세요',
	},
};
const say = words[(self.navigator.language || 'en').slice(0, 2)] || words.en;

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('push', (event) => event.waitUntil(show(event.data)));

self.addEventListener('notificationclick', (event) => {
	event.notification.close();
	event.waitUntil(go(event.notification.data || {}));
});

/** A browser takes the permission away from who shows nothing, so something always is. */
async function show(data) {
	let m = {};
	try {
		m = data.json() || {};
	} catch {
		// Not from flux, or empty.
	}
	if (m.v !== 1) m = {};
	const { from, text } = m.text || m.from ? m : await look(m);
	const title = (say[Object.hasOwn(say, m.reason) ? m.reason : 'follow'] || say.follow)(from);
	const rest = m.count > 1 ? say.more(m.count - 1) : '';
	await self.registration.showNotification(title, {
		body: [text, rest].filter(Boolean).join('\n') || say.open,
		// One for each room: a later one takes its place.
		tag: `flux:${m.board || ''}:${m.room || ''}`,
		renotify: true,
		icon: settings.get('icon') || undefined,
		data: { board: m.board, room: m.room, event: m.event, seq: m.seq, reason: m.reason },
	});
}

/** The message itself, where anybody may read it. */
async function look(m) {
	const api = settings.get('api');
	if (!api || !m.room || !(m.seq > 0)) return {};
	const path = `/v1/boards/${encodeURIComponent(m.board)}/rooms/${encodeURIComponent(m.room)}/events`;
	const stop = new AbortController();
	const timer = setTimeout(() => stop.abort(), 3000);
	try {
		const res = await fetch(`${api.replace(/\/+$/, '')}${path}?view=log&after=${m.seq - 1}&limit=1`, {
			credentials: 'omit',
			signal: stop.signal,
		});
		const e = res.ok ? (await res.json()).events[0] : undefined;
		if (!e || e.id !== m.event || e.held || e.redacted) return {};
		const letters = Array.from(e.body || '');
		return { from: e.sender && e.sender.name, text: letters.length > 200 ? `${letters.slice(0, 200).join('')}…` : letters.join('') };
	} catch {
		return {};
	} finally {
		clearTimeout(timer);
	}
}

/** Where a message is. Never at another site, whatever the name of a room does to the template. */
function placeOf(m) {
	const home = new URL(self.registration.scope);
	const template = settings.get('url');
	if (!template || !m.room) return new URL('/', home);
	const filled = template.replace(/\{(\+?)(room|event|board)\}/g, (_, raw, name) => {
		const v = encodeURIComponent(m[name] || '');
		return raw ? v.replace(/%2F/gi, '/') : v;
	});
	try {
		const url = new URL(filled, origin);
		if (url.origin === origin) return url;
	} catch {
		// Below.
	}
	return new URL('/', home);
}

const bare = (url) => url.replace(/#.*$/, '');

async function go(m) {
	const url = placeOf(m).href;
	const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
	const there = windows.find((w) => bare(w.url) === bare(url));
	if (there) {
		// The page moves to the message by itself: a worker cannot move one it does not control.
		there.postMessage({ type: 'flux-push:open', url, ...m });
		try {
			return await there.focus();
		} catch {
			return undefined;
		}
	}
	return self.clients.openWindow(url);
}
