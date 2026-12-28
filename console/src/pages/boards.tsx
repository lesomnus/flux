import { useEffect, useState } from 'react';
import { Anonymity, type Board, BodyFormat, DirectFrom, DirectStaff, ModerationMode, Pinners, Pollers, PresenceList, Preset, PreviewImages, Reporters, RoomAccess, RoomMakers, Who } from '../../gen/app/board_pb.js';
import { byId, dateOf, mostRows } from '../api/control.ts';
import { uuid } from '../api/ids.ts';
import { useApp, useArea } from '../context.tsx';
import { ageUnits, byteUnits, type Draft, draftOf, fileDefaults, type Mistakes, mistakes, newDraft, toAdd, toUpdate } from '../draft.ts';
import { count, duration, size } from '../format.ts';
import { t } from '../i18n/index.ts';
import { useAction, useLoad } from '../load.ts';
import { accesses, anonymities, beginners, formats, labelOf, levels, makers, modes, pictures, pinners, pollers, presenceLists, presets, rateText, reporters, staffReads, uploaders, whos } from '../options.ts';
import { navigate } from '../router.tsx';
import { Badge, Button, Card, Check, Choices, Confirm, Empty, Facts, Id, Link, LinkButton, Note, Problem, Read, say, Segments, SelectField, Snippet, Table, Tabs, TextArea, TextField, Time, Title } from '../ui/index.tsx';
import { setGuided, wasGuided } from './guide.tsx';
import { useLacks } from './billing.tsx';
import { Blocklist } from './review.tsx';
import { Rooms } from './rooms.tsx';
import { BoardEmoji } from './emoji.tsx';
import { GuardTab } from './guard.tsx';
import { BoardAnalytics } from './analytics.tsx';
import { BoardUsage } from './usage.tsx';

export function Boards() {
	const { can, admin } = useApp();
	const { id, base, boards } = useArea();
	// Once, and to a customer's own people: the operator who looks into an empty tenant has no use for it.
	const guide = can.addBoard && !base && !can.operate && boards.data?.items.length === 0 && !wasGuided(id);
	useEffect(() => {
		if (guide) navigate('/start', { replace: true });
	}, [guide]);
	if (guide) return null;
	return (
		<>
			<Title actions={
					<>
						{admin && can.moderate && <LinkButton to={`${base}/emoji`}>{t.emoji.title}</LinkButton>}
						{can.addBoard && <LinkButton to={`${base}/boards/new`} look="primary">{t.boards.add}</LinkButton>}
					</>
				} sub={t.boards.sub}>
				{t.boards.title}
			</Title>
			<Card flush>
				<Read of={boards}>
					{({ items, more }) =>
						items.length === 0 ? (
							<Empty title={t.boards.empty}>
								<p>{can.addBoard ? t.boards.emptyCan : t.boards.emptyCannot}</p>
								{can.addBoard && <Link to={`${base}/start`}>{t.guide.open}</Link>}
							</Empty>
						) : (
							<>
								<Table label={t.boards.title} head={[t.common.board, t.common.kind, t.boards.reading, t.boards.writing, t.boards.id, t.common.created]}>
									{items.map((b) => (
										<tr key={uuid(b.id)}>
											<td className="name">
												<Link to={`${base}/boards/${uuid(b.id)}`}>{b.name || b.alias}</Link>
												{b.name && <div className="hint">{b.alias}</div>}
											</td>
											<td>{labelOf(presets(), b.preset)}</td>
											<td>{b.publicRead ? t.boards.readPublic : t.boards.readSession}</td>
											<td>{b.write === Who.WRITERS ? <Badge tone="info">{t.who.writers}</Badge> : labelOf(whos(), b.write)}</td>
											<td>
												<Id id={uuid(b.id)} cut />
											</td>
											<td className="num">
												<Time at={dateOf(b.dateCreated)} />
											</td>
										</tr>
									))}
								</Table>
								{more && <p className="more hint">{t.common.onlyFirst(count(mostRows))}</p>}
							</>
						)
					}
				</Read>
			</Card>
		</>
	);
}

