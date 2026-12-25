// @vitest-environment jsdom
// The examples for Vue and Svelte, compiled by their own compilers. React is in elements.test.ts.
import { createFlux, type Flux } from '@lesomnus/flux';
import type { FluxComments } from '@lesomnus/flux-elements';
import { FakeServer, freshRoom, signUserToken, until } from '@lesomnus/flux-testing';
import { fireEvent } from '@testing-library/dom';
import { mount, unmount } from 'svelte';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createApp } from 'vue';
import { WebSocket } from 'ws';
import SvelteApp from '../../../examples/svelte/src/App.svelte';
import VueApp from '../../../examples/vue/src/App.vue';

const secret = 'a secret for tests, 32 bytes long';
let server: FakeServer;
let other: Flux;
beforeAll(async () => {
	vi.stubGlobal('WebSocket', WebSocket);
	server = await new FakeServer({ boards: [{ id: 'blog', publicRead: true }], keys: { test: secret } }).start();
	other = createFlux({ url: server.url, board: 'blog', seed: crypto.randomUUID() });
});
afterEach(() => document.body.replaceChildren());
afterAll(async () => {
	other.close();
	await server.stop();
});

const frameworks: Record<string, (target: HTMLElement, props: Record<string, unknown>) => () => void> = {
	Vue: (target, props) => {
		const app = createApp(VueApp, props);
		app.mount(target);
		return () => app.unmount();
	},
	Svelte: (target, props) => {
		const app = mount(SvelteApp, { target, props });
		return () => void unmount(app);
	},
};

it.each(Object.keys(frameworks))('%s sets attributes and properties, and hears events', async (name) => {
	const target = document.body.appendChild(document.createElement('div'));
	const posts = [freshRoom(), freshRoom()];
	const getToken = vi.fn(async () => signUserToken('test', secret, { sub: 'ann', name: 'Ann', exp: Math.floor(Date.now() / 1000) + 600 }));
	const stop = frameworks[name]!(target, { url: server.url, board: 'blog', posts, getToken });
	const el = target.querySelector<FluxComments>('flux-comments')!;
	expect(el.getAttribute('room')).toBe(posts[0]);
	expect(el.getAttribute('sort')).toBe('old');
	expect(el.live).toBe(true);
	expect(el.userToken).toBe(getToken);
	expect(target.querySelector('flux-count')!.plain).toBe(true);
	await until(() => el.shadowRoot!.textContent!.includes('Be the first.'));
	await until(() => el.flux?.room(posts[0]!).timeline.getSnapshot().status === 'live');
	expect(getToken).toHaveBeenCalled();
	expect(el.flux!.session.getSnapshot().participant?.name).toBe('Ann');

	await other.room(posts[0]!).send('hello from outside');
	await until(() => target.querySelector('p')!.textContent === '1 so far. hello from outside');

	const checkbox = target.querySelector<HTMLInputElement>('input[type=checkbox]')!;
	fireEvent.click(checkbox);
	await until(() => !el.live && !el.hasAttribute('live'));
	fireEvent.click(target.querySelectorAll('nav button')[1]!);
	await until(() => el.getAttribute('room') === posts[1]);
	await until(() => target.querySelector('p')!.textContent!.startsWith('0 so far.'));
	expect(target.querySelector('flux-comments')).toBe(el);
	stop();
	expect(document.querySelector('flux-comments')).toBeNull();
});
