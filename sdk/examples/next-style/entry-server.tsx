import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { Comments } from './app/posts/Comments.tsx';
import Page from './app/posts/page.tsx';

/** What Next.js sends for the client components of a page: their props. */
function propsOf(el: ReactElement<{ children?: unknown }>): object {
	return ([el.props.children].flat() as ReactElement<object>[]).find((c) => c?.type === Comments)!.props;
}

export async function render(slug: string): Promise<string> {
	const page = await Page({ params: Promise.resolve({ slug }) });
	const props = propsOf(page);
	// React hydrates the one part that has state; the rest is only markup.
	const inside = renderToString(<Comments {...(props as Parameters<typeof Comments>[0])} />);
	const all = renderToString(page).replace(inside, () => `<div id="island">${inside}</div>`);
	const json = JSON.stringify(props).replaceAll('<', '\\u003c');
	return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${slug}</title><body>${all}<script type="application/json" id="props">${json}</script><script type="module" src="/entry-client.tsx"></script></body></html>`;
}