export function NewBoard() {
	const { control } = useApp();
	const area = useArea();
	const add = useAction(async (d: Draft) => {
		const b = await control.board.add({ ...toAdd(d), tenant: byId(area.id) });
		area.boards.reload();
		say(t.boards.wasCreated);
		navigate(`${area.base}/boards/${uuid(b.id)}`);
	});
	return (
		<>
			<Title above={<Link to={`${area.base}/boards`}>{t.boards.title}</Link>}>{t.boards.add}</Title>
			<BoardForm from={newDraft()} fresh act={t.boards.create} busy={add.busy} onSubmit={(d) => add.run(d)} cancel={() => navigate(`${area.base}/boards`)}>
				<Problem error={add.error} />
			</BoardForm>
		</>
	);
}

const boardSelect = { all: true } as const;

export function BoardPages({ id, tab }: { id: string; tab: string }) {
	const { control, can, admin } = useApp();
	const area = useArea();
	const board = useLoad(`board ${id}`, () => control.board.get({ ref: byId(id), select: boardSelect }));
	const at = `${area.base}/boards/${id}`;
	const b = board.data;
	return (
		<>
			<Title above={<Link to={`${area.base}/boards`}>{t.boards.title}</Link>} badges={b && <Badge>{labelOf(presets(), b.preset)}</Badge>} sub={b?.desc}>
				{b ? b.name || b.alias : t.common.board}
			</Title>
			<Tabs
				label={t.common.board}
				tabs={[
					{ to: at, label: t.boards.overview },
					...(can.editBoard || can.eraseBoard ? [{ to: `${at}/settings`, label: t.boards.settings }] : []),
					...(admin && can.moderate ? [{ to: `${at}/rooms`, label: t.common.rooms }, { to: `${at}/guard`, label: t.guard.title }, { to: `${at}/blocklist`, label: t.blocklist.title }, { to: `${at}/emoji`, label: t.emoji.title }, { to: `${at}/analytics`, label: t.analytics.title }, { to: `${at}/usage`, label: t.usage.title }] : []),
				]}
			/>
			{tab === 'rooms' ? (
				<Rooms board={id} />
			) : tab === 'guard' ? (
				<GuardTab board={id} />
			) : tab === 'blocklist' ? (
				<Blocklist board={id} />
			) : tab === 'emoji' ? (
				<BoardEmoji board={id} />
			) : tab === 'analytics' ? (
				<BoardAnalytics board={id} />
			) : tab === 'usage' ? (
				<BoardUsage board={id} />
			) : (
				<Read of={board}>{(b) => (tab === 'settings' ? <Settings key={uuid(b.id) + (b.dateUpdated ? `${b.dateUpdated.seconds}.${b.dateUpdated.nanos}` : '')} board={b} onSaved={board.set} reload={board.reload} /> : <Overview board={b} />)}</Read>
			)}
		</>
	);
}

function Overview({ board: b }: { board: Board }) {
	const { can } = useApp();
	const { base } = useArea();
	const id = uuid(b.id);
	const r = b.retention;
	const kept = [
		r?.maxAgeSeconds ? duration(r.maxAgeSeconds) : '',
		r?.maxEvents ? t.boards.eventCount(r.maxEvents, count(r.maxEvents)) : '',
		r?.maxBytes ? size(Number(r.maxBytes)) : '',
	].filter(Boolean);
	return (
		<>
			<Card title={t.boards.settings}>
				<Facts
					items={[
						[t.boards.boardId, <Id key="id" id={id} />],
						[t.common.alias, b.alias],
						[t.boards.visitors, labelOf(anonymities(), b.anonymity)],
						[t.boards.reading, b.publicRead ? t.boards.readPublicLong : t.boards.readSession],
						[t.boards.userIds, b.userIds ? t.boards.userIdsShown : t.boards.userIdsHidden],
						[t.boards.mayWrite, labelOf(whos(), b.write)],
						[t.boards.mayReact, labelOf(whos(), b.react)],
						[t.boards.mayPin, labelOf(pinners(), b.pin || Pinners.WRITERS)],
						[t.boards.presenceList, labelOf(presenceLists(), b.presenceList || PresenceList.OFF)],
						[t.boards.sites, b.origins?.items.length ? b.origins.items.join(', ') : t.common.any],
						[t.boards.keeps, kept.length ? t.boards.keepsAbout(kept) : t.boards.keepsAll],
						[t.boards.rates, t.boards.rateOf(rateText(b.limits?.participant), rateText(b.limits?.room))],
						[t.boards.moderation, moderationText(b)],
						[t.boards.features, [b.features?.typing && t.boards.typing, b.features?.presence && t.boards.presence, b.features?.roomList && t.boards.roomList, b.features?.search && t.common.search, b.features?.notifications && t.form.notifications].filter(Boolean).join(', ') || t.common.none],
						[t.form.content, contentText(b)],
						[t.form.rooms, roomsText(b)],
						[t.form.direct, directText(b)],
						[t.form.files, b.features?.files ? t.boards.filesOf(size(Number(b.files?.maxBytes || fileDefaults.size * byteUnits.MiB)), count(b.files?.maxCount || fileDefaults.count), labelOf(uploaders(), b.files?.upload || Who.USERS)) : t.common.off],
						[t.boards.changed, <Time key="t" at={dateOf(b.dateUpdated)} />],
					]}
				/>
				{kept.length > 0 && <p className="hint">{t.form.keepsHint}</p>}
			</Card>
			<Card title={t.boards.embed} actions={can.addBoard && <Link to={`${base}/start?board=${id}`}>{t.guide.walk}</Link>}>
				<Embed board={b} />
			</Card>
		</>
	);
}

