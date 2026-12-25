import { useState } from 'react';
import { Anonymity } from '../../gen/app/board_pb.js';
import type { AdminEvent, AdminRoom, Moderation, Policy as Who } from '@lesomnus/flux-admin';
import { Failure, failure } from '../api/failure.ts';
import { uuid } from '../api/ids.ts';
import { useAdmin, useApp, useArea } from '../context.tsx';
import { count, size } from '../format.ts';
import { t } from '../i18n/index.ts';
import { useAction, useLoad, usePages } from '../load.ts';
import { navigate, useSearch } from '../router.tsx';
import { Badge, Button, Card, Choices, Confirm, Dialog, Empty, Facts, Link, LinkButton, More, Note, Problem, Read, say, Segments, SelectField, Table, TextField, Time, Title } from '../ui/index.tsx';
import { Files } from '../ui/files.tsx';
import { BanDialog, RedactDialog } from './moderate.tsx';

export const roomPath = (base: string, board: string, room: string) => `${base}/boards/${board}/room?name=${encodeURIComponent(room)}`;

export const importPath = (base: string, board: string, room = '') => `${base}/boards/${board}/import${room && `?name=${encodeURIComponent(room)}`}`;

/** Whether the server takes no room of this name. */
export const badRoom = (name: string) => !name || new TextEncoder().encode(name).length > 200 || name === '.' || name === '..';

/** Who, in words, and whether that is the board's word or the room's own. */
const whoOf = (effective: Who, own: Who | null) => (own ? t.who[effective] : t.who.followsBoard(t.who[effective]));

const announcement = (r: AdminRoom) => r.effective.write === 'writers';

export function Rooms({ board }: { board: string }) {
	const admin = useAdmin();
	const { can } = useApp();
	const { base } = useArea();
	const [q, setQ] = useSearch();
	const prefix = q.get('prefix') ?? '';
	const order = q.get('order') === 'name' ? 'name' : 'recent';
	const [typed, setTyped] = useState(prefix);
	const [setting, setSetting] = useState(false);
	const rooms = usePages(`rooms ${board} ${order} ${prefix}`, (cursor) => admin.board(board).rooms({ order, prefix: prefix || undefined, cursor }).page());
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
						<TextField label={t.rooms.prefix} type="search" value={typed} onChange={(e) => setTyped(e.target.value)} />
						<Button type="submit">{t.common.search}</Button>
						<Segments
							label={t.rooms.order}
							options={[
								{ value: 'recent', label: t.common.lastActive },
								{ value: 'name', label: t.common.name },
							]}
							value={order}
							onChange={(v) => setQ({ order: v === 'recent' ? '' : v })}
						/>
					</form>
				}
				actions={
					can.administer && (
						<>
							<LinkButton to={importPath(base, board)}>{t.imports.title}</LinkButton>
							<Button onClick={() => setSetting(true)}>{t.rooms.setUp}</Button>
						</>
					)
				}
			>
				<Problem error={rooms.error} retry={rooms.reload} />
				{rooms.items?.length === 0 ? (
					<Empty title={prefix ? t.rooms.noMatch : t.rooms.empty}>{prefix ? t.rooms.noMatchHint : t.rooms.emptyHint}</Empty>
				) : (
					rooms.items && (
						<Table label={t.common.rooms} head={[t.common.room, t.common.events, t.common.content, t.common.lastActive]}>
							{rooms.items.map((r) => (
								<tr key={r.room}>
									<td className="name">
										<Link to={roomPath(base, board, r.room)}>{r.room}</Link> <RoomBadges room={r} />
									</td>
									<td className="num">{count(r.events)}</td>
									<td className="num">{size(r.bytes)}</td>
									<td className="num">
										<Time at={r.lastActivity} />
									</td>
								</tr>
							))}
						</Table>
					)
				)}
				{!rooms.items && !rooms.error && <p className="loading">{t.common.loading}</p>}
				<More of={rooms} />
			</Card>
			{setting && <SetUp board={board} onClose={() => setSetting(false)} />}
		</>
	);
}

