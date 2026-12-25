import { useState } from 'react';
import { Anonymity, DirectStaff } from '../../gen/app/board_pb.js';
import type { AdminEvent, AdminPoll, AdminRoom, AdminRoomDetails, LinkPreview, Moderation, Policy as Who } from '@lesomnus/flux-admin';
import { Failure, failure } from '../api/failure.ts';
import { uuid } from '../api/ids.ts';
import { useAdmin, useApp, useArea } from '../context.tsx';
import { count, size } from '../format.ts';
import { t } from '../i18n/index.ts';
import { useAction, useLoad, usePages } from '../load.ts';
import { navigate, useSearch } from '../router.tsx';
import { Badge, Button, Card, Check, Choices, Confirm, Dialog, Empty, Facts, Link, LinkButton, More, Note, Problem, Read, say, Segments, SelectField, Table, TextArea, TextField, Time, Title } from '../ui/index.tsx';
import { Bars } from '../ui/chart.tsx';
import { Files } from '../ui/files.tsx';
import { SlowMode, slowText } from './guard.tsx';
import { Access, directPrefix, hasTalks, Members, TalkDialog } from './members.tsx';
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
	const { base, boards } = useArea();
	const [q, setQ] = useSearch();
	const prefix = q.get('prefix') ?? '';
	const of = boards.data?.items.find((b) => uuid(b.id) === board);
	const talks = !!of && hasTalks(of);
	const order = q.get('order') === 'name' ? 'name' : 'recent';
	const [typed, setTyped] = useState(prefix);
	const [setting, setSetting] = useState(false);
	const [talking, setTalking] = useState(false);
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
						{(talks || prefix === directPrefix) && (
							<Segments
								label={t.rooms.which}
								options={[
									{ value: 'all', label: t.rooms.allRooms },
									{ value: 'direct', label: t.rooms.conversations },
								]}
								value={prefix === directPrefix ? 'direct' : 'all'}
								onChange={(v) => {
									setTyped('');
									setQ({ prefix: v === 'direct' ? directPrefix : '' });
								}}
							/>
						)}
					</form>
				}
				actions={
					can.administer && (
						<>
							<LinkButton to={importPath(base, board)}>{t.imports.title}</LinkButton>
							{talks && <Button onClick={() => setTalking(true)}>{t.talk.ask}</Button>}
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
										<Link to={roomPath(base, board, r.room)}>{r.title || r.room}</Link> {r.title && <span className="hint">{r.room}</span>} <RoomBadges room={r} />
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
			{talking && <TalkDialog board={board} onClose={() => setTalking(false)} />}
		</>
	);
}

function RoomBadges({ room: r }: { room: AdminRoom }) {
	return (
		<>
			{r.direct !== null ? <Badge tone="info">{t.rooms.conversationOf(r.direct)}</Badge> : r.effective.access === 'members' && <Badge tone="info">{t.members.only}</Badge>} {r.closed && <Badge tone="warn">{t.rooms.closed}</Badge>} {announcement(r) && <Badge tone="info">{t.rooms.writersOnly}</Badge>} {r.effective.slowMode > 0 && <Badge>{t.guard.slow}</Badge>}
		</>
	);
}