/** How a site takes the board in, in the way that it is built. */
export function Embed({ board: b }: { board: Board }) {
	const { info } = useApp();
	const [way, setWay] = useState<'tag' | 'react' | 'plain'>('tag');
	const url = info.messageServer || 'https://flux.example.com';
	const id = uuid(b.id);
	return (
		<>
			<p>{way === 'tag' ? t.boards.tagHint : t.boards.embedHint} {t.boards.roomHint}</p>
			<div>
				<Segments
					label={t.boards.way}
					options={[
						{ value: 'tag', label: t.boards.tag },
						{ value: 'react', label: 'React' },
						{ value: 'plain', label: 'JavaScript' },
					]}
					value={way}
					onChange={setWay}
				/>
			</div>
			{way === 'tag' && (
				<>
					<Snippet label={t.boards.withTag} code={tagSnippet(url, id, b)} />
					<p className="hint">{t.boards.tagFile(<a href={wholeFile} download>{wholeFile.slice(1)}</a>)}</p>
				</>
			)}
			{way === 'react' && <Snippet label={t.boards.withReact} code={reactSnippet(url, id, b)} />}
			{way === 'plain' && <Snippet label={t.boards.withoutReact} code={plainSnippet(url, id, b)} />}
			{way !== 'tag' && <p className="hint">{t.boards.notOnNpm}</p>}
			{b.preset === Preset.CHAT && <p className="hint">{t.boards.chatSocket}</p>}
			{!info.messageServer && <Note tone="warn">{t.boards.noServer(url)}</Note>}
			{b.anonymity === Anonymity.OFF && <Note>{t.boards.needsToken}</Note>}
		</>
	);
}

function moderationText({ moderation: m }: Board): string {
	return [
		labelOf(modes(), m?.mode || ModerationMode.NONE),
		m?.reports === Reporters.OFF ? t.form.reportOff : m?.hideAfter ? t.boards.hidesAfter(count(m.hideAfter)) : '',
		m?.maxLinks ? t.boards.linksAtMost(count(m.maxLinks)) : '',
		m?.repeat && m.repeat !== 'off' ? t.boards.sameText(rateText(m.repeat)) : '',
	]
		.filter(Boolean)
		.join(', ');
}

function contentText({ content: c }: Board): string {
	return [
		c?.format === BodyFormat.PLAIN ? t.form.formatPlain : t.form.formatMarkdown,
		c?.previews ? t.boards.previews(count(c.previews)) : '',
		c?.polls && c.polls !== Pollers.OFF ? t.boards.polls(labelOf(pollers(), c.polls)) : '',
		c?.reactions.length ? t.boards.reactionsOf(c.reactions.slice(0, 12).join(' ') + (c.reactions.length > 12 ? ' …' : '')) : '',
	]
		.filter(Boolean)
		.join(', ');
}

function roomsText({ memberRooms: m }: Board): string {
	const may = m?.create || RoomMakers.OFF;
	return [labelOf(accesses(), m?.access || RoomAccess.OPEN), may === RoomMakers.OFF ? '' : t.boards.makeRooms(labelOf(makers(), may))].filter(Boolean).join(', ');
}

