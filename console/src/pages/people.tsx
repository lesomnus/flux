import { useState } from 'react';
import type { Ban, Grant } from '../api/admin.ts';
import { byId, dateOf, everything } from '../api/control.ts';
import { uuid } from '../api/ids.ts';
import { useAdmin, useApp, useArea } from '../context.tsx';
import { when } from '../format.ts';
import { text } from '../limits.ts';
import { useLoad, usePages } from '../load.ts';
import { useSearch } from '../router.tsx';
import { Badge, Button, Card, Empty, Facts, Id, Link, More, Note, Problem, Read, SelectField, Table, TextField, Time, Title } from '../ui/index.tsx';
import { BanDialog, GrantDialog, LiftDialog, RevokeDialog } from './moderate.tsx';
import { EventRow, roomPath } from './rooms.tsx';

function Where({ board, room }: { board: string | null; room: string | null }) {
	const { base, boardName, gone } = useArea();
	if (!board) return <>All boards</>;
	if (gone(board))
		return (
			<span title={board}>
				{boardName(board)}
				{room !== null && ` / ${room}`}
			</span>
		);
	return (
		<>
			<Link to={`${base}/boards/${board}`}>{boardName(board)}</Link>
			{room !== null && (
				<>
					{' / '}
					<Link to={roomPath(base, board, room)}>{room}</Link>
				</>
			)}
		</>
	);
}

function Named({ of }: { of: { participant: string; name: string | null } }) {
	const { base } = useArea();
	return (
		<Link to={`${base}/participants/${of.participant}`} title={of.participant}>
			{of.name ?? `${of.participant.slice(0, 12)}…`}
		</Link>
	);
}

/** `staff/<id>` as the name of whoever that is, where the control plane knows them. */
function useStaff(): (by: string) => string {
	const { control, can } = useApp();
	const { id } = useArea();
	const people = useLoad(`people ${id}`, async () => (can.seePeople ? (await everything((after) => control.holder.list({ filters: [{ tenant: byId(id) }], size: 100, after }))).items : []));
	const names = new Map(people.data?.map((h) => [uuid(h.id), h.name || h.alias]));
	return (by) => {
		const [kind, who = ''] = by.split(/\/(.*)/s);
		const name = names.get(who) ?? who;
		return kind === 'operator' ? `${name} (operator)` : name;
	};
}

export function Participants() {
	const admin = useAdmin();
	const { id, base } = useArea();
	const [q, setQ] = useSearch();
	const by = q.get('by') ?? 'name';
	const kind = q.get('kind') ?? '';
	const value = q.get('q') ?? '';
	const [typed, setTyped] = useState(value);
	const list = usePages(`participants ${id} ${by} ${kind} ${value}`, (cursor) => admin.participants(id, { [by]: value, kind, cursor }));
	return (
		<>
			<Title sub="Everybody who wrote something on your boards. Those who only read are not known.">Participants</Title>
			<Card
				flush
				tools={
					<form
						className="filters"
						role="search"
						onSubmit={(e) => {
							e.preventDefault();
							setQ({ q: typed.trim() });
						}}
					>
						<SelectField label="Look for" value={by} onChange={(e) => setQ({ by: e.target.value === 'name' ? '' : e.target.value })}>
							<option value="name">Beginning of a name</option>
							<option value="user">Your own user id</option>
							<option value="id">Participant id</option>
						</SelectField>
						<TextField label="Value" type="search" value={typed} onChange={(e) => setTyped(e.target.value)} />
						<SelectField label="Kind" value={kind} onChange={(e) => setQ({ kind: e.target.value })}>
							<option value="">All</option>
							<option value="user">Signed-in users</option>
							<option value="anon">Anonymous</option>
						</SelectField>
						<Button type="submit">Search</Button>
					</form>
				}
			>
				<Problem error={list.error} retry={list.reload} />
				{!list.items && !list.error && <p className="loading">Loading…</p>}
				{list.items?.length === 0 && (
					<Empty title={value ? 'Nobody like that' : 'Nobody has written yet'}>{value && by === 'user' && 'Somebody who has not written yet can still be banned or given a role by that id.'}</Empty>
				)}
				{list.items && list.items.length > 0 && (
					<Table label="Participants" head={['Name', 'Kind', 'Your user id', 'First seen', 'Last seen']}>
						{list.items.map((p) => (
							<tr key={p.id}>
								<td className="name">
									<Link to={`${base}/participants/${p.id}`}>{p.name || p.id}</Link>
								</td>
								<td>{p.kind === 'anon' ? 'Anonymous' : 'Signed in'}</td>
								<td className="name">{p.user ?? <span className="faint">none</span>}</td>
								<td className="num">
									<Time at={p.first_seen} />
								</td>
								<td className="num">
									<Time at={p.last_seen} />
								</td>
							</tr>
						))}
					</Table>
				)}
				<More of={list} />
			</Card>
			<p className="hint">Last seen is up to an hour behind.</p>
		</>
	);
}

