import { useState } from 'react';
import type { Event, Room, Who } from '../api/admin.ts';
import { useAdmin, useApp, useArea } from '../context.tsx';
import { count, size } from '../format.ts';
import { text, whoText } from '../limits.ts';
import { useAction, useLoad, usePages } from '../load.ts';
import { navigate, useSearch } from '../router.tsx';
import { Badge, Button, Card, Choices, Confirm, Dialog, Empty, Facts, Link, More, Note, Problem, Read, say, Segments, SelectField, Table, TextField, Time, Title } from '../ui/index.tsx';
import { BanDialog, RedactDialog } from './moderate.tsx';

export const roomPath = (base: string, board: string, room: string) => `${base}/boards/${board}/room?name=${encodeURIComponent(room)}`;

const announcement = (r: Room) => r.effective.write === 'writers';

export function Rooms({ board }: { board: string }) {
	const admin = useAdmin();
	const { can } = useApp();
	const { base } = useArea();
	const [q, setQ] = useSearch();
	const prefix = q.get('prefix') ?? '';
	const order = q.get('order') === 'name' ? 'name' : 'recent';
	const [typed, setTyped] = useState(prefix);
	const [setting, setSetting] = useState(false);
	const rooms = usePages(`rooms ${board} ${order} ${prefix}`, (cursor) => admin.rooms(board, { order, prefix, cursor }));
	return (
		<>
			<Card
				flush
				tools={
					<form
						className="filters"
						role="search"
						onSubmit={(e) => {
							e.preventDefault();
							setQ({ prefix: typed });
						}}
					>
						<TextField label="Name begins with" type="search" value={typed} onChange={(e) => setTyped(e.target.value)} />
						<Button type="submit">Search</Button>
						<Segments
							label="Order"
							options={[
								{ value: 'recent', label: 'Last active' },
								{ value: 'name', label: 'Name' },
							]}
							value={order}
							onChange={(v) => setQ({ order: v === 'recent' ? '' : v })}
						/>
					</form>
				}
				actions={can.administer && <Button onClick={() => setSetting(true)}>Set up a room</Button>}
			>
				<Problem error={rooms.error} retry={rooms.reload} />
				{rooms.items?.length === 0 ? (
					<Empty title={prefix ? 'No room begins with that' : 'No rooms yet'}>{prefix ? 'Capital letters count.' : 'A room is made by the first message in it.'}</Empty>
				) : (
					rooms.items && (
						<Table label="Rooms" head={['Room', 'Events', 'Content', 'Last active']}>
							{rooms.items.map((r) => (
								<tr key={r.room}>
									<td className="name">
										<Link to={roomPath(base, board, r.room)}>{r.room}</Link> <RoomBadges room={r} />
									</td>
									<td className="num">{count(r.events)}</td>
									<td className="num">{size(r.bytes)}</td>
									<td className="num">
										<Time at={r.last_activity} />
									</td>
								</tr>
							))}
						</Table>
					)
				)}
				{!rooms.items && !rooms.error && <p className="loading">Loading…</p>}
				<More of={rooms} />
			</Card>
			{setting && <SetUp board={board} onClose={() => setSetting(false)} />}
		</>
	);
}

function RoomBadges({ room: r }: { room: Room }) {
	return (
		<>
			{r.closed && <Badge tone="warn">Closed</Badge>} {announcement(r) && <Badge tone="info">Writers only</Badge>}
		</>
	);
}

function SetUp({ board, onClose }: { board: string; onClose: () => void }) {
	const admin = useAdmin();
	const { base } = useArea();
	const [name, setName] = useState('');
	const [kind, setKind] = useState<'announcement' | 'open'>('announcement');
	const [wrong, setWrong] = useState('');
	const act = useAction(async () => {
		await admin.setRoom(board, name, kind === 'announcement' ? { write: 'writers', react: 'anyone' } : { write: null, react: null });
		say('The room is set up.');
		navigate(roomPath(base, board, name));
	});
	return (
		<Dialog title="Set up a room" onClose={onClose}>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					const bad = !name || new TextEncoder().encode(name).length > 200 || name === '.' || name === '..' ? 'A name of 1 to 200 bytes, and not . or ..' : '';
					setWrong(bad);
					if (!bad) act.run();
				}}
			>
				<p>Most rooms need this never: they are made by the first message. Set one up to give it a rule before anybody writes.</p>
				<TextField label="Name" hint="Exactly what your site calls it, such as a post’s id." value={name} error={wrong} onChange={(e) => setName(e.target.value)} />
				<Choices
					legend="Kind"
					options={[
						{ value: 'announcement' as const, label: 'Announcements', hint: text.announcement },
						{ value: 'open' as const, label: 'As the board says' },
					]}
					value={kind}
					onChange={setKind}
				/>
				<Problem error={act.error} />
				<div className="buttons">
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" look="primary" busy={act.busy}>
						Set it up
					</Button>
				</div>
			</form>
		</Dialog>
	);
}