function directText({ direct: d }: Board): string {
	const from = d?.from || DirectFrom.OFF;
	return from === DirectFrom.OFF ? t.form.directOff : `${labelOf(beginners(), from)}, ${t.boards.staffRead(labelOf(staffReads(), d?.staff || DirectStaff.REPORTED))}`;
}

const asksToken = (b: Board) => b.anonymity === Anonymity.OFF || b.write !== Who.ANYONE;

const options = (url: string, id: string, b: Board, indent: string) =>
	[`url: '${url}'`, `board: '${id}'`, ...(b.publicRead ? ['publicRead: true'] : []), ...(asksToken(b) ? ["userToken: () => fetch('/api/flux-token').then((r) => (r.ok ? r.text() : null))"] : [])]
		.map((v) => `${indent}${v},\n`)
		.join('');

/** The tags of @lesomnus/flux-elements, which the console's own server has at this path (`npm run elements`). */
export const elementsFile = '/flux-elements.iife.js';
/** The same in one file, to copy; the other one loads what is next to it. */
const wholeFile = '/flux-elements.all.iife.js';
export const tagOf = (b: Board) => (b.preset === Preset.CHAT ? 'flux-chat' : 'flux-comments');

export function tagSnippet(url: string, id: string, b: Board): string {
	const tag = tagOf(b);
	const signed = `
<!-- Who the visitor is: the token that your backend signs -->
<script type="module">
  FluxElements.configure({
    userToken: () => fetch('/api/flux-token').then((r) => (r.ok ? r.text() : null)),
  });
</script>
`;
	return `<!-- Once on the page -->
<script defer src="${window.location.origin}${elementsFile}"
  data-url="${url}"
  data-board="${id}"></script>

<!-- Where it goes, with a room for each post or channel -->
<${tag} room="${b.preset === Preset.CHAT ? 'lobby' : 'post-42'}"></${tag}>
${asksToken(b) ? signed : ''}`;
}

export function reactSnippet(url: string, id: string, b: Board): string {
	const chat = b.preset === Preset.CHAT;
	const list = chat ? 'useTimeline' : 'useMessages';
	return `import { createFlux } from '@lesomnus/flux';
import { FluxProvider, ${list}, useSend } from '@lesomnus/flux-react';

const flux = createFlux({
${options(url, id, b, '  ')}});

export const ${chat ? 'Chat' : 'Comments'} = ({ room }: { room: string }) => (
  <FluxProvider flux={flux}><List room={room} /></FluxProvider>
);

function List({ room }: { room: string }) {
  const { messages } = ${chat ? 'useTimeline(room)' : "useMessages(room, { order: 'new' })"};
  const { send } = useSend(room);
  return <>
    {messages.map((m) => <p key={m.id}><b>{m.sender.name}</b> {m.body}</p>)}
    <button onClick={() => send('Hello!')}>Say hello</button>
  </>;
}
`;
}

export function plainSnippet(url: string, id: string, b: Board): string {
	const chat = b.preset === Preset.CHAT;
	return `import { createFlux } from '@lesomnus/flux';

const flux = createFlux({
${options(url, id, b, '  ')}});
const room = flux.room('${chat ? 'lobby' : 'post-42'}');
${
	chat
		? `room.subscribe();
room.timeline.subscribe(() => draw(room.timeline.getSnapshot().messages));`
		: `const { messages } = await room.messages({ order: 'new', limit: 20 });`
}
await room.send('Hello!');
`;
}