function SetUp({ board, onClose }: { board: string; onClose: () => void }) {
	const admin = useAdmin();
	const { base } = useArea();
	const [name, setName] = useState('');
	const [kind, setKind] = useState<'announcement' | 'members' | 'open'>('announcement');
	const [wrong, setWrong] = useState('');
	const act = useAction(async () => {
		await admin.board(board).room(name).set(kind === 'announcement' ? { write: 'writers', react: 'anyone' } : kind === 'members' ? { access: 'members' } : { write: null, react: null });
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
						{ value: 'members' as const, label: t.members.only, hint: t.members.setUpHint },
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
	const of = boards.data?.items.find((b) => uuid(b.id) === board);
	const eachSession = of?.anonymity === Anonymity.SESSION;
	const room = useLoad(`room ${board} ${name}`, () => admin.board(board).room(name).get());
	const [asking, setAsking] = useState<'close' | 'delete' | 'post'>();
	const [posted, setPosted] = useState(0);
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
									<Button onClick={() => setAsking('post')}>{t.rooms.post}</Button>
									<LinkButton to={importPath(base, board, name)}>{t.imports.title}</LinkButton>
									<Button onClick={() => setAsking('delete')}>{t.rooms.deleteAsk}</Button>
								</>
							)}
						</>
					)
				}
			>
				{r?.title || name}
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
									...(r.title ? [[t.common.name, <code key="n">{name}</code>] as [string, React.ReactNode]] : []),
									[t.members.readers, r.access ? t.members[r.access === 'open' ? 'open' : 'only'] : t.who.followsBoard(t.members[r.effective.access === 'open' ? 'open' : 'only'])],
									[t.boards.mayWrite, whoOf(r.effective.write, r.write)],
									[t.boards.mayReact, whoOf(r.effective.react, r.react)],
									[t.boards.moderation, r.moderation ? t.modes[r.effective.moderation] : t.who.followsBoard(t.modes[r.effective.moderation])],
									[t.guard.slow, r.slowMode === null ? t.who.followsBoard(slowText(r.effective.slowMode)) : slowText(r.slowMode)],
									[t.rooms.oldest, r.floorSeq > r.headSeq ? t.rooms.nothingKept : r.floorSeq === 1 ? t.rooms.fromStart : t.rooms.fromEvent(count(r.floorSeq))],
								]}
							/>
							<p className="hint">{t.rooms.eventsHint}</p>
							{r.closed && <Note tone="warn">{t.rooms.closedHint}</Note>}
						</Card>
						{can.administer && <Policy key={`${r.write} ${r.react} ${r.moderation}`} room={r} onSaved={changed} />}
						<Pace key={`slow ${r.slowMode}`} room={r} onSaved={changed} />
						{can.administer && r.direct === null && <Access key={`${r.access} ${r.history} ${r.title}`} room={r} onSaved={changed} />}
						{(can.administer || r.effective.access === 'members') && <Members room={r} />}
						<Pins board={board} room={name} pins={r.pins} onChange={room.reload} />
						{eachSession && <Note tone="warn" title={t.moderate.sessionTitle}>{t.moderate.sessionHint}</Note>}
						{r.direct !== null ? (
							<Conversation key={posted} board={board} room={r} all={of?.direct?.staff === DirectStaff.ALL} onChange={room.reload} />
						) : (
							<Events key={posted} board={board} room={name} head={r.headSeq} pins={r.pins} onChange={room.reload} />
						)}
					</>
				)}
			</Read>
			{asking === 'post' && (
				<PostDialog
					board={board}
					room={name}
					onClose={() => setAsking(undefined)}
					onDone={() => {
						setPosted(posted + 1);
						room.reload();
					}}
				/>
			)}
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
					{r?.access === 'members' && r.direct === null && <Note tone="warn">{t.members.deleteWarn}</Note>}
				</Confirm>
			)}
		</>
	);
}

