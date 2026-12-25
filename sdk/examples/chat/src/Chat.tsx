import { type FileInfo, highlight, isErased, type Message, type Participant } from '@lesomnus/flux';
import {
	type ReportState,
	useFileUrl,
	useMentions,
	usePresence,
	useReport,
	useRoom,
	useRooms,
	useSearch,
	useSend,
	useSession,
	useTimeline,
	useTyping,
	useUpload,
	type Writer,
} from '@lesomnus/flux-react';
import { type ClipboardEvent, type DragEvent, type FormEvent, memo, useEffect, useMemo, useRef, useState } from 'react';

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
	const { info, pins, canPin, canWrite, closed, restriction } = useRoom(name);
	const mute = info !== null && !canWrite; // it is not known before
	const { participant, board } = useSession();
	const { report, reported } = useReport(name);
	const writer = useSend(name);
	const end = useRef<HTMLDivElement>(null);
	const [body, setBody] = useState('');
	const files = useUpload(name);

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
		if (!body.trim() && files.uploads.length === 0) return;
		// Whoever wrote here can be named: "@anna hello".
		const mentions = people.filter((p) => body.includes(`@${p.name}`)).map((p) => p.id);
		void writer.send({ body, mentions, files: files.take() });
		setBody('');
	};

	const attach = (e: DragEvent | ClipboardEvent, from: DataTransfer) => {
		if (!files.limits || from.files.length === 0) return;
		e.preventDefault();
		files.add(from.files);
	};

	return (
		<main
			onDragOver={(e) => files.limits && e.preventDefault()}
			onDrop={(e) => attach(e, e.dataTransfer)}
			onPaste={(e) => attach(e, e.clipboardData)}
		>
			<h1>{name}</h1>
			<p>
				{status}
				{count !== null && `, about ${count} here`}
			</p>
			{error && <p role="alert">{error.message}</p>}
			{board?.features.search && <Search room={name} />}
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
						room={name}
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
				{typing.length > 0 && `${typing.map(nameOf).join(', ')} typing…`}
			</p>
			{writer.error && <p role="alert">{writer.error.message}</p>}
			{files.uploads.length > 0 && (
				<ul aria-label="Attachments">
					{files.uploads.map(({ key, file, status, progress, error }) => (
						<li key={key}>
							{file.name}{' '}
							{status === 'uploading' && <progress value={progress} aria-label={`Uploading ${file.name}`} />}
							{status === 'failed' && (
								<>
									<span role="alert">{error?.message}</span>
									{(!error || error.retryable) && <button onClick={() => files.retry(key)}>retry</button>}
								</>
							)}
							<button aria-label={`Remove ${file.name}`} onClick={() => files.remove(key)}>
								✕
							</button>
						</li>
					))}
				</ul>
			)}
			{files.error && <p role="alert">{files.error.message}</p>}
			{mute && (
				<p>
					{closed
						? 'The channel is closed.'
						: restriction?.code === 'restricted'
							? 'Writing is paused for now.'
							: restriction
							? `You are ${restriction.code}${restriction.until ? ` until ${new Date(restriction.until).toLocaleString()}` : ''}.`
							: 'You can read here, but not write.'}
				</p>
			)}
			<form onSubmit={submit} hidden={mute}>
				{files.limits && (
					<input
						type="file"
						multiple
						aria-label="Attach"
						accept={files.limits.types.join(',')}
						onChange={(e) => {
							files.add(e.target.files ?? []);
							e.target.value = '';
						}}
					/>
				)}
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

/** The person's name. What an erased person is called is up to the app. */
function nameOf(p: Participant | null): string {
	return isErased(p) ? 'someone who left' : p?.name || 'someone';
}

function Search({ room }: { room: string }) {
	const [text, setText] = useState('');
	const { query, status, results, error, complete, hasMore, loadMore, loadingMore } = useSearch(text, { room });
	return (
		<search>
			<input type="search" aria-label="Search" value={text} onChange={(e) => setText(e.target.value)} />
			{error && <p role="alert">{error.message}</p>}
			{query && (
				<ul aria-label="Found" aria-busy={status === 'loading'}>
					{results.map(({ event: e, matches }) => (
						<li key={e.id}>
							<b>{nameOf(e.sender)}</b>:{' '}
							{highlight(e.body, matches).map((s, i) => (s.match ? <mark key={i}>{s.text}</mark> : s.text))}
							{matches.length === 0 && e.files.map((f) => f.name).join(', ')}
						</li>
					))}
				</ul>
			)}
			{status === 'ready' && results.length === 0 && <p>{hasMore ? 'Nothing so far.' : 'Nothing found.'}</p>}
			{status === 'ready' && !complete && <p>Older messages cannot be found yet.</p>}
			{hasMore && (
				<button onClick={loadMore} disabled={loadingMore}>
					Search further back
				</button>
			)}
		</search>
	);
}

// What a browser shows of what the server serves; the rest is a download.
const picture = /^image\/(png|jpeg|gif|webp|avif)$/;

function Attachment({ room, file }: { room: string; file: FileInfo }) {
	const { url, onError, failed } = useFileUrl(room, file);
	if (!url || failed) return <span>{file.name} (not available)</span>;
	if (!picture.test(file.type)) {
		return (
			<a href={url} download={file.name}>
				{file.name}
			</a>
		);
	}
	// The attributes keep the space, so nothing jumps when it is loaded.
	return (
		<img
			src={url}
			alt={file.name}
			onError={onError}
			loading="lazy"
			width={file.width ?? undefined}
			height={file.height ?? undefined}
			style={{ maxWidth: 320, maxHeight: 320, width: 'auto', height: 'auto' }}
		/>
	);
}

type RowProps = { room: string; message: Message; named: boolean; reported: boolean; pin: Writer['pin'] | undefined } & Pick<
	Writer,
	'toggleReaction' | 'retry' | 'discard' | 'redact'
> &
	Pick<ReportState, 'report'>;

// A message that did not change is the same object, so memo keeps its row still.
const Row = memo(function Row({ room, message: m, named, reported, report, toggleReaction, retry, discard, redact, pin }: RowProps) {
	return (
		<li style={{ opacity: m.status === 'sent' ? 1 : 0.5, background: named ? 'lightyellow' : undefined }}>
			<b>{m.mine ? 'me' : nameOf(m.sender)}</b>: {m.redacted ? <i>removed</i> : m.hidden && !m.mine ? <i>hidden until it is looked at</i> : m.body}
			{m.edited && ' (edited)'}
			{m.files.map((f) => (
				<div key={f.id}>
					<Attachment room={room} file={f} />
				</div>
			))}
			{m.status === 'pending' && m.files.length > 0 && <button onClick={() => discard(m.id)}>cancel</button>}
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