function Settings({ board, onSaved, reload }: { board: Board; onSaved: (b: Board) => void; reload: () => void }) {
	const { control, can } = useApp();
	const area = useArea();
	const [erasing, setErasing] = useState(false);
	const save = useAction(async (d: Draft) => {
		const req = toUpdate(board, d);
		if (!req) return say(t.boards.nothingChanged);
		await control.board.update(req);
		// Read again: what an update answers is not promised to be the whole row.
		onSaved(await control.board.get({ ref: byId(uuid(board.id)), select: boardSelect }));
		area.boards.reload();
		say(t.common.saved);
	});
	return (
		<>
			{can.editBoard ? (
				<BoardForm from={draftOf(board)} act={t.common.save} busy={save.busy} onSubmit={(d) => save.run(d)}>
					<Problem error={save.error} />
					{save.error?.code === 'aborted' && (
						<Note tone="warn">
							<p>{t.boards.stale}</p>
							<Button small onClick={reload}>
								{t.boards.loadAgain}
							</Button>
						</Note>
					)}
				</BoardForm>
			) : (
				<Note>{t.boards.adminsOnly}</Note>
			)}
			{can.eraseBoard && (
				<Card title={t.boards.erase}>
					<p>{t.boards.eraseHint}</p>
					<div>
						<Button onClick={() => setErasing(true)}>
							{t.boards.eraseAsk}
						</Button>
					</div>
				</Card>
			)}
			{erasing && (
				<Confirm
					title={t.boards.eraseTitle(board.name || board.alias)}
					act={t.boards.erase}
					word={board.alias}
					onClose={() => setErasing(false)}
					does={async () => {
						setGuided(area.id);
						await control.board.erase({ key: { case: 'id', value: board.id } });
						area.boards.reload();
						say(t.boards.erased);
						navigate(`${area.base}/boards`);
					}}
				>
					<p>{t.boards.eraseWarn}</p>
					<p className="hint">{t.boards.eraseKept}</p>
				</Confirm>
			)}
		</>
	);
}

interface FormProps {
	from: Draft;
	fresh?: boolean;
	act: string;
	busy: boolean;
	onSubmit: (d: Draft) => void;
	cancel?: () => void;
	children?: React.ReactNode;
}