/** A message in the name of the site. */
function PostDialog({ board, room, onClose, onDone }: { board: string; room: string; onClose: () => void; onDone: () => void }) {
	const admin = useAdmin();
	const [body, setBody] = useState('');
	const [name, setName] = useState('');
	const [silent, setSilent] = useState(false);
	const [wrong, setWrong] = useState<string>();
	// The same for each try, so that one whose answer was lost is not written twice.
	const [id] = useState(() => crypto.randomUUID());
	const act = useAction(async () => {
		await admin.board(board).room(room).post({ id, body: body.trim(), ...(silent ? { silent } : {}), ...(name.trim() ? { as: { name: name.trim() } } : {}) });
		say(t.rooms.posted);
		onDone();
		onClose();
	});
	return (
		<Dialog title={t.rooms.postTitle} onClose={onClose}>
			<form
				noValidate
				onSubmit={(e) => {
					e.preventDefault();
					const bad = !body.trim() ? t.rooms.postEmpty : new TextEncoder().encode(body.trim()).length > 16 * 1024 ? t.rooms.postLong : undefined;
					setWrong(bad);
					if (!bad) act.run();
				}}
			>
				<p>{t.rooms.postHint}</p>
				<TextArea label={t.rooms.postBody} error={wrong} value={body} onChange={(e) => setBody(e.target.value)} />
				<TextField label={t.rooms.postName} hint={t.rooms.postNameHint} placeholder="system" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
				<Check label={t.rooms.postSilent} hint={t.rooms.postSilentHint} checked={silent} onChange={(e) => setSilent(e.target.checked)} />
				<Problem error={act.error} />
				<div className="buttons">
					<Button onClick={onClose}>{t.common.cancel}</Button>
					<Button type="submit" look="primary" busy={act.busy}>
						{t.rooms.postAct}
					</Button>
				</div>
			</form>
		</Dialog>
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

/** Slow mode, which a moderator may change as well. */
function Pace({ room, onSaved }: { room: AdminRoom; onSaved: (r: AdminRoom) => void }) {
	const admin = useAdmin();
	const [slow, setSlow] = useState(room.slowMode);
	const save = useAction(async () => {
		onSaved(await admin.board(room.board).room(room.room).set({ slowMode: slow }));
		say(t.common.saved);
	});
	return (
		<Card title={t.guard.slow}>
			<form
				className="filters"
				onSubmit={(e) => {
					e.preventDefault();
					save.run();
				}}
			>
				<SlowMode value={slow} onChange={setSlow} inherits />
				<Button type="submit" busy={save.busy} disabled={slow === room.slowMode}>
					{t.guard.save(t.guard.slow)}
				</Button>
			</form>
			<Problem error={save.error} />
			<p className="hint">
				{t.guard.slowHint} {t.guard.perServer}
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

type Opened = { what: 'redact' | 'previews' | 'poll'; event: AdminEvent } | { what: 'ban' | 'mute'; event: AdminEvent };

/** Nobody reads along by opening a page: it takes a click, which is in the staff log. */
function Conversation({ board, room, all, onChange }: { board: string; room: AdminRoomDetails; all: boolean; onChange: () => void }) {
	const [reading, setReading] = useState(false);
	if (reading) return <Events board={board} room={room.room} head={room.headSeq} pins={room.pins} onChange={onChange} direct />;
	return (
		<Card title={t.rooms.messages}>
			<p>{all ? t.rooms.directAll : t.rooms.directReported}</p>
			<p className="hint">{t.rooms.directLogged}</p>
			<Button onClick={() => setReading(true)}>{all ? t.rooms.directRead : t.rooms.directReadReported}</Button>
		</Card>
	);
}

/** What says something of another event, and is no message. */
const relations = ['m.reaction', 'm.redaction', 'm.edit', 'm.vote', 'm.preview', 'm.poll_close', 'm.hold', 'm.release', 'm.pin', 'm.unpin'];

function Events({ board, room, head, pins, onChange, direct }: { board: string; room: string; head: number; pins: readonly AdminEvent[]; onChange: () => void; direct?: boolean }) {
	const admin = useAdmin();
	const [q, setQ] = useSearch();
	const log = !direct && q.get('view') === 'log';
	const thread = q.get('thread') ?? '';
	const [open, setOpen] = useState<Opened>();
	const [onlyReported, setOnlyReported] = useState(false);
	const events = usePages(`events ${board} ${room} ${log} ${thread}`, async (cursor) => {
		const at = admin.board(board).room(room);
		if (!log) {
			const page = await at.messages({ cursor, ...(thread ? { thread, order: 'old' } : {}) }).page();
			setOnlyReported(page.onlyReported);
			// Then it is a piece of the log, the oldest first, whatever was asked for.
			return page.onlyReported ? { ...page, items: page.items.filter((e) => !relations.includes(e.type)).reverse() } : page;
		}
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
						!direct && <Segments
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
			{onlyReported && !!events.items?.length && <Note>{t.rooms.directOnly}</Note>}
			{events.items?.length === 0 && <Empty title={t.rooms.nothing}>{onlyReported ? t.rooms.directNone : head > 0 && !thread ? t.rooms.allRemoved : t.rooms.nobodyWrote}</Empty>}
			{events.items && events.items.length > 0 && (
				<ol className="events">
					{events.items.map((e) => (
						<EventRow key={e.id} event={e} raw={log} onThread={onlyReported ? undefined : () => setQ({ thread: e.id, view: '' })} onAct={(what) => setOpen({ what, event: e })} actions={
								<>
									{!!e.previews?.length && !e.redacted && (
										<Button small look="quiet" onClick={() => setOpen({ what: 'previews', event: e })}>
											{t.rooms.removePreviews}
										</Button>
									)}
									{e.poll && !e.poll.closed && !e.redacted && !e.held && (
										<Button small look="quiet" onClick={() => setOpen({ what: 'poll', event: e })}>
											{t.rooms.closePoll}
										</Button>
									)}
									<PinButton event={e} pinned={pins.some((p) => p.id === e.id)} pin={pin} />
								</>
							}
						/>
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
			{(open?.what === 'previews' || open?.what === 'poll') && (
				<Confirm
					title={open.what === 'poll' ? t.rooms.closePollTitle : t.rooms.removePreviewsTitle}
					act={open.what === 'poll' ? t.rooms.closePoll : t.rooms.removePreviews}
					onClose={close}
					does={async () => {
						const at = admin.board(board).room(room);
						await (open.what === 'poll' ? at.closePoll(open.event) : at.removePreviews(open.event)).catch((e) => {
							if (failure(e).code !== 'already') throw e; // Its time was over, or a colleague did it.
						});
						say(open.what === 'poll' ? t.rooms.pollClosed : t.rooms.previewsRemoved);
						events.reload();
					}}
				>
					<p>{open.what === 'poll' ? t.rooms.closePollHint : t.rooms.removePreviewsHint}</p>
				</Confirm>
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

function PollOf({ poll: p }: { poll: AdminPoll }) {
	const votes = p.votes ?? [];
	return (
		<div className="poll">
			<Bars label={t.rooms.poll} most={Math.max(1, ...votes)} bars={p.options.map((name, i) => ({ name, value: votes[i] ?? 0 }))} />
			<p className="hint">
				{t.rooms.voters(p.voters, count(p.voters))}. {p.closed ? t.rooms.pollIsClosed : p.closesAt ? <>{t.rooms.pollCloses} <Time at={p.closesAt} /></> : t.rooms.pollIsOpen} {!p.named && t.rooms.pollSecret}
			</p>
		</div>
	);
}

/** What pages say of themselves. Their pictures are not loaded: the pages are strangers'. */
function Previews({ of }: { of?: readonly LinkPreview[] }) {
	if (!of?.length) return null;
	return (
		<ul className="previews" aria-label={t.rooms.previews}>
			{of.map((p) => (
				<li key={p.url}>
					<a href={p.url} target="_blank" rel="noreferrer">
						{p.title}
					</a>
					{p.description && <span className="hint"> {p.description}</span>}
				</li>
			))}
		</ul>
	);
}

export function EventRow({ event: e, raw, marks, place, onThread, onAct, badges, actions, as: As = 'li', children }: { event: AdminEvent; as?: 'li' | 'div'; raw?: boolean; marks?: readonly (readonly [number, number])[]; place?: React.ReactNode; badges?: React.ReactNode; actions?: React.ReactNode; children?: React.ReactNode; onThread?: () => void; onAct?: (what: Opened['what']) => void }) {
	const { base } = useArea();
	const reactions = Object.entries(e.reactions ?? {});
	const custom = !e.type.startsWith('m.');
	const removable = !e.redacted && !['m.redaction', 'm.edit', 'm.vote', 'm.preview', 'm.poll_close'].includes(e.type);
	const erased = e.sender.id === 'erased';
	const voter = e.sender.id === 'voter';
	// Somebody with a page, who can be banned.
	const person = (e.sender.kind === 'user' || e.sender.kind === 'anon') && !erased && !voter;
	const reason = (e.content as { reason?: unknown } | null)?.reason;
	return (
		<As className="event">
			<div className="by">
				{person ? (
					<Link to={`${base}/participants/${e.sender.id}`}>{e.sender.name || e.sender.id}</Link>
				) : erased || voter ? (
					<span className="faint">{erased ? t.rooms.erased : t.rooms.voter}</span>
				) : (
					<strong>{e.sender.kind === 'system' ? e.sender.name : t.rooms.staff}</strong>
				)}
				{e.sender.kind === 'system' && <Badge tone="info">{t.rooms.site}</Badge>}
				{e.sender.kind === 'anon' && !voter && <Badge>{t.rooms.anonymous}</Badge>}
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
						{onAct && person && (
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
			{!e.redacted && e.poll && <PollOf poll={e.poll} />}
			{e.type === 'm.vote' && !e.redacted && <p className="body">{e.options ? t.rooms.votedFor(e.options.map((n) => count(n + 1)).join(', ')) : t.rooms.voted}</p>}
			{e.type === 'm.redaction' && reason === 'expired' && <p className="faint">{t.rooms.expired}</p>}
			{!e.redacted && <Previews of={e.type === 'm.preview' ? (e.content as { previews?: LinkPreview[] } | null)?.previews : e.previews} />}
			{!e.redacted && e.content != null && e.type !== 'm.preview' && !(e.type === 'm.redaction' && reason === 'expired') && <pre>{JSON.stringify(e.content, null, 2)}</pre>}
			{!e.redacted && <Files files={e.files} />}
			<div className="meta">
				{place}
				{raw && <span>{t.rooms.number(e.seq)}</span>}
				{e.silent && <span>{t.rooms.silent}</span>}
				{e.expiresAt && !e.redacted && (
					<span>
						{t.rooms.expires} <Time at={e.expiresAt} />
					</span>
				)}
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