export function ParticipantPage({ participant }: { participant: string }) {
	const admin = useAdmin();
	const { can } = useApp();
	const { id, base, boardName } = useArea();
	const one = useLoad(`participant ${id} ${participant}`, () => admin.participant(id, participant));
	const events = usePages(`events of ${id} ${participant}`, (cursor) => admin.participantEvents(id, participant, { cursor }));
	const [open, setOpen] = useState<{ what: 'ban' | 'grant' } | { what: 'lift'; ban: Ban } | { what: 'revoke'; grant: Grant }>();
	const close = () => setOpen(undefined);
	const name = one.data?.participant?.name ?? one.data?.bans[0]?.name ?? undefined;
	return (
		<>
			<Title
				above={<Link to={`${base}/participants`}>Participants</Link>}
				badges={one.data?.bans.map((b) => (
					<Badge key={b.id} tone="bad">
						{b.kind === 'ban' ? 'Banned' : 'Muted'}
					</Badge>
				))}
				actions={
					<>
						{can.administer && <Button onClick={() => setOpen({ what: 'grant' })}>Give a role…</Button>}
						<Button onClick={() => setOpen({ what: 'ban' })}>
							Ban or mute…
						</Button>
					</>
				}
			>
				{name ?? 'Participant'}
			</Title>
			<Read of={one}>
				{({ participant: p, bans, grants }) => (
					<>
						<Card>
							<Facts
								items={[
									['Participant id', <Id key="i" id={participant} />],
									['Kind', p ? (p.kind === 'anon' ? 'Anonymous' : 'Signed in at your site') : 'Has not written yet'],
									['Your user id', p?.user ?? '—'],
									['First seen', p ? <Time key="f" at={p.first_seen} /> : '—'],
									['Last seen', p ? <Time key="l" at={p.last_seen} /> : '—'],
								]}
							/>
						</Card>
						{bans.length > 0 && (
							<Card title="Bans and mutes" flush>
								<BanTable bans={bans} onLift={(ban) => setOpen({ what: 'lift', ban })} anonymous />
							</Card>
						)}
						{grants.length > 0 && (
							<Card title="Roles" flush>
								<GrantTable grants={grants} onRevoke={can.administer ? (grant) => setOpen({ what: 'revoke', grant }) : undefined} anonymous />
							</Card>
						)}
					</>
				)}
			</Read>
			<Card title="What they wrote" flush>
				<Problem error={events.error} retry={events.reload} />
				{events.items?.length === 0 && <Empty title="Nothing that is still kept" />}
				{events.items && events.items.length > 0 && (
					<ol className="events">
						{events.items.map(({ board, room, event }) => (
							<EventRow
								key={`${board} ${room} ${event.id}`}
								event={event}
								place={
									<span>
										in <Link to={roomPath(base, board, room)}>{`${boardName(board)} / ${room}`}</Link>
									</span>
								}
							/>
						))}
					</ol>
				)}
				<More of={events} />
			</Card>
			<p className="hint">Reactions are left out, and so is what retention or the deletion of a room removed.</p>
			{open?.what === 'ban' && <BanDialog of={participant} name={name} onClose={close} onDone={one.reload} />}
			{open?.what === 'grant' && <GrantDialog of={participant} name={name} onClose={close} onDone={one.reload} />}
			{open?.what === 'lift' && <LiftDialog ban={open.ban} onClose={close} onDone={one.reload} />}
			{open?.what === 'revoke' && <RevokeDialog grant={open.grant} onClose={close} onDone={one.reload} />}
		</>
	);
}