export function RoomPage({ board, name }: { board: string; name: string }) {
	const admin = useAdmin();
	const { can } = useApp();
	const { base, boardName } = useArea();
	const room = useLoad(`room ${board} ${name}`, () => admin.room(board, name));
	const [asking, setAsking] = useState<'close' | 'delete'>();
	const r = room.data;
	return (
		<>
			<Title
				above={
					<>
						<Link to={`${base}/boards/${board}`}>{boardName(board)}</Link> / <Link to={`${base}/boards/${board}/rooms`}>Rooms</Link>
					</>
				}
				badges={r && <RoomBadges room={r} />}
				actions={
					r && (
						<>
							{r.closed ? (
								<Button
									onClick={() =>
										admin.setRoom(board, name, { closed: false }).then(
											(v) => {
												room.set(v);
												say('The room is open again.');
											},
											(e) => say(`Not reopened: ${e.message} (${e.code})`),
										)
									}
								>
									Reopen
								</Button>
							) : (
								<Button onClick={() => setAsking('close')}>Close…</Button>
							)}
							{can.administer && (
								<Button look="danger" onClick={() => setAsking('delete')}>
									Delete…
								</Button>
							)}
						</>
					)
				}
			>
				{name}
			</Title>
			<Read of={room}>
				{(r) => (
					<>
						<Card>
							<Facts
								items={[
									['Events', count(r.events)],
									['Content', size(r.bytes)],
									['Last active', <Time key="t" at={r.last_activity} />],
									['May write', `${whoText[r.effective.write]}${r.write ? '' : ', as the board says'}`],
									['May react', `${whoText[r.effective.react]}${r.react ? '' : ', as the board says'}`],
									['Oldest kept', r.floor_seq > r.head_seq ? 'Nothing is kept' : r.floor_seq === 1 ? 'From the beginning' : `From event ${count(r.floor_seq)}`],
								]}
							/>
							<p className="hint">{text.events}</p>
							{r.closed && <Note tone="warn">{text.closed}</Note>}
						</Card>
						{can.administer && <Policy key={`${r.write} ${r.react}`} room={r} onSaved={room.set} />}
						<Events board={board} room={name} head={r.head_seq} onChange={room.reload} />
					</>
				)}
			</Read>
			{asking === 'close' && (
				<Confirm
					title="Close this room?"
					act="Close the room"
					onClose={() => setAsking(undefined)}
					does={async () => {
						room.set(await admin.setRoom(board, name, { closed: true }));
						say('The room is closed.');
					}}
				>
					<p>{text.closed} You can reopen it.</p>
				</Confirm>
			)}
			{asking === 'delete' && (
				<Confirm
					title="Delete this room?"
					act="Delete the room"
					word={name}
					onClose={() => setAsking(undefined)}
					does={async () => {
						await admin.deleteRoom(board, name);
						say('The room is deleted.');
						navigate(`${base}/boards/${board}/rooms`);
					}}
				>
					<p>{text.deleteRoom}</p>
				</Confirm>
			)}
		</>
	);
}

function Policy({ room, onSaved }: { room: Room; onSaved: (r: Room) => void }) {
	const admin = useAdmin();
	const [write, setWrite] = useState<Who | ''>(room.write ?? '');
	const [react, setReact] = useState<Who | ''>(room.react ?? '');
	const save = useAction(async (w: Who | '', r: Who | '') => {
		onSaved(await admin.setRoom(room.board, room.room, { write: w || null, react: r || null }));
		say('Saved.');
	});
	const isAnnouncement = room.write === 'writers' && room.react === 'anyone';
	const options = (
		<>
			<option value="">As the board says</option>
			<option value="anyone">Anyone</option>
			<option value="users">Signed-in users</option>
			<option value="writers">Writers only</option>
		</>
	);
	return (
		<Card
			title="A rule of its own"
			actions={
				isAnnouncement ? (
					<Button small busy={save.busy} onClick={() => save.run('', '')}>
						Back to what the board says
					</Button>
				) : (
					<Button small busy={save.busy} onClick={() => save.run('writers', 'anyone')}>
						Make it an announcement room
					</Button>
				)
			}
		>
			<form
				className="filters"
				onSubmit={(e) => {
					e.preventDefault();
					save.run(write, react);
				}}
			>
				<SelectField label="Who may write" value={write} onChange={(e) => setWrite(e.target.value as Who | '')}>
					{options}
				</SelectField>
				<SelectField label="Who may react" value={react} onChange={(e) => setReact(e.target.value as Who | '')}>
					{options}
				</SelectField>
				<Button type="submit" busy={save.busy} disabled={write === (room.write ?? '') && react === (room.react ?? '')}>
					Save
				</Button>
			</form>
			<Problem error={save.error} />
			<p className="hint">
				In an announcement room only writers write and anyone may react. {text.roomPolicy}
			</p>
		</Card>
	);
}

