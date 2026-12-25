import { createApp } from 'vue';
import App from './App.vue';

const env = import.meta.env;
createApp(App, {
	url: env.VITE_FLUX_URL ?? 'http://127.0.0.1:8080',
	board: env.VITE_FLUX_BOARD ?? 'demo',
	posts: [env.VITE_FLUX_ROOM ?? 'hello', 'second'],
}).mount('#app');
