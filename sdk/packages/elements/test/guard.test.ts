// @vitest-environment jsdom
import { configure, type FluxElement } from '@lesomnus/flux-elements';
import { FakeServer, freshRoom, until } from '@lesomnus/flux-testing';
import { configure as configureTests, fireEvent, within } from '@testing-library/dom';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

configureTests({ asyncUtilTimeout: 5_000 });
let server: FakeServer;
beforeAll(async () => {
	vi.stubGlobal('WebSocket', WebSocket);
	server = await new FakeServer({
		boards: [
			{ id: 'pow', publicRead: true, guard: { challenge: { kind: 'pow', difficulty: 15 } } },
			{ id: 'captcha', preset: 'chat', guard: { challenge: { kind: 'captcha', provider: 'turnstile', siteKey: 'site' } } },
			{ id: 'slow', preset: 'chat', guard: { slowMode: 2, dailyMessages: 2 } },
			{ id: 'hooked', preset: 'chat', guard: { newcomers: { anonymous: true }, hook: (b) => (b === 'bad' ? { action: 'reject', reason: 'Be nice.' } : { action: 'allow' }) } },
		],
	}).start();
	configure({ url: server.url });
});
beforeEach(() => localStorage.clear());
afterEach(() => {
	document.body.replaceChildren();
	document.documentElement.lang = 'en';
});
afterAll(() => server.stop());

function put(tag: string, board: string) {
	document.body.insertAdjacentHTML('beforeend', `<${tag} board="${board}" room="${freshRoom()}"></${tag}>`);
	const el = document.body.lastElementChild as FluxElement;
	return { el, ui: within(el.shadowRoot!.lastElementChild as HTMLElement) };
}
async function write(ui: ReturnType<typeof within>, label: string, text: string) {
	const field = (await ui.findByLabelText(label)) as HTMLTextAreaElement;
	fireEvent.input(field, { target: { value: text } });
	fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
	return field;
}

it('comments do proof of work from the first letter on, and say so', async () => {
	const { el, ui } = put('flux-comments', 'pow');
	await ui.findByText('No comments yet. Write the first one.');
	const field = (await ui.findByLabelText('Write a comment')) as HTMLTextAreaElement;
	expect(ui.queryByText(/robot/)).toBeNull();
	fireEvent.input(field, { target: { value: 'f' } });
	await ui.findByText('Checking that you are not a robot…');
	expect(ui.getByRole('progressbar', { name: /robot/ })).toBeTruthy();
	fireEvent.input(field, { target: { value: 'first' } });
	fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
	await ui.findByText('first', { selector: '.body' });
	await until(() => ui.queryByText(/robot/) === null);
	expect(el.flux!.proof.getSnapshot().status).toBe('none');
});

it('without a captcha to show it says that it failed', async () => {
	const { ui } = put('flux-chat', 'captcha');
	await write(ui, 'Write a message', 'hello');
	await ui.findByText('It could not be checked that you are not a robot. Try again.');
});

it('a captcha shows in the page, where one writes, and may be tried again', async () => {
	const { el, ui } = put('flux-chat', 'captcha');
	const asked: { container: HTMLElement; solve: (t: string) => void }[] = [];
	configure({
		captcha: ({ provider, siteKey, container }) =>
			new Promise((solve) => {
				container.textContent = `${provider} ${siteKey}`;
				asked.push({ container, solve });
			}),
	});
	const field = await write(ui, 'Write a message', 'hello');
	await ui.findByText('Show that you are not a robot, and this is sent.');
	expect(asked[0]!.container.parentNode).toBe(el);
	expect(el.querySelector('[slot=captcha]')!.textContent).toBe('turnstile site');
	// Nobody has to: what they wrote is given back.
	fireEvent.click(within(el.shadowRoot!.querySelector('.checks') as HTMLElement).getByRole('button', { name: 'Cancel' }));
	await ui.findByText('It could not be checked that you are not a robot. Try again.');
	expect(field.value).toBe('hello');
	expect(el.querySelector('[slot=captcha]')).toBeNull();
	fireEvent.keyDown(field, { key: 'Enter' });
	await until(() => asked[1]);
	asked[1]!.solve('good');
	await until(() => el.shadowRoot!.querySelector('.log .body')?.textContent === 'hello' && ui.queryByText(/robot/) === null);
	configure({ captcha: undefined });
});

it('slow mode is counted down, and what one writes meanwhile stays', async () => {
	const { el, ui } = put('flux-chat', 'slow');
	await ui.findByText('2 seconds between messages here.');
	await write(ui, 'Write a message', 'one');
	await ui.findByText(/You can write again in [12] seconds?\./, { selector: 'p' });
	expect(ui.getByRole('button', { name: 'Send' }).getAttribute('aria-disabled')).toBe('true');
	const requests = server.frames.length + server.requests.length;
	const field = await write(ui, 'Write a message', 'two');
	expect(field.value).toBe('two');
	expect(server.frames.length + server.requests.length).toBeLessThanOrEqual(requests + 1); // typing
	await ui.findByText('2 seconds between messages here.');
	fireEvent.keyDown(field, { key: 'Enter' });
	await until(() => el.shadowRoot!.querySelectorAll('.log .body').length === 2);
	await ui.findByText(/You can write again/, { selector: 'p' });
	await ui.findByText('2 seconds between messages here.');
	await write(ui, 'Write a message', 'three');
	await ui.findByText(/You have written as much as you can today\. You can write again in \d+ (hours?|minutes?|seconds?)\./);
	await until(() => field.value === 'three');
	expect(ui.queryByRole('alert')).toBeNull();
	el.setAttribute('lang', 'ko');
	await ui.findByText(/오늘 쓸 수 있는 만큼 다 썼어요\. .+ 뒤에 다시 쓸 수 있어요\./);
});

it('says why a message was refused, in the words of the site too', async () => {
	const { ui } = put('flux-chat', 'hooked');
	await write(ui, 'Write a message', 'https://example.com');
	await ui.findByText('You are new here, and cannot send links yet.');
	await write(ui, 'Write a message', 'bad');
	await ui.findByText('Be nice.');
});