type Opened = { what: 'redact'; event: Event } | { what: 'ban' | 'mute'; event: Event };

function Events({ board, room, head, onChange }: { board: string; room: string; head: number; onChange: () => void }) {
	const admin = useAdmin();
	const [q, setQ] = useSearch();
	const log = q.get('view') === 'log';
	const thread = q.get('thread') ?? '';
	const [open, setOpen] = useState<Opened>();
	const events = usePages(`events ${board} ${room} ${log} ${thread}`, async (cursor) => {
		if (!log) return admin.messages(board, room, { cursor, ...(thread ? { thread, order: 'old' } : {}) });
		// Newest first, as the other view: pages of the log below what was read.
		const v = await admin.log(board, room, { before: cursor ? Number(cursor) : head + 1, limit: 50 });
		const items = [...v.events].sort((a, b) => b.seq - a.seq);
		const last = items.at(-1);
		return { items, next: v.events.length === 50 && last ? String(last.seq) : undefined };
	});
	const close = () => setOpen(undefined);
	return (
		<Card
			flush
			title={thread ? 'Replies' : 'Messages'}
			actions={
				<>
					{thread ? (
						<Button small onClick={() => setQ({ thread: '' })}>
							Back to all messages
						</Button>
					) : (
						<Segments
							label="View"
							options={[
								{ value: 'messages', label: 'Messages' },
								{ value: 'log', label: 'Everything' },
							]}
							value={log ? 'log' : 'messages'}
							onChange={(v) => setQ({ view: v === 'log' ? 'log' : '' })}
						/>
					)}
					<Button small onClick={events.reload} busy={events.loading}>
						Refresh
					</Button>
				</>
			}
		>
			<Problem error={events.error} retry={events.reload} />
			{!events.items && !events.error && <p className="loading">Loading…</p>}
			{events.items?.length === 0 && <Empty title="Nothing here">{head > 0 && !thread ? 'What was written is removed, or older than the board keeps.' : 'Nobody has written yet.'}</Empty>}
			{events.items && events.items.length > 0 && (
				<ol className="events">
					{events.items.map((e) => (
						<EventRow key={e.id} event={e} raw={log} onThread={() => setQ({ thread: e.id, view: '' })} onAct={(what) => setOpen({ what, event: e })} />
					))}
				</ol>
			)}
			<More of={events} />
			{open?.what === 'redact' && (
				<RedactDialog
					board={board}
					room={room}
					event={open.event}
					onClose={close}
					onDone={() => {
						events.reload();
						onChange();
					}}
				/>
			)}
			{(open?.what === 'ban' || open?.what === 'mute') && <BanDialog of={open.event.sender.id} name={open.event.sender.name} kind={open.what} at={{ board, room }} onClose={close} />}
		</Card>
	);
}

export function EventRow({ event: e, raw, place, onThread, onAct }: { event: Event; raw?: boolean; place?: React.ReactNode; onThread?: () => void; onAct?: (what: Opened['what']) => void }) {
	const { base } = useArea();
	const reactions = Object.entries(e.reactions ?? {});
	const custom = !e.type.startsWith('m.');
	const removable = !e.redacted && e.type !== 'm.redaction' && e.type !== 'm.edit';
	const person = e.sender.kind !== 'staff';
	return (
		<li>
			<div className="by">
				{person ? <Link to={`${base}/participants/${e.sender.id}`}>{e.sender.name || e.sender.id}</Link> : <strong>Staff</strong>}
				{e.sender.kind === 'anon' && <Badge>Anonymous</Badge>}
				{(raw || e.type !== 'm.message') && <Badge tone={custom ? 'info' : 'plain'}>{e.type}</Badge>}
				<span className="hint">
					<Time at={e.ts} />
				</span>
				{onAct && (
					<span className="actions">
						{removable && (
							<Button small look="quiet" onClick={() => onAct('redact')}>
								Remove
							</Button>
						)}
						{person && (
							<>
								<Button small look="quiet" onClick={() => onAct('mute')}>
									Mute
								</Button>
								<Button small look="quiet" onClick={() => onAct('ban')}>
									Ban
								</Button>
							</>
						)}
					</span>
				)}
			</div>
			{e.redacted ? <p className="faint">Removed</p> : e.body ? <p className="body">{e.body}</p> : e.key ? <p className="body">{e.key}</p> : null}
			{!e.redacted && e.content != null && <pre>{JSON.stringify(e.content, null, 2)}</pre>}
			<div className="meta">
				{place}
				{raw && <span>No. {e.seq}</span>}
				{e.edited_seq != null && <span>Edited</span>}
				{reactions.map(([k, n]) => (
					<span key={k}>
						{k} {count(n)}
					</span>
				))}
				{!!e.reply_count && onThread && (
					<button type="button" className="aslink" onClick={onThread}>
						{e.reply_count === 1 ? '1 reply' : `${count(e.reply_count)} replies`}
					</button>
				)}
			</div>
		</li>
	);
}