function BanTable({ bans, onLift, anonymous }: { bans: Ban[]; onLift: (b: Ban) => void; anonymous?: boolean }) {
	const staff = useStaff();
	return (
		<Table label="Bans and mutes" head={[...(anonymous ? [] : ['Who']), 'What', 'Where', 'Reason', 'Until', 'By', '']}>
			{bans.map((b) => (
				<tr key={b.id}>
					{!anonymous && (
						<td className="name">
							<Named of={b} />
						</td>
					)}
					<td>
						<Badge tone={b.kind === 'ban' ? 'bad' : 'warn'}>{b.kind === 'ban' ? 'Ban' : 'Mute'}</Badge>
					</td>
					<td className="name">
						<Where board={b.board} room={b.room} />
					</td>
					<td className="name">{b.reason ?? <span className="faint">none</span>}</td>
					<td className="num">{b.expires_at ? when(new Date(b.expires_at)) : 'No end'}</td>
					<td className="name">
						{staff(b.created_by)}
						<div className="hint">
							<Time at={b.created_at} />
						</div>
					</td>
					<td className="end">
						<Button small look="quiet" onClick={() => onLift(b)}>
							Lift
						</Button>
					</td>
				</tr>
			))}
		</Table>
	);
}

export function Bans() {
	const admin = useAdmin();
	const { id } = useArea();
	const [q, setQ] = useSearch();
	const kind = q.get('kind') ?? '';
	const list = usePages(`bans ${id} ${kind}`, (cursor) => admin.bans(id, { kind, cursor }));
	const [open, setOpen] = useState<'new' | Ban>();
	return (
		<>
			<Title
				sub="Those in force. One that has ended is not listed."
				actions={
					<Button look="primary" onClick={() => setOpen('new')}>
						Ban or mute…
					</Button>
				}
			>
				Bans and mutes
			</Title>
			<Card
				flush
				tools={
					<div className="filters">
						<SelectField label="Kind" value={kind} onChange={(e) => setQ({ kind: e.target.value })}>
							<option value="">Both</option>
							<option value="ban">Bans</option>
							<option value="mute">Mutes</option>
						</SelectField>
					</div>
				}
			>
				<Problem error={list.error} retry={list.reload} />
				{!list.items && !list.error && <p className="loading">Loading…</p>}
				{list.items?.length === 0 && <Empty title="Nobody is banned or muted">Do it from a message, or by a participant’s id.</Empty>}
				{list.items && list.items.length > 0 && <BanTable bans={list.items} onLift={setOpen} />}
				<More of={list} />
			</Card>
			<Note>
				{text.banLimit} {text.banAnon}
			</Note>
			{open === 'new' && <BanDialog onClose={() => setOpen(undefined)} onDone={list.reload} />}
			{open && open !== 'new' && <LiftDialog ban={open} onClose={() => setOpen(undefined)} onDone={() => list.replace((b) => b.id === open.id, undefined)} />}
		</>
	);
}

function GrantTable({ grants, onRevoke, anonymous }: { grants: Grant[]; onRevoke?: (g: Grant) => void; anonymous?: boolean }) {
	const staff = useStaff();
	return (
		<Table label="Roles" head={[...(anonymous ? [] : ['Who']), 'Role', 'Where', 'By', '']}>
			{grants.map((g) => (
				<tr key={g.id}>
					{!anonymous && (
						<td className="name">
							<Named of={g} />
						</td>
					)}
					<td>
						<Badge tone="info">{g.role === 'writer' ? 'Writer' : 'Moderator'}</Badge>
					</td>
					<td className="name">
						<Where board={g.board} room={g.room} />
					</td>
					<td className="name">
						{staff(g.created_by)}
						<div className="hint">
							<Time at={g.created_at} />
						</div>
					</td>
					<td className="end">
						{onRevoke && (
							<Button small look="quiet" onClick={() => onRevoke(g)}>
								Take away
							</Button>
						)}
					</td>
				</tr>
			))}
		</Table>
	);
}

export function Roles() {
	const admin = useAdmin();
	const { can } = useApp();
	const { id } = useArea();
	const list = usePages(`grants ${id}`, (cursor) => admin.grants(id, { cursor }));
	const [open, setOpen] = useState<'new' | Grant>();
	return (
		<>
			<Title
				sub="Who may write where only writers may, and who may moderate on your site. Roles in the user tokens your site signs are not listed here."
				actions={
					can.administer && (
						<Button look="primary" onClick={() => setOpen('new')}>
							Give a role…
						</Button>
					)
				}
			>
				Roles
			</Title>
			<Card flush>
				<Problem error={list.error} retry={list.reload} />
				{!list.items && !list.error && <p className="loading">Loading…</p>}
				{list.items?.length === 0 && <Empty title="No roles granted">An announcement room needs somebody with the role writer.</Empty>}
				{list.items && list.items.length > 0 && <GrantTable grants={list.items} onRevoke={can.administer ? setOpen : undefined} />}
				<More of={list} />
			</Card>
			{open === 'new' && <GrantDialog onClose={() => setOpen(undefined)} onDone={list.reload} />}
			{open && open !== 'new' && <RevokeDialog grant={open} onClose={() => setOpen(undefined)} onDone={() => list.replace((g) => g.id === open.id, undefined)} />}
		</>
	);
}