function RoomBadges({ room: r }: { room: AdminRoom }) {
	return (
		<>
			{r.closed && <Badge tone="warn">{t.rooms.closed}</Badge>} {announcement(r) && <Badge tone="info">{t.rooms.writersOnly}</Badge>}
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
		await admin.board(board).room(name).set(kind === 'announcement' ? { write: 'writers', react: 'anyone' } : { write: null, react: null });
		say(t.rooms.wasSetUp);
		navigate(roomPath(base, board, name));
	});
	return (
		<Dialog title={t.rooms.setUp} onClose={onClose}>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					const bad = badRoom(name) ? t.rooms.badName : '';
					setWrong(bad);
					if (!bad) act.run();
				}}
			>
				<p>{t.rooms.setUpHint}</p>
				<TextField label={t.common.name} hint={t.rooms.nameHint} value={name} error={wrong} onChange={(e) => setName(e.target.value)} />
				<Choices
					legend={t.common.kind}
					options={[
						{ value: 'announcement' as const, label: t.rooms.announcements, hint: t.rooms.announcementsHint },
						{ value: 'open' as const, label: t.who.asBoard },
					]}
					value={kind}
					onChange={setKind}
				/>
				<Problem error={act.error} />
				<div className="buttons">
					<Button onClick={onClose}>{t.common.cancel}</Button>
					<Button type="submit" look="primary" busy={act.busy}>
						{t.rooms.setUpAct}
					</Button>
				</div>
			</form>
		</Dialog>
	);
}

export function RoomPage({ board, name }: { board: string; name: string }) {
	const admin = useAdmin();
	const { can } = useApp();
	const { base, boardName, boards } = useArea();
	const eachSession = boards.data?.items.find((b) => uuid(b.id) === board)?.anonymity === Anonymity.SESSION;
	const room = useLoad(`room ${board} ${name}`, () => admin.board(board).room(name).get());
	const [asking, setAsking] = useState<'close' | 'delete'>();
	const r = room.data;
	// What a change answers does not have the pins.
	const changed = (v: AdminRoom) => room.set({ ...v, pins: r?.pins ?? [] });
	return (
		<>
			<Title
				above={
					<>
						<Link to={`${base}/boards/${board}`}>{boardName(board)}</Link> / <Link to={`${base}/boards/${board}/rooms`}>{t.common.rooms}</Link>
					</>
				}
				badges={r && <RoomBadges room={r} />}
				actions={
					r && (
						<>
							{r.closed ? (
								<Button
									onClick={() =>
										admin.board(board).room(name).set({ closed: false }).then(
											(v) => {
												changed(v);
												say(t.rooms.reopened);
											},
											(e) => say(t.rooms.notReopened(e.message, e.code)),
										)
									}
								>
									{t.rooms.reopen}
								</Button>
							) : (
								<Button onClick={() => setAsking('close')}>{t.rooms.closeAsk}</Button>
							)}
							{can.administer && (
								<>
									<LinkButton to={importPath(base, board, name)}>{t.imports.title}</LinkButton>
									<Button onClick={() => setAsking('delete')}>{t.rooms.deleteAsk}</Button>
								</>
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
									[t.rooms.messages, count(r.messages)],
									[t.common.events, count(r.events)],
									[t.common.content, size(r.bytes)],
									[t.common.lastActive, <Time key="t" at={r.lastActivity} />],
									[t.boards.mayWrite, whoOf(r.effective.write, r.write)],
									[t.boards.mayReact, whoOf(r.effective.react, r.react)],
									[t.boards.moderation, r.moderation ? t.modes[r.effective.moderation] : t.who.followsBoard(t.modes[r.effective.moderation])],
									[t.rooms.oldest, r.floorSeq > r.headSeq ? t.rooms.nothingKept : r.floorSeq === 1 ? t.rooms.fromStart : t.rooms.fromEvent(count(r.floorSeq))],
								]}
							/>
							<p className="hint">{t.rooms.eventsHint}</p>
							{r.closed && <Note tone="warn">{t.rooms.closedHint}</Note>}
						</Card>
						{can.administer && <Policy key={`${r.write} ${r.react} ${r.moderation}`} room={r} onSaved={changed} />}
						<Pins board={board} room={name} pins={r.pins} onChange={room.reload} />
						{eachSession && <Note tone="warn" title={t.moderate.sessionTitle}>{t.moderate.sessionHint}</Note>}
						<Events board={board} room={name} head={r.headSeq} pins={r.pins} onChange={room.reload} />
					</>
				)}
			</Read>
			{asking === 'close' && (
				<Confirm
					title={t.rooms.closeTitle}
					act={t.rooms.closeAct}
					onClose={() => setAsking(undefined)}
					does={async () => {
						changed(await admin.board(board).room(name).set({ closed: true }));
						say(t.rooms.wasClosed);
					}}
				>
					<p>{t.rooms.closedHint} {t.rooms.canReopen}</p>
				</Confirm>
			)}
			{asking === 'delete' && (
				<Confirm
					title={t.rooms.deleteTitle}
					act={t.rooms.deleteAct}
					word={name}
					onClose={() => setAsking(undefined)}
					does={async () => {
						await admin.board(board).room(name).delete();
						say(t.rooms.wasDeleted);
						navigate(`${base}/boards/${board}/rooms`);
					}}
				>
					<p>{t.rooms.deleteWarn}</p>
				</Confirm>
			)}
		</>
	);
}

