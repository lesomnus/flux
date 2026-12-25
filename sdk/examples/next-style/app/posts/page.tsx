// A server component of Next.js: app/posts/[slug]/page.tsx.
import { renderComments, renderCounts } from '@lesomnus/flux-server';
import { Comments } from './Comments.tsx';

export const revalidate = 60;

const flux = { url: process.env['FLUX_URL'] ?? 'http://localhost:8080', board: process.env['FLUX_BOARD'] ?? 'demo' };

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
	const { slug } = await params;
	const [comments, counts] = await Promise.all([
		renderComments({ ...flux, room: slug, subject: { '@type': 'BlogPosting', headline: slug } }),
		renderCounts({ ...flux, rooms: ['second', 'third'] }),
	]);
	return (
		<main>
			<h1>{slug}</h1>
			{comments.jsonLd && (
				// The script is text that nothing in it can end.
				<div hidden dangerouslySetInnerHTML={{ __html: comments.jsonLdScript }} />
			)}
			<Comments {...flux} room={slug} initial={comments.data ?? undefined} others={['second', 'third']} counts={counts.initial ?? undefined} />
			<footer>The end.</footer>
		</main>
	);
}