const actions: Record<string, string> = {
	set_room: 'Changed a room',
	delete_room: 'Deleted a room',
	redact: 'Removed a message',
	grant: 'Gave a role',
	revoke: 'Took a role away',
	ban: 'Banned',
	mute: 'Muted',
	unban: 'Lifted a ban',
	unmute: 'Lifted a mute',
};

function detail(v: Record<string, unknown> | null): string {
	return Object.entries(v ?? {})
		.filter(([, x]) => x !== null && x !== '')
		.map(([k, x]) => `${k.replaceAll('_', ' ')}: ${k.endsWith('_at') ? when(new Date(String(x))) : typeof x === 'object' ? JSON.stringify(x) : x}`)
		.join(', ');
}

export function StaffLog() {
	const admin = useAdmin();
	const staff = useStaff();
	const { id, base } = useArea();
	const list = usePages(`log ${id}`, (cursor) => admin.staffLog(id, { cursor }));
	return (
		<>
			<Title sub={text.log}>Staff log</Title>
			<Card flush>
				<Problem error={list.error} retry={list.reload} />
				{!list.items && !list.error && <p className="loading">Loading…</p>}
				{list.items?.length === 0 && <Empty title="Nothing yet" />}
				{list.items && list.items.length > 0 && (
					<Table label="Staff log" head={['When', 'Who', 'What', 'Where', 'About', 'Details']}>
						{list.items.map((l) => (
							<tr key={l.id}>
								<td className="num">
									<Time at={l.at} />
								</td>
								<td className="name">{staff(l.by)}</td>
								<td className="num">{actions[l.action] ?? l.action}</td>
								<td className="name">{l.board ? <Where board={l.board} room={l.room} /> : <span className="faint">all boards</span>}</td>
								<td className="num">{l.participant ? <Link to={`${base}/participants/${l.participant}`}>{l.participant.slice(0, 12)}…</Link> : l.event ? <code title={l.event}>{l.event.slice(0, 13)}…</code> : ''}</td>
								<td className="name">{detail(l.detail)}</td>
							</tr>
						))}
					</Table>
				)}
				<More of={list} />
			</Card>
		</>
	);
}

/** The people of the tenant who have been here; who they are and what they may do is roster's. */
export function Staff() {
	const { control, info } = useApp();
	const { id, alias } = useArea();
	const people = useLoad(`staff ${id}`, () => everything((after) => control.holder.list({ filters: [{ tenant: byId(id) }], size: 100, after })));
	const at = info.roster.replaceAll('{tenant}', encodeURIComponent(alias));
	return (
		<>
			<Title
				sub="Your people who signed in here at least once. They are invited, and given and refused roles, at roster."
				actions={
					at && (
						<a className="button primary" href={at} target="_blank" rel="noreferrer">
							Manage people at roster
						</a>
					)
				}
			>
				Staff
			</Title>
			<Card flush>
				<Read of={people}>
					{({ items }) =>
						items.length === 0 ? (
							<Empty title="Nobody yet" />
						) : (
							<Table label="Staff" head={['Name', 'Alias', 'Here since']}>
								{items.map((h) => (
									<tr key={uuid(h.id)}>
										<td className="name">{h.name || h.alias}</td>
										<td>{h.alias}</td>
										<td className="num">
											<Time at={dateOf(h.dateCreated)} />
										</td>
									</tr>
								))}
							</Table>
						)
					}
				</Read>
			</Card>
			<Card title="What a role allows">
				<Facts
					items={[
						['flux-admin', 'Everything of yours: boards, keys, rooms, roles, moderation.'],
						['flux-moderator', 'Reads boards, closes rooms, removes messages, bans and mutes.'],
					]}
				/>
				<p className="hint">{text.pass}</p>
			</Card>
		</>
	);
}
