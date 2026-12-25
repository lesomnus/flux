import type { Message } from '@lesomnus/flux';
import { usePresence, useSend, useTimeline, useTyping, type Writer } from '@lesomnus/flux-react';
import { type FormEvent, memo, useEffect, useRef, useState } from 'react';

export function Chat({ room: name }: { room: string }) {
	const { messages, status, error, hasMore, loadingMore, loadMore, headSeq, room } = useTimeline(name);
	const { typing, setTyping } = useTyping(name);
	const count = usePresence(name);
	const writer = useSend(name);
	const end = useRef<HTMLDivElement>(null);
	const [body, setBody] = useState('');

	const last = messages.at(-1)?.id;
	useEffect(() => end.current?.scrollIntoView(), [last]);
	useEffect(() => {
		if (headSeq > 0) room.markRead(headSeq).catch(() => {});
	}, [room, headSeq]);

	const submit = (e: FormEvent) => {
		e.preventDefault();
		if (!body.trim()) return;
		void writer.send(body);
		setBody('');
	};

	return (
		<main>
			<h1>{name}</h1>
			<p>
				{status}
				{count !== null && `, about ${count} here`}
			</p>
			{error && <p role="alert">{error.message}</p>}
			{hasMore && (
				<button onClick={loadMore} disabled={loadingMore}>
					Older messages
				</button>
			)}
			<ol>
				{messages.map((m) => (
					<Row key={m.id} message={m} toggleReaction={writer.toggleReaction} retry={writer.retry} discard={writer.discard} />
				))}
			</ol>
			<div ref={end} />
			<p aria-live="polite">
				{typing.length > 0 && `${typing.map((p) => p.name || 'someone').join(', ')} typing…`}
			</p>
			<form onSubmit={submit}>
				<input
					aria-label="Message"
					value={body}
					onChange={(e) => {
						setBody(e.target.value);
						setTyping(e.target.value !== '');
					}}
				/>
				<button>Send</button>
			</form>
		</main>
	);
}

type RowProps = { message: Message } & Pick<Writer, 'toggleReaction' | 'retry' | 'discard'>;

// A message that did not change is the same object, so memo keeps its row still.
const Row = memo(function Row({ message: m, toggleReaction, retry, discard }: RowProps) {
	return (
		<li style={{ opacity: m.status === 'sent' ? 1 : 0.5 }}>
			<b>{m.mine ? 'me' : m.sender?.name || 'someone'}</b>: {m.redacted ? <i>removed</i> : m.body}
			{m.edited && ' (edited)'}
			{m.status === 'failed' && (
				<>
					{' '}
					<button onClick={() => retry(m.id)}>retry</button>
					<button onClick={() => discard(m.id)}>discard</button>
				</>
			)}
			{m.status === 'sent' && !m.redacted && (
				<button aria-pressed={m.myReactions.includes('👍')} onClick={() => toggleReaction(m, '👍')}>
					👍 {m.reactions['👍'] ?? 0}
				</button>
			)}
		</li>
	);
});