function Policy({ room, onSaved }: { room: AdminRoom; onSaved: (r: AdminRoom) => void }) {
	const admin = useAdmin();
	const [write, setWrite] = useState<Who | ''>(room.write ?? '');
	const [react, setReact] = useState<Who | ''>(room.react ?? '');
	const [mode, setMode] = useState<Moderation | ''>(room.moderation ?? '');
	const save = useAction(async (w: Who | '', r: Who | '', m?: Moderation | '') => {
		onSaved(await admin.board(room.board).room(room.room).set({ write: w || null, react: r || null, ...(m === undefined ? {} : { moderation: m || null }) }));
		say(t.common.saved);
	});
	const isAnnouncement = room.write === 'writers' && room.react === 'anyone';
	const options = (
		<>
			<option value="">{t.who.asBoard}</option>
			<option value="anyone">{t.who.anyone}</option>
			<option value="users">{t.who.users}</option>
			<option value="writers">{t.who.writers}</option>
		</>
	);
	return (
		<Card
			title={t.rooms.policy}
			actions={
				isAnnouncement ? (
					<Button small busy={save.busy} onClick={() => save.run('', '')}>
						{t.rooms.followBoard}
					</Button>
				) : (
					<Button small busy={save.busy} onClick={() => save.run('writers', 'anyone')}>
						{t.rooms.makeAnnouncement}
					</Button>
				)
			}
		>
			<form
				className="filters"
				onSubmit={(e) => {
					e.preventDefault();
					save.run(write, react, mode);
				}}
			>
				<SelectField label={t.boards.mayWrite} value={write} onChange={(e) => setWrite(e.target.value as Who | '')}>
					{options}
				</SelectField>
				<SelectField label={t.boards.mayReact} value={react} onChange={(e) => setReact(e.target.value as Who | '')}>
					{options}
				</SelectField>
				<SelectField label={t.boards.moderation} value={mode} onChange={(e) => setMode(e.target.value as Moderation | '')}>
					<option value="">{t.who.asBoard}</option>
					{(['none', 'hold_links', 'hold_anonymous', 'hold_all'] as const).map((m) => (
						<option key={m} value={m}>
							{t.modes[m]}
						</option>
					))}
				</SelectField>
				<Button type="submit" busy={save.busy} disabled={write === (room.write ?? '') && react === (room.react ?? '') && mode === (room.moderation ?? '')}>
					{t.common.save}
				</Button>
			</form>
			<Problem error={save.error} />
			<p className="hint">
				{t.rooms.policyHint}
			</p>
		</Card>
	);
}

