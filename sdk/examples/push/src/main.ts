import { createFlux } from '@lesomnus/flux';
import { createPush, type PushStatus } from '@lesomnus/flux-push';

const env = import.meta.env;
const flux = createFlux({ url: env['VITE_FLUX_URL'] ?? 'http://127.0.0.1:8080', board: env['VITE_FLUX_BOARD'] ?? 'demo' });
// The room is in the address, where a notification leads: /?room=hello#<message>
const room = flux.room(new URLSearchParams(location.search).get('room') ?? 'hello');

const $ = <T extends HTMLElement>(q: string) => document.querySelector<T>(q)!;
const [pushButton, followButton] = [$<HTMLButtonElement>('#push'), $<HTMLButtonElement>('#follow')];

const push = createPush(flux, {
	// `npm run worker` copied it from the package to public/.
	serviceWorker: '/flux-push/flux-push-sw.js',
	url: '/?room={room}#{event}',
});

const words: Record<PushStatus, string> = {
	unsupported: 'This browser has no push messages.',
	install: 'Add this page to the Home Screen to get notifications.',
	unavailable: 'The board sends no push messages.',
	denied: 'Notifications are blocked in the settings of the browser.',
	off: '',
	on: 'Notifications come to this browser.',
};
function show(status: PushStatus): void {
	$('#status').textContent = words[status];
	pushButton.disabled = status !== 'on' && status !== 'off';
	pushButton.textContent = status === 'on' ? 'Stop notifying me' : 'Notify me';
	pushButton.onclick = () =>
		// Straight from the click, or the browser does not ask.
		(status === 'on' ? push.unsubscribe() : push.subscribe()).then(show, (e: Error) => ($('#status').textContent = e.message));
}
void push.status().then(show);

async function follow(following: boolean): Promise<void> {
	followButton.disabled = false;
	followButton.textContent = following ? 'Stop following this room' : 'Follow this room';
	followButton.onclick = () => (following ? room.unfollow() : room.follow()).then(() => follow(!following));
}
void room.following().then(follow, () => {}); // the board has no notifications

async function read(): Promise<void> {
	const { messages } = await room.messages();
	$('#messages').replaceChildren(
		...messages.map((m) => {
			const li = document.createElement('li');
			li.id = m.id;
			li.textContent = `${m.sender?.name || 'somebody'}: ${m.body}`;
			return li;
		}),
	);
	document.getElementById(location.hash.slice(1))?.scrollIntoView();
}
void read();
$<HTMLFormElement>('form').onsubmit = async (e) => {
	e.preventDefault();
	const form = e.target as HTMLFormElement;
	await room.send(String(new FormData(form).get('body')));
	form.reset();
	await read();
};
