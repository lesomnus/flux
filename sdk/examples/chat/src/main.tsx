import { createFlux } from '@lesomnus/flux';
import { FluxProvider } from '@lesomnus/flux-react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Chat } from './Chat.tsx';

const env = import.meta.env;
const flux = createFlux({
	url: env.VITE_FLUX_URL ?? 'http://127.0.0.1:8080',
	board: env.VITE_FLUX_BOARD ?? 'demo',
	name: `guest-${Math.floor(Math.random() * 1000)}`,
});

createRoot(document.getElementById('root')!).render(
	<StrictMode>
		<FluxProvider flux={flux}>
			<Chat room={env.VITE_FLUX_ROOM ?? 'hello'} />
		</FluxProvider>
	</StrictMode>,
);
