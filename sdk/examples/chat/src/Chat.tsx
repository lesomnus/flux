import type { Message } from '@lesomnus/flux';
import {
	type ReportState,
	useMentions,
	usePresence,
	useReport,
	useRoom,
	useRooms,
	useSend,
	useSession,
	useTimeline,
	useTyping,
	type Writer,
} from '@lesomnus/flux-react';
import { type FormEvent, memo, useEffect, useMemo, useRef, useState } from 'react';

/** Channels on the side, and the chat of the one that is open. `room_list` is on for the board. */
export function App({ first }: { first: string }) {
	const [open, setOpen] = useState(first);
	return (
		<>
			<Channels open={open} onOpen={setOpen} />
			<Mentions onOpen={setOpen} />
			<Chat key={open} room={open} />
		</>
	);
}

function Channels({ open, onOpen }: { open: string; onOpen: (room: string) => void }) {
	// Rooms that are not open are only heard of through mentions, so ask again now and then.
	const { rooms, hasMore, loadMore } = useRooms({ poll: 30_000 });
	return (
		<nav aria-label="Channels">
			<ul>
				{rooms.map((r) => (
					<li key={r.room}>
						<button aria-current={r.room === open} onClick={() => onOpen(r.room)}>
							# {r.room}
							{/* Reactions and edits count too, so it is no exact number. */}
							{r.room !== open && !!r.unread && <b> {r.unread > 9 ? '9+' : r.unread} new</b>}
						</button>
					</li>
				))}
			</ul>
			{hasMore && <button onClick={loadMore}>More channels</button>}
		</nav>
	);
}

function Mentions({ onOpen }: { onOpen: (room: string) => void }) {
	const { mentions } = useMentions({ live: true, limit: 20 });
	const unread = mentions.filter((m) => !m.read);
	if (unread.length === 0) return null;
	return (
		<section aria-label="Mentions">
			<ul>
				{unread.map(({ room, event }) => (
					<li key={event.id}>
						<button onClick={() => onOpen(room)}>
							{event.sender?.name || 'someone'} mentioned you in # {room}
						</button>
					</li>
				))}
			</ul>
		</section>
	);
}

export function Chat({ room: name }: { room: string }) {
	const { messages, status, error, hasMore, loadingMore, loadMore, headSeq, room } = useTimeline(name);
	const { typing, setTyping } = useTyping(name);
	const count = usePresence(name);
	const { pins, canPin } = useRoom(name);
	const { participant } = useSession();
	const { report, reported } = useReport(name);
	const writer = useSend(name);
	const end = useRef<HTMLDivElement>(null);
	const [body, setBody] = useState('');

	const people = useMemo(
		() => [...new Map(messages.flatMap((m) => (m.sender?.name ? [[m.sender.id, m.sender]] : []))).values()],
		[messages],
	);
	const last = messages.at(-1)?.id;
	useEffect(() => end.current?.scrollIntoView(), [last]);
	useEffect(() => {
		if (headSeq > 0) room.markRead(headSeq).catch(() => {});
	}, [room, headSeq]);

	const submit = (e: FormEvent) => {
		e.preventDefault();
		if (!body.trim()) return;
		// Whoever wrote here can be named: "@anna hello".
		const mentions = people.filter((p) => body.includes(`@${p.name}`)).map((p) => p.id);
		void writer.send({ body, mentions });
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
			{pins.length > 0 && (
				<ul aria-label="Pinned">
					{pins.map((m) => (
						<li key={m.id}>
							📌 {m.body}
							{canPin && <button onClick={() => writer.unpin(m)}>unpin</button>}
						</li>
					))}
				</ul>
			)}
			{hasMore && (
				<button onClick={loadMore} disabled={loadingMore}>
					Older messages
				</button>
			)}
			<ol>
				{messages.map((m) => (
					<Row
						key={m.id}
						message={m}
						named={!!participant && m.mentions.includes(participant.id)}
						reported={reported.has(m.id)}
						report={report}
						toggleReaction={writer.toggleReaction}
						retry={writer.retry}
						discard={writer.discard}
						redact={writer.redact}
						pin={canPin ? writer.pin : undefined}
					/>
				))}
			</ol>
			<div ref={end} />
			<p aria-live="polite">
				{typing.length > 0 && `${typing.map((p) => p.name || 'someone').join(', ')} typing…`}
			</p>
			{writer.error && <p role="alert">{writer.error.message}</p>}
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

type RowProps = { message: Message; named: boolean; reported: boolean; pin: Writer['pin'] | undefined } & Pick<
	Writer,
	'toggleReaction' | 'retry' | 'discard' | 'redact'
> &
	Pick<ReportState, 'report'>;

// A message that did not change is the same object, so memo keeps its row still.
const Row = memo(function Row({ message: m, named, reported, report, toggleReaction, retry, discard, redact, pin }: RowProps) {
	return (
		<li style={{ opacity: m.status === 'sent' ? 1 : 0.5, background: named ? 'lightyellow' : undefined }}>
			<b>{m.mine ? 'me' : m.sender?.name || 'someone'}</b>: {m.redacted ? <i>removed</i> : m.hidden && !m.mine ? <i>hidden until it is looked at</i> : m.body}
			{m.edited && ' (edited)'}
			{m.status === 'failed' && (
				<>
					{' '}
					<button onClick={() => retry(m.id)}>retry</button>
					<button onClick={() => discard(m.id)}>discard</button>
				</>
			)}
			{m.status === 'held' && (
				<>
					{' '}
					(waiting for review) <button onClick={() => redact(m)}>withdraw</button>
				</>
			)}
			{m.status === 'rejected' && <button onClick={() => discard(m.id)}>dismiss</button>}
			{m.status === 'sent' && !m.redacted && (
				<>
					<button aria-pressed={m.myReactions.includes('👍')} onClick={() => toggleReaction(m, '👍')}>
						👍 {m.reactions['👍'] ?? 0}
					</button>
					{pin && !m.hidden && <button onClick={() => pin(m)}>pin</button>}
					{!m.mine && !m.hidden && (
						<button disabled={reported} onClick={() => report(m)}>
							{reported ? 'reported' : 'report'}
						</button>
					)}
				</>
			)}
		</li>
	);
});