/** Pins a message or unpins it, at once: it is as easily taken back. */
function usePin(board: string, room: string, onDone: () => void) {
	const admin = useAdmin();
	return useAction(async (e: AdminEvent, on: boolean) => {
		try {
			await admin.board(board).room(room)[on ? 'pin' : 'unpin'](e);
		} catch (err) {
			const { code } = failure(err);
			if (code === 'too_large') throw new Failure(code, t.rooms.pinsFull);
			if (code !== 'already') throw err; // A colleague did it, or the message went meanwhile.
		}
		say(on ? t.rooms.wasPinned : t.rooms.wasUnpinned);
		onDone();
	});
}

function PinButton({ event: e, pinned, pin }: { event: AdminEvent; pinned: boolean; pin: ReturnType<typeof usePin> }) {
	if (e.type !== 'm.message' || e.redacted || e.held) return null;
	return (
		<Button small look="quiet" busy={pin.busy} onClick={() => pin.run(e, !pinned)}>
			{pinned ? t.rooms.unpin : t.rooms.pin}
		</Button>
	);
}

function Pins({ board, room, pins, onChange }: { board: string; room: string; pins: readonly AdminEvent[]; onChange: () => void }) {
	const pin = usePin(board, room, onChange);
	if (!pins.length) return null;
	return (
		<Card flush title={t.rooms.pins}>
			<Problem error={pin.error} />
			<ol className="events" aria-label={t.rooms.pins}>
				{pins.map((e) => (
					<EventRow key={e.id} event={e} actions={<PinButton event={e} pinned pin={pin} />} />
				))}
			</ol>
		</Card>
	);
}

type Opened = { what: 'redact'; event: AdminEvent } | { what: 'ban' | 'mute'; event: AdminEvent };

