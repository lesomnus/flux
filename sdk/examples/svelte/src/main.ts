import { mount } from 'svelte';
import App from './App.svelte';

const env = import.meta.env;
mount(App, {
	target: document.getElementById('app')!,
	props: {
		url: env.VITE_FLUX_URL ?? 'http://127.0.0.1:8080',
		board: env.VITE_FLUX_BOARD ?? 'demo',
		posts: [env.VITE_FLUX_ROOM ?? 'hello', 'second'],
	},
});
