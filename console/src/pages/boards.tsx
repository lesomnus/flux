import { useState } from 'react';
import { Anonymity, type Board, Preset, Who } from '../../gen/app/board_pb.js';
import { byId, dateOf, mostRows } from '../api/control.ts';
import { uuid } from '../api/ids.ts';
import { useApp, useArea } from '../context.tsx';
import { ageUnits, byteUnits, type Draft, draftOf, type Mistakes, mistakes, newDraft, toAdd, toUpdate } from '../draft.ts';
import { count, duration, size } from '../format.ts';
import { anonymities, presets, text, whos } from '../limits.ts';
import { useAction, useLoad } from '../load.ts';
import { navigate } from '../router.tsx';
import { Badge, Button, Card, Check, Choices, Confirm, Empty, Facts, Id, Link, LinkButton, Note, Problem, Read, say, SelectField, Snippet, Table, Tabs, TextArea, TextField, Time, Title } from '../ui/index.tsx';
import { Rooms } from './rooms.tsx';
import { BoardUsage } from './usage.tsx';

const presetName = { [Preset.COMMENTS]: 'Comments', [Preset.CHAT]: 'Chat', [Preset.UNSPECIFIED]: '—' };
const label = <T,>(options: { value: T; label: string }[], v: T) => options.find((o) => o.value === v)?.label ?? '—';