function Events({ board, room, head, pins, onChange }: { board: string; room: string; head: number; pins: readonly AdminEvent[]; onChange: () => void }) {
	const admin = useAdmin();
	const [q, setQ] = useSearch();
	const log = q.get('view') === 'log';
	const thread = q.get('thread') ?? '';
	const [open, setOpen] = useState<Opened>();
	const events = usePages(`events ${board} ${room} ${log} ${thread}`, async (cursor) => {
		const at = admin.board(board).room(room);
		if (!log) return at.messages({ cursor, ...(thread ? { thread, order: 'old' } : {}) }).page();
		// Newest first, as the other view: pages of the log below what was read.
		const { items, next } = await at.events({ before: head + 1, cursor, limit: 50 }).page();
		return { items: [...items].sort((a, b) => b.seq - a.seq), next };
	});
	const close = () => setOpen(undefined);
	const pin = usePin(board, room, () => {
		onChange();
		if (log) events.reload();
	});
	return (
		<Card
			flush
			title={thread ? t.rooms.replies : t.rooms.messages}
			actions={
				<>
					{thread ? (
						<Button small onClick={() => setQ({ thread: '' })}>
							{t.rooms.allMessages}
						</Button>
					) : (
						<Segments
							label={t.rooms.view}
							options={[
								{ value: 'messages', label: t.rooms.messages },
								{ value: 'log', label: t.rooms.everything },
							]}
							value={log ? 'log' : 'messages'}
							onChange={(v) => setQ({ view: v === 'log' ? 'log' : '' })}
						/>
					)}
					<Button small onClick={events.reload} busy={events.loading}>
						{t.common.refresh}
					</Button>
				</>
			}
		>
			<Problem error={events.error} retry={events.reload} />
			<Problem error={pin.error} />
			{!events.items && !events.error && <p className="loading">{t.common.loading}</p>}
			{events.items?.length === 0 && <Empty title={t.rooms.nothing}>{head > 0 && !thread ? t.rooms.allRemoved : t.rooms.nobodyWrote}</Empty>}
			{events.items && events.items.length > 0 && (
				<ol className="events">
					{events.items.map((e) => (
						<EventRow key={e.id} event={e} raw={log} onThread={() => setQ({ thread: e.id, view: '' })} onAct={(what) => setOpen({ what, event: e })} actions={<PinButton event={e} pinned={pins.some((p) => p.id === e.id)} pin={pin} />} />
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

/** The text with what was looked for marked in it. The places count in UTF-16, as strings here do. */
export function marked(body: string, at: readonly (readonly [number, number])[]): React.ReactNode[] {
	const out: React.ReactNode[] = [];
	let end = 0;
	for (const [from, to] of [...at].sort((a, b) => a[0] - b[0])) {
		if (to <= end) continue;
		const start = Math.max(from, end);
		out.push(body.slice(end, start), <mark key={start}>{body.slice(start, to)}</mark>);
		end = to;
	}
	out.push(body.slice(end));
	return out;
}

export function EventRow({ event: e, raw, marks, place, onThread, onAct, badges, actions, as: As = 'li', children }: { event: AdminEvent; as?: 'li' | 'div'; raw?: boolean; marks?: readonly (readonly [number, number])[]; place?: React.ReactNode; badges?: React.ReactNode; actions?: React.ReactNode; children?: React.ReactNode; onThread?: () => void; onAct?: (what: Opened['what']) => void }) {
	const { base } = useArea();
	const reactions = Object.entries(e.reactions ?? {});
	const custom = !e.type.startsWith('m.');
	const removable = !e.redacted && e.type !== 'm.redaction' && e.type !== 'm.edit';
	const person = e.sender.kind !== 'staff';
	const erased = e.sender.id === 'erased';
	return (
		<As className="event">
			<div className="by">
				{!person ? (
					<strong>{t.rooms.staff}</strong>
				) : erased ? (
					<span className="faint">{t.rooms.erased}</span>
				) : (
					<Link to={`${base}/participants/${e.sender.id}`}>{e.sender.name || e.sender.id}</Link>
				)}
				{e.sender.kind === 'anon' && <Badge>{t.rooms.anonymous}</Badge>}
				{(raw || e.type !== 'm.message') && <Badge tone={custom ? 'info' : 'plain'}>{e.type}</Badge>}
				{badges}
				{e.held && !badges && <Badge tone="warn">{t.reports.hidden}</Badge>}
				<span className="hint">
					<Time at={e.ts} />
				</span>
				{(onAct || actions) && (
					<span className="actions">
						{actions}
						{onAct && removable && (
							<Button small look="quiet" onClick={() => onAct('redact')}>
								{t.rooms.remove}
							</Button>
						)}
						{onAct && person && !erased && (
							<>
								<Button small look="quiet" onClick={() => onAct('mute')}>
									{t.rooms.mute}
								</Button>
								<Button small look="quiet" onClick={() => onAct('ban')}>
									{t.rooms.ban}
								</Button>
							</>
						)}
					</span>
				)}
			</div>
			{e.redacted ? <p className="faint">{t.rooms.removed}</p> : e.body ? <p className="body">{marks ? marked(e.body, marks) : e.body}</p> : e.key ? <p className="body">{e.key}</p> : null}
			{!e.redacted && e.content != null && <pre>{JSON.stringify(e.content, null, 2)}</pre>}
			{!e.redacted && <Files files={e.files} />}
			<div className="meta">
				{place}
				{raw && <span>{t.rooms.number(e.seq)}</span>}
				{e.editedSeq != null && <span>{t.rooms.edited}</span>}
				{reactions.map(([k, n]) => (
					<span key={k}>
						{k} {count(n)}
					</span>
				))}
				{!!e.replyCount && onThread && (
					<button type="button" className="aslink" onClick={onThread}>
						{t.rooms.replyCount(e.replyCount, count(e.replyCount))}
					</button>
				)}
			</div>
			{children}
		</As>
	);
}
