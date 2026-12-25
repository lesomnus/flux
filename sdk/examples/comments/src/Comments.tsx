import type { Message, Order } from '@lesomnus/flux';
import { useMessages, useRoom, useSend, useSession, type Writer } from '@lesomnus/flux-react';
import { type FormEvent, useState } from 'react';

const KEYS = ['👍', '❤️', '😂'];

export function Comments({ room }: { room: string }) {
	const [order, setOrder] = useState<Order>('new');
	// Reading needs no session here; opening one tells which comments are the visitor's.
	useSession();
	const { canWrite, canReact, closed, restriction } = useRoom(room);
	const list = useMessages(room, { order, limit: 20 });
	const writer = useSend(room);

	return (
		<main>
			<h1>Comments</h1>
			<label>
				Sort by{' '}
				<select value={order} onChange={(e) => setOrder(e.target.value as Order)}>
					<option value="new">newest</option>
					<option value="old">oldest</option>
					<option value="top">most reactions</option>
				</select>
			</label>
			{canWrite && <Form label="Comment" onSend={(body) => writer.send(body)} />}
			{closed && <p>Comments are closed.</p>}
			{restriction && (
				<p>
					You are {restriction.code}
					{restriction.until && ` until ${new Date(restriction.until).toLocaleString()}`}.
				</p>
			)}
			{writer.error && <p role="alert">{writer.error.message}</p>}
			{list.error && (
				<p role="alert">
					{list.error.message} <button onClick={list.refresh}>try again</button>
				</p>
			)}
			{list.loading && <p>Loading…</p>}
			<ul>
				{list.messages.map((m) => (
					<li key={m.id}>
						<Comment room={room} message={m} writer={writer} canWrite={canWrite} canReact={canReact} />
					</li>
				))}
			</ul>
			{list.hasMore && (
				<button onClick={list.loadMore} disabled={list.loadingMore}>
					Show more
				</button>
			)}
		</main>
	);
}

interface CommentProps {
	room: string;
	message: Message;
	writer: Writer;
	canWrite: boolean;
	canReact: boolean;
}

function Comment({ room, message: m, writer, canWrite, canReact }: CommentProps) {
	const [open, setOpen] = useState(false);
	return (
		<article>
			<header>
				<b>{m.sender?.name || 'Anonymous'}</b> <time dateTime={m.ts}>{new Date(m.ts).toLocaleString()}</time>
				{m.edited && ' (edited)'}
			</header>
			<p>{m.redacted ? <i>removed</i> : m.body}</p>
			{m.status === 'pending' && <small>sending…</small>}
			{m.status === 'failed' && (
				<small>
					{m.error?.message} <button onClick={() => writer.retry(m.id)}>retry</button>{' '}
					<button onClick={() => writer.discard(m.id)}>discard</button>
				</small>
			)}
			{m.status === 'sent' && (
				<footer>
					{!m.redacted &&
						KEYS.map((key) => (
							<button
								key={key}
								aria-pressed={m.myReactions.includes(key)}
								disabled={!canReact}
								onClick={() => writer.toggleReaction(m, key)}
							>
								{key} {m.reactions[key] ?? 0}
							</button>
						))}
					{m.thread === null && <button onClick={() => setOpen(!open)}>{m.replyCount} replies</button>}
					{m.mine && !m.redacted && <button onClick={() => writer.redact(m)}>delete</button>}
				</footer>
			)}
			{open && <Replies root={m.id} room={room} writer={writer} canWrite={canWrite} canReact={canReact} />}
		</article>
	);
}

function Replies({ root, ...rest }: Omit<CommentProps, 'message'> & { root: string }) {
	const { room, writer, canWrite } = rest;
	const replies = useMessages(room, { order: 'old', thread: root, limit: 20 });
	return (
		<section>
			<ul>
				{replies.messages.map((m) => (
					<li key={m.id}>
						<Comment message={m} {...rest} />
					</li>
				))}
			</ul>
			{replies.hasMore && <button onClick={replies.loadMore}>Show more</button>}
			{canWrite && <Form label="Reply" onSend={(body) => writer.send({ body, thread: root })} />}
		</section>
	);
}

function Form({ label, onSend }: { label: string; onSend: (body: string) => void }) {
	const [body, setBody] = useState('');
	const submit = (e: FormEvent) => {
		e.preventDefault();
		if (!body.trim()) return;
		onSend(body);
		setBody('');
	};
	return (
		<form onSubmit={submit}>
			<textarea aria-label={label} value={body} onChange={(e) => setBody(e.target.value)} />
			<button>{label}</button>
		</form>
	);
}