export function Boards() {
	const { can } = useApp();
	const { base, boards } = useArea();
	return (
		<>
			<Title actions={can.addBoard && <LinkButton to={`${base}/boards/new`} look="primary">New board</LinkButton>} sub="A board is one place you embed: the comments of a blog, a chat. It has a room for each post or channel.">
				Boards
			</Title>
			<Card flush>
				<Read of={boards}>
					{({ items, more }) =>
						items.length === 0 ? (
							<Empty title="No boards yet">{can.addBoard ? 'Make one, then hand its id to the SDK on your site.' : 'An administrator of yours can make one.'}</Empty>
						) : (
							<>
								<Table label="Boards" head={['Board', 'Kind', 'Reading', 'Writing', 'Id', 'Made']}>
									{items.map((b) => (
										<tr key={uuid(b.id)}>
											<td className="name">
												<Link to={`${base}/boards/${uuid(b.id)}`}>{b.name || b.alias}</Link>
												{b.name && <div className="hint">{b.alias}</div>}
											</td>
											<td>{presetName[b.preset]}</td>
											<td>{b.publicRead ? 'Public' : 'With a session'}</td>
											<td>{b.write === Who.WRITERS ? <Badge tone="info">Writers only</Badge> : label(whos, b.write)}</td>
											<td>
												<Id id={uuid(b.id)} cut />
											</td>
											<td className="num">
												<Time at={dateOf(b.dateCreated)} />
											</td>
										</tr>
									))}
								</Table>
								{more && <p className="more hint">Only the first {count(mostRows)} are shown.</p>}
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
		say('The board is made.');
		navigate(`${area.base}/boards/${uuid(b.id)}`);
	});
	return (
		<>
			<Title above={<Link to={`${area.base}/boards`}>Boards</Link>}>New board</Title>
			<BoardForm from={newDraft()} fresh act="Make the board" busy={add.busy} onSubmit={(d) => add.run(d)} cancel={() => navigate(`${area.base}/boards`)}>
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
			<Title above={<Link to={`${area.base}/boards`}>Boards</Link>} badges={b && <Badge>{presetName[b.preset]}</Badge>} sub={b?.desc}>
				{b ? b.name || b.alias : 'Board'}
			</Title>
			<Tabs
				label="Board"
				tabs={[
					{ to: at, label: 'Overview' },
					...(can.editBoard || can.eraseBoard ? [{ to: `${at}/settings`, label: 'Settings' }] : []),
					...(admin && can.moderate ? [{ to: `${at}/rooms`, label: 'Rooms' }, { to: `${at}/usage`, label: 'Usage' }] : []),
				]}
			/>
			{tab === 'rooms' ? (
				<Rooms board={id} />
			) : tab === 'usage' ? (
				<BoardUsage board={id} />
			) : (
				<Read of={board}>{(b) => (tab === 'settings' ? <Settings key={uuid(b.id) + (b.dateUpdated ? `${b.dateUpdated.seconds}.${b.dateUpdated.nanos}` : '')} board={b} onSaved={board.set} reload={board.reload} /> : <Overview board={b} />)}</Read>
			)}
		</>
	);
}

function Overview({ board: b }: { board: Board }) {
	const { info } = useApp();
	const id = uuid(b.id);
	const r = b.retention;
	const kept = [
		r?.maxAgeSeconds ? duration(r.maxAgeSeconds) : '',
		r?.maxEvents ? `${count(r.maxEvents)} events` : '',
		r?.maxBytes ? size(Number(r.maxBytes)) : '',
	].filter(Boolean);
	const url = info.messageServer || 'https://flux.example.com';
	const chat = b.preset === Preset.CHAT;
	return (
		<>
			<Card title="Settings">
				<Facts
					items={[
						['Board id', <Id key="id" id={id} />],
						['Alias', b.alias],
						['Visitors', label(anonymities, b.anonymity)],
						['Reading', b.publicRead ? 'Public, without a session' : 'With a session'],
						['May write', label(whos, b.write)],
						['May react', label(whos, b.react)],
						['Sites', b.origins?.items.length ? b.origins.items.join(', ') : 'Any'],
						['A room keeps', kept.length ? `about ${kept.join(', or ')}` : 'Everything'],
						['Typing and presence', [b.features?.typing && 'typing', b.features?.presence && 'presence'].filter(Boolean).join(', ') || 'Off'],
						['Changed', <Time key="t" at={dateOf(b.dateUpdated)} />],
					]}
				/>
				{kept.length > 0 && <p className="hint">{text.retention}</p>}
			</Card>
			<Card title="Put it on your site">
				<p>
					The SDK gives data and functions; the screen is yours to draw. A room is made by the first message in it, and its name is whatever your site calls the thing, such as a post’s id.
				</p>
				<Snippet label="React, with @lesomnus/flux-react" code={reactSnippet(url, id, b)} />
				<Snippet label="Without React, with @lesomnus/flux" code={plainSnippet(url, id, b)} />
				{chat && <p className="hint">A chat follows its rooms over one socket. Reading a page of comments takes plain requests alone.</p>}
				{!info.messageServer && <Note tone="warn">This deployment has not said where its message server is; put its address in place of {url}.</Note>}
				{b.anonymity === Anonymity.OFF && <Note>Anonymous visitors only read on this board. To write, pass a user token that your backend signs: see Keys.</Note>}
			</Card>
		</>
	);
}

const options = (url: string, id: string, b: Board, indent: string) =>
	[`url: '${url}'`, `board: '${id}'`, ...(b.publicRead ? ['publicRead: true'] : []), ...(b.anonymity === Anonymity.OFF || b.write !== Who.ANYONE ? ["userToken: () => fetch('/api/flux-token').then((r) => (r.ok ? r.text() : null))"] : [])]
		.map((v) => `${indent}${v},\n`)
		.join('');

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
		if (!req) return say('Nothing was changed.');
		await control.board.update(req);
		// Read again: what an update answers is not promised to be the whole row.
		onSaved(await control.board.get({ ref: byId(uuid(board.id)), select: boardSelect }));
		area.boards.reload();
		say('Saved.');
	});
	return (
		<>
			{can.editBoard ? (
				<BoardForm from={draftOf(board)} act="Save" busy={save.busy} onSubmit={(d) => save.run(d)}>
					<Problem error={save.error} />
					{save.error?.code === 'aborted' && (
						<Note tone="warn">
							<p>The board was changed since this page read it. Read it again, then make your change once more.</p>
							<Button small onClick={reload}>
								Read again
							</Button>
						</Note>
					)}
				</BoardForm>
			) : (
				<Note>The settings of a board are changed by an administrator.</Note>
			)}
			{can.eraseBoard && (
				<Card title="Delete the board">
					<p>Its id stops working for every site that uses it, within moments. This is not taken back.</p>
					<div>
						<Button look="danger" onClick={() => setErasing(true)}>
							Delete the board…
						</Button>
					</div>
				</Card>
			)}
			{erasing && (
				<Confirm
					title={`Delete ${board.name || board.alias}?`}
					act="Delete the board"
					word={board.alias}
					onClose={() => setErasing(false)}
					does={async () => {
						await control.board.erase({ key: { case: 'id', value: board.id } });
						area.boards.reload();
						say('The board is deleted.');
						navigate(`${area.base}/boards`);
					}}
				>
					<p>Sites that embed it can neither read nor write from then on. A new board has another id.</p>
					<p className="hint">What was written stays in the database of the message server, where nobody can reach it by this board any more.</p>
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
	const type = (k: 'alias' | 'name' | 'desc' | 'origins' | 'age' | 'events' | 'bytes') => ({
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
			<Card title="What it is">
				<TextField label="Alias" hint="A short name for you and your scripts, unique among your boards. The SDK does not use it." {...type('alias')} />
				<TextField label="Name" hint="For whoever reads this list." maxLength={200} {...type('name')} />
				<TextField label="Description" {...type('desc')} />
				<Choices
					legend="Kind"
					hint={fresh ? undefined : 'Changing the kind tells the SDK so, and changes no other setting here.'}
					options={presets}
					value={d.preset}
					onChange={(preset) => set(fresh ? { preset, typing: preset === Preset.CHAT, presence: preset === Preset.CHAT } : { preset })}
				/>
			</Card>
			<Card title="Who takes part">
				<Choices legend="Anonymous visitors" options={anonymities} value={d.anonymity} onChange={(anonymity) => set({ anonymity })} />
				{!fresh && d.anonymity !== from.anonymity && <Note tone="warn">Visitors get another identity with this change: they cannot edit what they wrote so far, and bans on them stop reaching them.</Note>}
				<Check label="Public reading" hint={text.publicRead} checked={d.publicRead} onChange={(e) => set({ publicRead: e.target.checked })} />
				<Choices legend="Who may write" hint="A room may have a rule of its own." options={whos} value={d.write} onChange={(write) => set({ write })} />
				<Choices legend="Who may react" options={whos} value={d.react} onChange={(react) => set({ react })} />
				{d.anonymity === Anonymity.OFF && (d.write === Who.ANYONE || d.react === Who.ANYONE) && <Note>With anonymous visitors only reading, “Anyone” comes to the same as “Signed-in users”.</Note>}
				<p className="hint">{text.rate}</p>
			</Card>
			<Card title="Where it is used">
				<TextArea label="Allowed sites" hint={text.origins} placeholder="https://www.example.com" {...type('origins')} />
			</Card>
			<Card title="What a room keeps">
				<p className="hint">{text.retention} Leave a bound empty to have none.</p>
				<div className="withunit">
					<TextField label="Age" inputMode="numeric" placeholder="No bound" {...type('age')} />
					<SelectField label="Unit of age" value={d.ageUnit} onChange={(e) => set({ ageUnit: e.target.value as Draft['ageUnit'] })}>
						{Object.keys(ageUnits).map((u) => (
							<option key={u}>{u}</option>
						))}
					</SelectField>
				</div>
				<p className="hint">{text.maxAge}</p>
				<TextField label="Number of events" inputMode="numeric" placeholder="No bound" hint={text.maxEvents} {...type('events')} />
				<div className="withunit">
					<TextField label="Size" inputMode="numeric" placeholder="No bound" {...type('bytes')} />
					<SelectField label="Unit of size" value={d.bytesUnit} onChange={(e) => set({ bytesUnit: e.target.value as Draft['bytesUnit'] })}>
						{Object.keys(byteUnits).map((u) => (
							<option key={u}>{u}</option>
						))}
					</SelectField>
				</div>
				<p className="hint">{text.maxBytes}</p>
				{!fresh && tighter(from, d) && <Note tone="warn">This keeps less than before. What is past the new bounds is removed by the next sweeps and cannot be brought back.</Note>}
			</Card>
			<Card title="Extras">
				<Check label="Typing" hint={text.typing} checked={d.typing} onChange={(e) => set({ typing: e.target.checked })} />
				<Check label="Presence" hint={text.presence} checked={d.presence} onChange={(e) => set({ presence: e.target.checked })} />
			</Card>
			{children}
			<p className="hint">{text.directory}</p>
			<div className="buttons">
				{cancel && <Button onClick={cancel}>Cancel</Button>}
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