function BoardForm({ from, fresh, act, busy, onSubmit, cancel, children }: FormProps) {
	const [d, setD] = useState(from);
	const [wrong, setWrong] = useState<Mistakes>({});
	const set = (v: Partial<Draft>) => setD({ ...d, ...v });
	const lacks = useLacks();
	// What was on before can be turned off, and on again until it is saved.
	const gate = (feature: 'files' | 'search') => ({ disabled: !!lacks(feature) && !from[feature] });
	const holding = from.mode !== ModerationMode.NONE;
	const type = (k: 'alias' | 'name' | 'desc' | 'origins' | 'age' | 'events' | 'bytes' | 'participantRate' | 'roomRate' | 'hideAfter' | 'maxLinks' | 'repeat' | 'fileSize' | 'fileCount' | 'fileTypes' | 'window' | 'pause' | 'daily' | 'reactions' | 'ownRooms' | 'directPeople') => ({
		value: d[k],
		error: wrong[k],
		onChange: (e: { target: { value: string } }) => set({ [k]: e.target.value }),
	});
	return (
		<form
			className="narrow"
			noValidate
			onSubmit={(e) => {
				e.preventDefault();
				const m = mistakes(d);
				setWrong(m);
				if (Object.keys(m).length === 0) return onSubmit(d);
				const form = e.currentTarget;
				setTimeout(() => form.querySelector<HTMLElement>('[aria-invalid]')?.focus());
			}}
		>
			<Card title={t.form.basics}>
				<TextField label={t.common.alias} hint={t.form.aliasHint} {...type('alias')} />
				<TextField label={t.common.name} hint={t.form.nameHint} maxLength={200} {...type('name')} />
				<TextField label={t.form.desc} {...type('desc')} />
				<Choices
					legend={t.common.kind}
					hint={fresh ? undefined : t.form.presetHint}
					options={presets()}
					value={d.preset}
					onChange={(preset) => set(fresh ? { preset, typing: preset === Preset.CHAT, presence: preset === Preset.CHAT } : { preset })}
				/>
			</Card>
			<Card title={t.form.who}>
				<Choices legend={t.boards.visitors} options={anonymities()} value={d.anonymity} onChange={(anonymity) => set({ anonymity })} />
				{!fresh && d.anonymity !== from.anonymity && <Note tone="warn">{t.form.anonymousWarn}</Note>}
				<Check label={t.form.publicRead} hint={t.form.publicReadHint} checked={d.publicRead} onChange={(e) => set({ publicRead: e.target.checked })} />
				<Check label={t.form.userIds} hint={t.form.userIdsHint} checked={d.userIds} onChange={(e) => set({ userIds: e.target.checked })} />
				{d.userIds && (
					<Note tone="warn" title={d.publicRead ? t.form.userIdsPublic : t.form.userIdsWarn}>
						{d.publicRead ? t.form.userIdsPublicWhy : t.form.userIdsWhy}
					</Note>
				)}
				<Choices legend={t.boards.mayWrite} hint={t.form.writeHint} options={whos()} value={d.write} onChange={(write) => set({ write })} />
				<Choices legend={t.boards.mayReact} options={whos()} value={d.react} onChange={(react) => set({ react })} />
				<Choices legend={t.boards.mayPin} hint={t.form.pinHint} options={pinners()} value={d.pin} onChange={(pin) => set({ pin })} />
				{d.anonymity === Anonymity.OFF && (d.write === Who.ANYONE || d.react === Who.ANYONE) && <Note>{t.form.offNote}</Note>}
			</Card>
			<Card title={t.form.where}>
				<TextArea label={t.boards.sites} hint={t.form.originsHint} placeholder="https://www.example.com" {...type('origins')} />
			</Card>
			<Card title={t.form.keeps}>
				<p className="hint">{t.form.keepsHint} {t.form.keepsEmpty}</p>
				<div className="withunit">
					<TextField label={t.form.age} inputMode="numeric" placeholder={t.form.noLimit} {...type('age')} />
					<SelectField label={t.form.ageUnit} value={d.ageUnit} onChange={(e) => set({ ageUnit: e.target.value as Draft['ageUnit'] })}>
						{(Object.keys(ageUnits) as Draft['ageUnit'][]).map((u) => (
							<option key={u} value={u}>
								{t.form.units[u]}
							</option>
						))}
					</SelectField>
				</div>
				<p className="hint">{t.form.ageHint}</p>
				<TextField label={t.form.events} inputMode="numeric" placeholder={t.form.noLimit} hint={t.form.eventsHint} {...type('events')} />
				<div className="withunit">
					<TextField label={t.form.size} inputMode="numeric" placeholder={t.form.noLimit} {...type('bytes')} />
					<SelectField label={t.form.sizeUnit} value={d.bytesUnit} onChange={(e) => set({ bytesUnit: e.target.value as Draft['bytesUnit'] })}>
						{Object.keys(byteUnits).map((u) => (
							<option key={u} value={u}>
								{u === 'bytes' ? t.form.bytes : u}
							</option>
						))}
					</SelectField>
				</div>
				<p className="hint">{t.form.sizeHint}</p>
				{!fresh && tighter(from, d) && <Note tone="warn">{t.form.tighter}</Note>}
			</Card>
			<Card title={t.boards.moderation}>
				<p className="hint">{t.form.moderationHint}</p>
				<Choices legend={t.form.mode} hint={lacks('holds')} options={modes().map((o) => ({ ...o, disabled: !!lacks('holds') && !holding && o.value !== ModerationMode.NONE }))} value={d.mode} onChange={(mode) => set({ mode })} />
				<TextField label={t.form.maxLinks} inputMode="numeric" placeholder={t.form.noLimit} hint={t.form.maxLinksHint} {...type('maxLinks')} />
				<TextField label={t.form.repeat} placeholder={t.form.noLimit} hint={t.form.repeatHint} spellCheck={false} {...type('repeat')} />
				<Choices legend={t.form.reports} options={reporters()} value={d.reports} onChange={(reports) => set({ reports })} />
				<TextField label={t.form.hideAfter} inputMode="numeric" placeholder={t.form.neverHide} hint={t.form.hideAfterHint} disabled={d.reports === Reporters.OFF} {...type('hideAfter')} />
			</Card>
			<Card title={t.form.rates}>
				<p className="hint">{t.form.ratesHint}</p>
				<p className="hint">{t.form.ratesFormat}</p>
				<TextField label={t.form.rateParticipant} hint={t.form.rateParticipantHint} spellCheck={false} {...type('participantRate')} />
				<TextField label={t.form.rateRoom} hint={t.form.rateRoomHint} spellCheck={false} {...type('roomRate')} />
			</Card>
			<Card title={t.form.features}>
				<Check label={t.form.typing} hint={t.form.typingHint} checked={d.typing} onChange={(e) => set({ typing: e.target.checked })} />
				<Check label={t.form.presence} hint={t.form.presenceHint} checked={d.presence || d.presenceList !== PresenceList.OFF} disabled={d.presenceList !== PresenceList.OFF} onChange={(e) => set({ presence: e.target.checked })} />
				<Choices legend={t.boards.presenceList} hint={t.form.listHint} options={presenceLists()} value={d.presenceList} onChange={(presenceList) => set({ presenceList })} />
				{d.presenceList !== PresenceList.OFF && d.publicRead && <Note tone="warn">{t.form.listPublic}</Note>}
				<Check label={t.form.roomList} hint={t.form.roomListHint} checked={d.roomList} onChange={(e) => set({ roomList: e.target.checked })} />
				<Check label={t.form.search} hint={lacks('search') ?? t.form.searchHint} {...gate('search')} checked={d.search} onChange={(e) => set({ search: e.target.checked })} />
				{d.search && !d.roomList && d.publicRead && <Note>{t.form.searchRooms}</Note>}
			</Card>
			<Card title={t.form.content}>
				<Choices legend={t.form.format} hint={t.form.formatHint} options={formats()} value={d.format} onChange={(format) => set({ format })} />
				{d.format === BodyFormat.MARKDOWN && <Check label={t.form.images} hint={t.form.imagesHint} checked={d.images} onChange={(e) => set({ images: e.target.checked })} />}
				<SelectField label={t.form.previews} hint={t.form.previewsHint} value={d.previews} onChange={(e) => set({ previews: Number(e.target.value) })}>
					{[0, 1, 2, 3, 4, 5].map((n) => (
						<option key={n} value={n}>
							{t.form.previewCount(n)}
						</option>
					))}
				</SelectField>
				{d.previews > 0 && (
					<>
						<Note title={t.form.previewsFetch}>{t.form.previewsFetchHint}</Note>
						<Choices legend={t.form.pictures} options={pictures()} value={d.previewImages} onChange={(previewImages) => set({ previewImages })} />
						{d.previewImages === PreviewImages.LINK && (
							<Note tone="warn" title={t.form.picturesWarn}>
								{t.form.picturesWhy}
							</Note>
						)}
					</>
				)}
				<Choices legend={t.form.polls} hint={t.form.pollsHint} options={pollers()} value={d.polls} onChange={(polls) => set({ polls })} />
				{d.polls !== Pollers.OFF && (
					<>
						<Choices legend={t.form.vote} hint={t.form.voteHint} options={whos().map(({ value, label }) => ({ value, label }))} value={d.vote} onChange={(vote) => set({ vote })} />
						{d.vote === Who.ANYONE && <Note tone="warn">{t.form.voteAnyone}</Note>}
					</>
				)}
				<TextField label={t.form.reactions} hint={t.form.reactionsHint} placeholder={t.common.any} {...type('reactions')} />
			</Card>
			<Card title={t.form.rooms}>
				<Choices legend={t.form.access} hint={t.form.accessHint} options={accesses()} value={d.access} onChange={(access) => set({ access })} />
				{!fresh && d.access !== from.access && <Note tone="warn">{d.access === RoomAccess.MEMBERS ? t.form.accessCloses : t.form.accessOpens}</Note>}
				<Choices legend={t.form.makers} hint={t.form.makersHint} options={makers()} value={d.makers} onChange={(makers) => set({ makers })} />
				{d.makers !== RoomMakers.OFF && <TextField label={t.form.ownRooms} inputMode="numeric" {...type('ownRooms')} />}
			</Card>
			<Card title={t.form.direct}>
				<Choices legend={t.form.directFrom} hint={t.form.directHint} options={beginners()} value={d.directFrom} onChange={(directFrom) => set({ directFrom })} />
				{d.directFrom !== DirectFrom.OFF && (
					<>
						<Note tone="warn" title={t.form.notEncrypted}>
							{t.form.notEncryptedWhy}
						</Note>
						<Choices legend={t.form.staffRead} options={staffReads()} value={d.directStaff} onChange={(directStaff) => set({ directStaff })} />
						<Check label={t.form.directAnonymous} hint={t.form.directAnonymousHint} checked={d.directAnonymous} onChange={(e) => set({ directAnonymous: e.target.checked })} />
						<TextField label={t.form.directPeople} inputMode="numeric" hint={t.form.directPeopleHint} {...type('directPeople')} />
					</>
				)}
			</Card>
			<Card title={t.form.files}>
				<Check label={t.form.filesOn} hint={lacks('files') ?? t.form.filesHint} {...gate('files')} checked={d.files} onChange={(e) => set({ files: e.target.checked })} />
				{d.files && (
					<>
						<Choices legend={t.form.upload} hint={t.form.uploadHint} options={uploaders()} value={d.upload} onChange={(upload) => set({ upload })} />
						{d.upload === Who.ANYONE && (
							<Note tone="warn" title={t.form.uploadAnyoneWarn}>
								{t.form.uploadAnyoneWhy}
							</Note>
						)}
						<div className="withunit">
							<TextField label={t.form.fileSize} inputMode="numeric" {...type('fileSize')} />
							<SelectField label={t.form.fileSizeUnit} value={d.fileSizeUnit} onChange={(e) => set({ fileSizeUnit: e.target.value as Draft['fileSizeUnit'] })}>
								{Object.keys(byteUnits).map((u) => (
									<option key={u} value={u}>
										{u === 'bytes' ? t.form.bytes : u}
									</option>
								))}
							</SelectField>
						</div>
						<TextField label={t.form.fileCount} inputMode="numeric" hint={t.form.fileCountHint} {...type('fileCount')} />
						<TextArea label={t.form.fileTypes} hint={t.form.fileTypesHint} {...type('fileTypes')} />
						<Note title={t.form.filesNot}>{t.form.filesNotHint}</Note>
					</>
				)}
			</Card>
			<Card title={t.form.notifications}>
				<Check label={t.form.notificationsOn} hint={t.form.notificationsHint} checked={d.notifications} onChange={(e) => set({ notifications: e.target.checked })} />
				{d.notifications && (
					<>
						<Note title={t.form.pushNeeds}>
							{t.form.pushNeedsHint} {lacks('webhooks') && t.form.notifyNoWebhooks}
						</Note>
						{d.anonymity === Anonymity.SESSION && <Note tone="warn">{t.form.notifySession}</Note>}
						<Choices legend={t.form.level} hint={t.form.levelHint} options={levels()} value={d.level} onChange={(level) => set({ level })} />
						<Check label={t.form.autoFollow} hint={t.form.autoFollowHint} checked={d.autoFollow} onChange={(e) => set({ autoFollow: e.target.checked })} />
						<Check label={t.form.snippet} hint={t.form.snippetHint} checked={d.snippet} onChange={(e) => set({ snippet: e.target.checked })} />
						<div className="withunit">
							<TextField label={t.form.window} inputMode="numeric" {...type('window')} />
							<SelectField label={t.form.windowUnit} value={d.windowUnit} onChange={(e) => set({ windowUnit: e.target.value as Draft['windowUnit'] })}>
								{(['hours', 'minutes', 'seconds'] as const).map((u) => (
									<option key={u} value={u}>
										{t.form.units[u]}
									</option>
								))}
							</SelectField>
						</div>
						<p className="hint">{t.form.windowHint}</p>
						<div className="withunit">
							<TextField label={t.form.pause} inputMode="numeric" {...type('pause')} />
							<SelectField label={t.form.pauseUnit} value={d.pauseUnit} onChange={(e) => set({ pauseUnit: e.target.value as Draft['pauseUnit'] })}>
								{(['hours', 'minutes', 'seconds'] as const).map((u) => (
									<option key={u} value={u}>
										{t.form.units[u]}
									</option>
								))}
							</SelectField>
						</div>
						<p className="hint">{t.form.pauseHint}</p>
						<TextField label={t.form.daily} inputMode="numeric" hint={t.form.dailyHint} {...type('daily')} />
						<SelectField label={t.form.digestHour} hint={t.form.digestHourHint} value={d.digestHour} onChange={(e) => set({ digestHour: Number(e.target.value) })}>
							{Array.from({ length: 24 }, (_, h) => (
								<option key={h} value={h}>
									{String(h).padStart(2, '0')}:00
								</option>
							))}
						</SelectField>
					</>
				)}
			</Card>
			{children}
			<p className="hint">{t.form.directory}</p>
			<div className="buttons">
				{cancel && <Button onClick={cancel}>{t.common.cancel}</Button>}
				<Button type="submit" look="primary" busy={busy}>
					{act}
				</Button>
			</div>
		</form>
	);
}

/** Whether a bound is set or lowered. */
function tighter(was: Draft, d: Draft): boolean {
	const bounds = (v: Draft) => [Number(v.age || 0) * ageUnits[v.ageUnit], Number(v.events || 0), Number(v.bytes || 0) * byteUnits[v.bytesUnit]].map((n) => n || Number.POSITIVE_INFINITY);
	const before = bounds(was);
	return bounds(d).some((n, i) => n < (before[i] ?? 0));
}
