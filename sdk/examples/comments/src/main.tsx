import { createFlux } from '@lesomnus/flux';
import { FluxProvider } from '@lesomnus/flux-react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Boundary } from './Boundary.tsx';
import { Posts } from './Posts.tsx';

const env = import.meta.env;
const flux = createFlux({
	url: env.VITE_FLUX_URL ?? 'http://127.0.0.1:8080',
	board: env.VITE_FLUX_BOARD ?? 'demo',
	publicRead: true,
});

const posts = [env.VITE_FLUX_ROOM ?? 'hello', 'second', 'third'].map((id) => ({ id, title: `Post ${id}` }));

createRoot(document.getElementById('root')!).render(
	<StrictMode>
		<Boundary fallback={<p>The comments cannot be shown.</p>}>
			<FluxProvider flux={flux}>
				<Posts posts={posts} />
			</FluxProvider>
		</Boundary>
	</StrictMode>,
);
