import { useState } from 'react';
import type { Ban, FilterAction, Grant, Moderation } from '@lesomnus/flux-admin';
import { byId, dateOf, everything } from '../api/control.ts';
import { uuid } from '../api/ids.ts';
import { useAdmin, useApp, useArea } from '../context.tsx';
import { count, when } from '../format.ts';
import { t } from '../i18n/index.ts';
import { useLoad, usePages } from '../load.ts';
import { navigate, useSearch } from '../router.tsx';
import { useStaff } from '../staff.ts';
import { Badge, Button, Card, Empty, Facts, Id, Link, More, Note, Problem, Read, SelectField, Table, TextField, Time, Title } from '../ui/index.tsx';
import { BanDialog, GrantDialog, LiftDialog, RevokeDialog } from './moderate.tsx';
import { EraseDialog, ExportCard, RemoveAllDialog } from './data.tsx';
import { hasTalks, TalkDialog } from './members.tsx';
import { slowText } from './guard.tsx';
import { EventRow, roomPath } from './rooms.tsx';

function Where({ board, room }: { board: string | null; room: string | null }) {
	const { base, boardName, gone } = useArea();
	if (!board) return <>{t.people.allBoards}</>;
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

export function Participants() {
	const admin = useAdmin();
	const { id, base } = useArea();
	const [q, setQ] = useSearch();
	const by = q.get('by') ?? 'name';
	const kind = q.get('kind') ?? '';
	const value = q.get('q') ?? '';
	const [typed, setTyped] = useState(value);
	const list = usePages(`participants ${id} ${by} ${kind} ${value}`, (cursor) => admin.tenant(id).participants({ [by]: value || undefined, kind: (kind || undefined) as 'anon' | 'user' | undefined, cursor }).page());
	return (
		<>
			<Title sub={t.people.sub}>{t.people.title}</Title>
			<Card
				flush
				tools={
					<form
						className="filters"
						role="search"
						onSubmit={(e) => {
							e.preventDefault();
							// Somebody the site knows has a page before they ever wrote, and is in no list until then.
							if (by === 'user' && typed.trim()) navigate(`${base}/participants/${encodeURIComponent(`user:${typed.trim()}`)}`);
							else setQ({ q: typed.trim() });
						}}
					>
						<SelectField label={t.people.lookFor} value={by} onChange={(e) => setQ({ by: e.target.value === 'name' ? '' : e.target.value })}>
							<option value="name">{t.people.byName}</option>
							<option value="user">{t.people.byUser}</option>
							<option value="id">{t.people.byId}</option>
						</SelectField>
						<TextField label={t.people.value} type="search" value={typed} onChange={(e) => setTyped(e.target.value)} />
						<SelectField label={t.common.kind} value={kind} onChange={(e) => setQ({ kind: e.target.value })}>
							<option value="">{t.common.all}</option>
							<option value="user">{t.people.signedInUsers}</option>
							<option value="anon">{t.people.anonymous}</option>
						</SelectField>
						<Button type="submit">{t.common.search}</Button>
					</form>
				}
			>
				<Problem error={list.error} retry={list.reload} />
				{!list.items && !list.error && <p className="loading">{t.common.loading}</p>}
				{list.items?.length === 0 && (
					<Empty title={value ? t.people.nobodyLike : t.people.nobodyYet}>{value && by === 'user' && t.people.userHint}</Empty>
				)}
				{list.items && list.items.length > 0 && (
					<Table label={t.people.title} head={[t.common.name, t.common.kind, t.people.yourId, t.people.firstSeen, t.people.lastSeen]}>
						{list.items.map((p) => (
							<tr key={p.id}>
								<td className="name">
									<Link to={`${base}/participants/${p.id}`}>{p.name || p.id}</Link>
								</td>
								<td>{p.kind === 'anon' ? t.people.anonymous : t.people.signedIn}</td>
								<td className="name">{p.user ?? <span className="faint">{t.common.none}</span>}</td>
								<td className="num">
									<Time at={p.firstSeen} />
								</td>
								<td className="num">
									<Time at={p.lastSeen} />
								</td>
							</tr>
						))}
					</Table>
				)}
				<More of={list} />
			</Card>
			<p className="hint">{t.people.lastSeenHint}</p>
		</>
	);
}

export function ParticipantPage({ participant }: { participant: string }) {
	const admin = useAdmin();
	const { can } = useApp();
	const { id, base, boards, boardName } = useArea();
	const talks = (boards.data?.items ?? []).some(hasTalks);
	const one = useLoad(`participant ${id} ${participant}`, () => admin.tenant(id).participant(participant));
	const events = usePages(`events of ${id} ${participant}`, (cursor) => admin.tenant(id).participantEvents(participant, { cursor }).page());
	const [open, setOpen] = useState<{ what: 'ban' | 'grant' | 'erase' | 'remove' | 'talk' } | { what: 'lift'; ban: Ban } | { what: 'revoke'; grant: Grant }>();
	const close = () => setOpen(undefined);
	const { participant: found, bans = [], grants = [] } = one.data ?? {};
	const user = participant.startsWith('user:') ? participant.slice(5) : undefined;
	const pid = found?.id ?? (user === undefined ? participant : (bans[0] ?? grants[0])?.participant);
	const name = found?.name ?? bans[0]?.name ?? undefined;
	const unknown = one.error?.code === 'not_found';
	const again = () => {
		one.reload();
		events.reload();
	};
	return (
		<>
			<Title
				above={<Link to={`${base}/participants`}>{t.people.title}</Link>}
				badges={one.data?.bans.map((b) => (
					<Badge key={b.id} tone="bad">
						{t.people.is[b.kind]}
					</Badge>
				))}
				actions={
					<>
						{can.administer && talks && <Button onClick={() => setOpen({ what: 'talk' })}>{t.talk.ask}</Button>}
						{can.administer && <Button onClick={() => setOpen({ what: 'grant' })}>{t.people.giveRole}</Button>}
						<Button onClick={() => setOpen({ what: 'ban' })}>
							{t.people.banOrMute}
						</Button>
					</>
				}
			>
				{name ?? user ?? t.people.participant}
			</Title>
			{unknown && <Note title={t.people.unknown}>{user === undefined ? t.people.unknownHint : t.people.unknownUser}</Note>}
			<Read of={unknown ? { data: { participant: null, bans: [], grants: [], events: [] }, reload: one.reload } : one}>
				{({ participant: p, bans, grants }) => (
					<>
						<Card>
							<Facts
								items={[
									[t.people.participantId, pid ? <Id key="i" id={pid} /> : t.common.unknown],
									[t.common.kind, p ? (p.kind === 'anon' ? t.people.anonymous : t.people.signedInSite) : t.people.notWritten],
									[t.people.yourId, p?.user ?? user ?? t.common.unknown],
									[t.people.firstSeen, p ? <Time key="f" at={p.firstSeen} /> : t.common.unknown],
									[t.people.lastSeen, p ? <Time key="l" at={p.lastSeen} /> : t.common.unknown],
								]}
							/>
						</Card>
						{bans.length > 0 && (
							<Card title={t.people.bans} flush>
								<BanTable bans={bans} onLift={(ban) => setOpen({ what: 'lift', ban })} anonymous />
							</Card>
						)}
						{pid && bans.some((b) => b.kind === 'shadow') && (
							<Note>
								{t.people.shadowed} <Link to={`${base}/held?${new URLSearchParams({ cause: 'shadow', participant: pid })}`}>{t.people.seeShadowed}</Link>
							</Note>
						)}
						{grants.length > 0 && (
							<Card title={t.people.roles} flush>
								<GrantTable grants={grants} onRevoke={can.administer ? (grant) => setOpen({ what: 'revoke', grant }) : undefined} anonymous />
							</Card>
						)}
					</>
				)}
			</Read>
			<Card title={t.people.wrote} flush>
				{events.error?.code !== 'not_found' && <Problem error={events.error} retry={events.reload} />}
				{(events.items?.length === 0 || events.error?.code === 'not_found') && <Empty title={t.people.wroteNothing} />}
				{events.items && events.items.length > 0 && (
					<ol className="events">
						{events.items.map(({ board, room, event }) => (
							<EventRow
								key={`${board} ${room} ${event.id}`}
								event={event}
								place={
									<span>{t.people.wroteIn(<Link to={roomPath(base, board, room)}>{`${boardName(board)} / ${room}`}</Link>)}</span>
								}
							/>
						))}
					</ol>
				)}
				<More of={events} />
			</Card>
			<p className="hint">{t.people.wroteHint}</p>
			<p>
				<Link to={`${base}/search?${new URLSearchParams(user === undefined ? { participant } : { user })}`}>{t.people.searchWrote}</Link>
			</p>
			<Card title={t.removeAll.title}>
				<p>{t.removeAll.hint}</p>
				<div>
					<Button onClick={() => setOpen({ what: 'remove' })}>{t.removeAll.ask}</Button>
				</div>
			</Card>
			{can.administer && (
				<div className="pair">
					<ExportCard title={t.data.person} hint={t.data.personHint} name={`flux-${pid ?? 'participant'}`} act={(signal) => admin.tenant(id).exportBytes({ participant, signal })} />
					<Card title={t.data.erase}>
						<p>{t.data.eraseHint}</p>
						<div>
							<Button onClick={() => setOpen({ what: 'erase' })}>{t.data.eraseAsk}</Button>
						</div>
					</Card>
				</div>
			)}
			{open?.what === 'erase' && <EraseDialog participant={participant} name={name ?? user ?? participant} banned={bans.some((b) => b.kind === 'ban')} onClose={close} onDone={again} />}
			{open?.what === 'remove' && <RemoveAllDialog participant={participant} name={name ?? user ?? participant} onClose={close} onDone={again} />}
			{open?.what === 'talk' && <TalkDialog people={[participant]} onClose={close} />}
			{open?.what === 'ban' && <BanDialog of={participant} name={name} onClose={close} onDone={one.reload} />}
			{open?.what === 'grant' && <GrantDialog of={participant} name={name} onClose={close} onDone={one.reload} />}
			{open?.what === 'lift' && <LiftDialog ban={open.ban} onClose={close} onDone={one.reload} />}
			{open?.what === 'revoke' && <RevokeDialog grant={open.grant} onClose={close} onDone={one.reload} />}
		</>
	);
}

function BanTable({ bans, onLift, anonymous }: { bans: readonly Ban[]; onLift: (b: Ban) => void; anonymous?: boolean }) {
	const staff = useStaff();
	return (
		<Table label={t.people.bans} head={[...(anonymous ? [] : [t.common.who]), t.common.kind, t.common.where, t.common.reason, t.people.until, t.common.by, '']}>
			{bans.map((b) => (
				<tr key={b.id}>
					{!anonymous && (
						<td className="name">
							<Named of={b} />
						</td>
					)}
					<td>
						<Badge tone={b.kind === 'mute' ? 'warn' : 'bad'}>{t.moderate[b.kind]}</Badge>
					</td>
					<td className="name">
						<Where board={b.board} room={b.room} />
					</td>
					<td className="name">{b.reason ?? <span className="faint">{t.common.none}</span>}</td>
					<td className="num">{b.expiresAt ? when(new Date(b.expiresAt)) : t.people.noEnd}</td>
					<td className="name">
						{staff(b.createdBy)}
						<div className="hint">
							<Time at={b.createdAt} />
						</div>
					</td>
					<td className="end">
						<Button small look="quiet" onClick={() => onLift(b)}>
							{t.people.lift}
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
	const list = usePages(`bans ${id} ${kind}`, (cursor) => admin.tenant(id).bans({ kind: (kind || undefined) as Ban['kind'] | undefined, cursor }).page());
	const [open, setOpen] = useState<'new' | Ban>();
	return (
		<>
			<Title
				sub={t.people.bansSub}
				actions={
					<Button look="primary" onClick={() => setOpen('new')}>
						{t.people.banOrMute}
					</Button>
				}
			>
				{t.people.bans}
			</Title>
			<Card
				flush
				tools={
					<div className="filters">
						<SelectField label={t.common.kind} value={kind} onChange={(e) => setQ({ kind: e.target.value })}>
							<option value="">{t.people.both}</option>
							<option value="ban">{t.people.onlyBans}</option>
							<option value="mute">{t.people.onlyMutes}</option>
							<option value="shadow">{t.people.onlyShadows}</option>
						</SelectField>
					</div>
				}
			>
				<Problem error={list.error} retry={list.reload} />
				{!list.items && !list.error && <p className="loading">{t.common.loading}</p>}
				{list.items?.length === 0 && <Empty title={t.people.noBans}>{t.people.noBansHint}</Empty>}
				{list.items && list.items.length > 0 && <BanTable bans={list.items} onLift={setOpen} />}
				<More of={list} />
			</Card>
			<Note>
				{t.moderate.reading} {t.moderate.anonymous}
			</Note>
			{open === 'new' && <BanDialog onClose={() => setOpen(undefined)} onDone={list.reload} />}
			{open && open !== 'new' && <LiftDialog ban={open} onClose={() => setOpen(undefined)} onDone={() => list.replace((b) => b.id === open.id, undefined)} />}
		</>
	);
}

function GrantTable({ grants, onRevoke, anonymous }: { grants: readonly Grant[]; onRevoke?: (g: Grant) => void; anonymous?: boolean }) {
	const staff = useStaff();
	return (
		<Table label={t.people.roles} head={[...(anonymous ? [] : [t.common.who]), t.people.role, t.common.where, t.common.by, '']}>
			{grants.map((g) => (
				<tr key={g.id}>
					{!anonymous && (
						<td className="name">
							<Named of={g} />
						</td>
					)}
					<td>
						<Badge tone="info">{g.role === 'writer' ? t.moderate.writer : t.moderate.moderator}</Badge>
					</td>
					<td className="name">
						<Where board={g.board} room={g.room} />
					</td>
					<td className="name">
						{staff(g.createdBy)}
						<div className="hint">
							<Time at={g.createdAt} />
						</div>
					</td>
					<td className="end">
						{onRevoke && (
							<Button small look="quiet" onClick={() => onRevoke(g)}>
								{t.people.takeAway}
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
	const list = usePages(`grants ${id}`, (cursor) => admin.tenant(id).grants({ cursor }).page());
	const [open, setOpen] = useState<'new' | Grant>();
	return (
		<>
			<Title
				sub={t.people.rolesSub}
				actions={
					can.administer && (
						<Button look="primary" onClick={() => setOpen('new')}>
							{t.people.giveRole}
						</Button>
					)
				}
			>
				{t.people.roles}
			</Title>
			<Card flush>
				<Problem error={list.error} retry={list.reload} />
				{!list.items && !list.error && <p className="loading">{t.common.loading}</p>}
				{list.items?.length === 0 && <Empty title={t.people.noRoles}>{t.people.noRolesHint}</Empty>}
				{list.items && list.items.length > 0 && <GrantTable grants={list.items} onRevoke={can.administer ? setOpen : undefined} />}
				<More of={list} />
			</Card>
			{open === 'new' && <GrantDialog onClose={() => setOpen(undefined)} onDone={list.reload} />}
			{open && open !== 'new' && <RevokeDialog grant={open} onClose={() => setOpen(undefined)} onDone={() => list.replace((g) => g.id === open.id, undefined)} />}
		</>
	);
}

/** What a line of the log says besides who and where, in the words of the settings. */
function detail(v: object | null, action = ''): string {
	// What a guard goes back to is not the board's but the configuration's.
	const unset = action === 'set_guard' ? t.guard.byDefault : t.who.asBoard;
	const value = (k: string, x: unknown): string => {
		if (typeof x === 'boolean') return x ? t.log.yes : t.log.no;
		if (k !== 'slowMode' && typeof x === 'number') return count(x);
		if (k.endsWith('At') || k === 'since') return when(new Date(String(x)));
		if ((k === 'write' || k === 'react') && (x === 'anyone' || x === 'users' || x === 'writers')) return t.who[x];
		if (k === 'access') return x === 'members' ? t.members.only : t.members.open;
		if (k === 'history') return x === 'since_join' ? t.members.historyJoined : t.members.historyAll;
		if (k === 'role' && (x === 'member' || x === 'owner')) return t.members[x];
		if (k === 'moderation') return t.modes[x as Moderation] ?? String(x);
		if (k === 'onFailure') return x === 'hold' ? t.guard.hold : t.guard.publishUnchecked;
		if (k === 'links' || k === 'messages') return x === 'reject' ? t.guard.refuse : x === 'hold' ? t.guard.hold : t.guard.allow;
		if (k === 'kind') return x === 'pow' ? t.guard.pow : x === 'captcha' ? t.guard.captcha : x === 'none' ? t.common.none : String(x);
		if (k === 'slowMode') return slowText(Number(x));
		if (k === 'action') return t.blocklist.actions[x as FilterAction] ?? String(x);
		if (Array.isArray(x)) return x.join(', ');
		return typeof x === 'object' && x ? `(${detail(x, k)})` : String(x);
	};
	return Object.entries(v ?? {})
		.filter(([k, x]) => x !== '' && (x !== null || (action === 'set_guard' || ['write', 'react', 'moderation', 'access', 'slowMode'].includes(k))))
		.map(([k, x]) => `${t.log.fields[k] ?? k.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`)}: ${x === null ? unset : value(k, x)}`)
		.join(', ');
}

export function StaffLog() {
	const admin = useAdmin();
	const staff = useStaff();
	const { id, base } = useArea();
	const list = usePages(`log ${id}`, (cursor) => admin.tenant(id).log({ cursor }).page());
	return (
		<>
			<Title sub={t.log.sub}>{t.log.title}</Title>
			<Card flush>
				<Problem error={list.error} retry={list.reload} />
				{!list.items && !list.error && <p className="loading">{t.common.loading}</p>}
				{list.items?.length === 0 && <Empty title={t.log.empty} />}
				{list.items && list.items.length > 0 && (
					<Table label={t.log.title} head={[t.common.when, t.common.by, t.common.what, t.log.where, t.log.about, t.log.details]}>
						{list.items.map((l) => (
							<tr key={l.id}>
								<td className="num">
									<Time at={l.at} />
								</td>
								<td className="name">{staff(l.by, l.byName)}</td>
								<td className="num">{t.log.actions[l.action] ?? l.action}</td>
								<td className="name">{l.board ? <Where board={l.board} room={l.room} /> : <span className="faint">{t.people.allBoards}</span>}</td>
								<td className="num">{l.participant ? <Link to={`${base}/participants/${l.participant}`}>{l.participant.slice(0, 12)}…</Link> : l.event ? <code title={l.event}>{l.event.slice(0, 13)}…</code> : ''}</td>
								<td className="name">{detail(l.detail, l.action)}</td>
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
				sub={t.staff.sub}
				actions={
					at && (
						<a className="button primary" href={at} target="_blank" rel="noreferrer">
							{t.staff.manage}
						</a>
					)
				}
			>
				{t.staff.title}
			</Title>
			<Card flush>
				<Read of={people}>
					{({ items }) =>
						items.length === 0 ? (
							<Empty title={t.staff.empty} />
						) : (
							<Table label={t.staff.title} head={[t.common.name, t.common.alias, t.staff.since]}>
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
			<Card title={t.staff.allows}>
				<Facts
					items={[
						['flux-admin', t.staff.admin],
						['flux-moderator', t.staff.moderator],
					]}
				/>
				<p className="hint">{t.staff.pass}</p>
			</Card>
		</>
	);
}
