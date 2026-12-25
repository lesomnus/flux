import { useCount } from '@lesomnus/flux-react';
import { useState } from 'react';
import { Comments } from './Comments.tsx';

export interface Post {
	id: string;
	title: string;
}

/** A listing of posts, each with its number of comments, and the comments of one that is opened. */
export function Posts({ posts }: { posts: readonly Post[] }) {
	const [open, setOpen] = useState<Post | null>(null);
	if (open) {
		return (
			<>
				<button onClick={() => setOpen(null)}>All posts</button>
				<h1>{open.title}</h1>
				<Comments room={open.id} />
			</>
		);
	}
	return (
		<ul>
			{posts.map((p) => (
				<li key={p.id}>
					<button onClick={() => setOpen(p)}>{p.title}</button> <CommentCount post={p.id} />
				</li>
			))}
		</ul>
	);
}

// Each asks for its own, and the SDK makes one request of all that are on the page.
function CommentCount({ post }: { post: string }) {
	const { count } = useCount(post);
	return <small>{count ? `${count.messages} comments` : '…'}</small>;
}
