import { hydrateRoot } from 'react-dom/client';
import { Comments } from './app/posts/Comments.tsx';

const props = JSON.parse(document.getElementById('props')!.textContent!);
hydrateRoot(document.getElementById('island')!, <Comments {...props} />, {
	onRecoverableError: (e) => console.error('hydration:', e),
});
