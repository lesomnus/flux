'use client';
// What it draws first is what the server drew, from the same data.
import { createFlux, type InitialCounts, type InitialRoom } from '@lesomnus/flux';
import { FluxProvider, useCount, useMessages, useRoom, useSend } from '@lesomnus/flux-react';
import { type FormEvent, useState } from 'react';

interface Props {
	url: string;
	board: string;
	room: string;
	initial: InitialRoom | undefined;
	others: string[];
	counts: InitialCounts | undefined;
}

export function Comments({ url, board, room, initial, others, counts }: Props) {
	const [flux] = useState(() => createFlux({ url, board, publicRead: true }));
	return (
		<FluxProvider flux={flux}>
			<List room={room} initial={initial} />
			<ul>
				{others.map((r) => (
					<Other key={r} room={r} counts={counts} />
				))}
			</ul>
		</FluxProvider>
	);
}

function List({ room, initial }: Pick<Props, 'room' | 'initial'>) {
	const { info, canWrite } = useRoom(room, { initial });
	const { messages, loading, hasMore, loadMore } = useMessages(room, { limit: 20, initial });
	return (
		<section>
			<h2>{info?.messages ?? '…'} comments</h2>
			{canWrite && <Form room={room} />}
			{loading && messages.length === 0 && <p>Loading…</p>}
			<ol>
				{messages.map((m) => (
					<li key={m.id}>
						{/* The server has another time zone, and would write another day. */}
						<b>{m.sender?.name}</b> <time dateTime={m.ts}>{m.ts.slice(0, 10)}</time>
						<p>{m.redacted ? <i>removed</i> : m.body}</p>
						{initial?.threads[m.id] && <Replies room={room} root={m.id} initial={initial} />}
					</li>
				))}
			</ol>
			{hasMore && <button onClick={loadMore}>More</button>}
		</section>
	);
}

function Replies({ room, root, initial }: { room: string; root: string; initial: InitialRoom }) {
	const { messages } = useMessages(room, { order: 'old', thread: root, limit: 20, initial });
	return (
		<ol>
			{messages.map((m) => (
				<li key={m.id}>
					<b>{m.sender?.name}</b> {m.body}
				</li>
			))}
		</ol>
	);
}

function Other({ room, counts }: { room: string; counts: InitialCounts | undefined }) {
	const { count } = useCount(room, { initial: counts });
	return (
		<li>
			{room}: {count?.messages ?? '…'}
		</li>
	);
}

function Form({ room }: { room: string }) {
	const { send } = useSend(room);
	const [body, setBody] = useState('');
	const submit = (e: FormEvent) => {
		e.preventDefault();
		if (body.trim()) void send(body);
		setBody('');
	};
	return (
		<form onSubmit={submit}>
			<textarea aria-label="Comment" value={body} onChange={(e) => setBody(e.target.value)} />
			<button>Post</button>
		</form>
	);
}
