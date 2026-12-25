// What is written, by whom, where, when, and what staff had to do about it: of a board,
// of a tenant and of the whole deployment.

import type { Analytics, AnalyticsDay, BusyRooms, BusyTenants, BusyWriters, Counts, TopQuery, UsageQuery } from '@lesomnus/flux-admin';
import type { ReactNode } from 'react';
import { everything } from '../api/control.ts';
import { csv, save } from '../api/export.ts';
import { uuid } from '../api/ids.ts';
import { useAdmin, useApp, useArea } from '../context.tsx';
import { compact, count, percent, size } from '../format.ts';
import { t } from '../i18n/index.ts';
import { type Loaded, useLoad } from '../load.ts';
import { Bars, Days, Lines, Stat, Week } from '../ui/chart.tsx';
import { Button, Card, Empty, Link, Read, Table, Time, Title } from '../ui/index.tsx';
import { roomPath } from './rooms.tsx';
import { everyDay, lastDays, useRange } from './usage.tsx';

const nothing: Counts = {
	messages: 0,
	anonymousMessages: 0,
	replies: 0,
	reactions: 0,
	polls: 0,
	votes: 0,
	files: 0,
	fileBytes: 0,
	users: 0,
	anonymous: 0,
	newUsers: 0,
	newAnonymous: 0,
	held: 0,
	approved: 0,
	rejected: 0,
	reported: 0,
	dismissed: 0,
	removed: 0,
	withdrawn: 0,
	peakSockets: 0,
};

const shown = 20;

/** The names of section 9 of the protocol, so that a file says the same as the API. */
const snake = (v: string) => v.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

export function daysFile(days: AnalyticsDay[]): Blob {
	const fields = Object.keys(nothing) as (keyof Counts)[];
	return csv([['day', ...fields.map(snake)], ...days.map((d) => [d.day, ...fields.map((f) => d[f])])]);
}

/** The buttons that save what is shown. */
function Csv({ of, name, label }: { of: () => Blob; name: string; label?: string }) {
	return (
		<Button small onClick={() => save(of(), `flux-${name}.csv`)} aria-label={label}>
			{t.analytics.csv}
		</Button>
	);
}

function Charts({ of: a, name }: { of: Analytics; name: string }) {
	const days = everyDay(a, (day): AnalyticsDay => ({ day, ...nothing }));
	const sum = (f: keyof Counts) => days.reduce((n, d) => n + d[f], 0);
	const line = (name: string, f: keyof Counts) => ({ name, values: days.map((d) => d[f]) });
	const bars = (f: keyof Counts) => days.map((d) => ({ day: d.day, value: d[f] }));
	const names = days.map((d) => d.day);
	const written = sum('messages');
	const [held, approved, rejected, reported, dismissed, removed, withdrawn] = (['held', 'approved', 'rejected', 'reported', 'dismissed', 'removed', 'withdrawn'] as const).map(sum) as [number, number, number, number, number, number, number];
	const most = Math.max(held, approved, rejected, reported, dismissed, removed, withdrawn);
	return (
		<>
			<div className="stats">
				<Stat label={t.analytics.messages} value={compact(written)} note={t.analytics.anonymousShare(percent(sum('anonymousMessages'), written))} />
				<Stat label={t.analytics.replies} value={compact(sum('replies'))} note={t.analytics.ofMessages(percent(sum('replies'), written))} />
				<Stat label={t.analytics.reactions} value={compact(sum('reactions'))} />
				{sum('polls') + sum('votes') > 0 && <Stat label={t.analytics.polls} value={compact(sum('polls'))} note={t.analytics.votes(compact(sum('votes')))} />}
				<Stat label={t.analytics.newPeople} value={compact(sum('newUsers') + sum('newAnonymous'))} note={t.analytics.signedIn(compact(sum('newUsers')))} />
				<Stat label={t.usage.files} value={compact(sum('files'))} note={size(sum('fileBytes'))} />
			</div>
			<Card title={t.analytics.byDay} actions={<Csv of={() => daysFile(days)} name={`${name}-${a.from}-${a.to}`} label={t.analytics.csvOf(t.analytics.byDay)} />}>
				<div className="pair">
					<Days title={t.analytics.messagesDaily} bars={bars('messages')} />
					<Lines title={t.analytics.peopleDaily} days={names} lines={[line(t.analytics.users, 'users'), line(t.analytics.anonymous, 'anonymous')]} />
					<Lines title={t.analytics.answersDaily} days={names} lines={[line(t.analytics.replies, 'replies'), line(t.analytics.reactions, 'reactions')]} />
					<Lines title={t.analytics.newDaily} days={names} lines={[line(t.analytics.users, 'newUsers'), line(t.analytics.anonymous, 'newAnonymous')]} />
					<Days title={t.analytics.socketsDaily} bars={bars('peakSockets')} />
				</div>
				<p className="hint">
					{t.analytics.dayHint} {t.analytics.socketsHint}
				</p>
			</Card>
			<Card>
				<Week title={t.analytics.week} hours={a.hours} />
			</Card>
			<Card title={t.analytics.moderation}>
				{most === 0 ? (
					<p className="hint">{t.analytics.noModeration}</p>
				) : (
					<div className="pair">
						<Bars
							label={t.analytics.approval}
							most={most}
							bars={[
								{ name: t.analytics.held, value: held },
								{ name: t.analytics.approved, value: approved, note: share(approved, approved + rejected) },
								{ name: t.analytics.rejected, value: rejected, note: share(rejected, approved + rejected) },
							]}
						/>
						<Bars
							label={t.analytics.after}
							most={most}
							bars={[
								{ name: t.analytics.reported, value: reported },
								{ name: t.analytics.dismissed, value: dismissed },
								{ name: t.analytics.removed, value: removed },
								{ name: t.analytics.withdrawn, value: withdrawn },
							]}
						/>
					</div>
				)}
				<p className="hint">{t.analytics.moderationHint}</p>
			</Card>
		</>
	);
}

const share = (n: number, of: number) => (of > 0 ? `(${percent(n, of)})` : undefined);

/** How far it is counted, or that it is not yet. */
function Counted({ asOf }: { asOf: string | null }) {
	return <p className="hint">{asOf ? t.analytics.asOf(<Time at={asOf} />) : t.analytics.never}</p>;
}

interface Source {
	analytics(q: UsageQuery): Promise<Analytics>;
	busiestRooms(q: TopQuery): Promise<BusyRooms>;
	busiestWriters(q: TopQuery): Promise<BusyWriters>;
}

function Whole({ of, name, days, board }: { of: Source; name: string; days: number; board?: string }) {
	const { base, boardName, gone } = useArea();
	const id = `${name} ${board ?? ''} ${days}`;
	const query = { ...lastDays(days), limit: shown };
	const numbers = useLoad(`analytics ${id}`, () => of.analytics(lastDays(days)));
	const rooms = useLoad(`busy rooms ${id}`, () => of.busiestRooms(query));
	const writers = useLoad(`busy writers ${id}`, () => of.busiestWriters(query));
	return (
		<Read of={numbers}>
			{(a) => (
				<>
					<Counted asOf={a.asOf} />
					<Charts of={a} name={name} />
					<Top title={t.analytics.rooms} of={rooms} items={(v) => v.rooms} file={(items) => csv([['board', 'room', 'messages', 'reactions'], ...items.map((r) => [r.board, r.room, r.messages, r.reactions])])} name={`${name}-rooms-${a.from}-${a.to}`} head={[t.common.room, ...(board ? [] : [t.common.board]), t.analytics.messages, t.analytics.reactions]}>
						{(r) => (
							<tr key={`${r.board} ${r.room}`}>
								<td className="name">
									<Link to={roomPath(base, r.board, r.room)}>{r.room}</Link>
								</td>
								{!board && <td className="name">{gone(r.board) ? <span title={r.board}>{boardName(r.board)}</span> : <Link to={`${base}/boards/${r.board}/analytics`}>{boardName(r.board)}</Link>}</td>}
								<td className="num">{count(r.messages)}</td>
								<td className="num">{count(r.reactions)}</td>
							</tr>
						)}
					</Top>
					<Top title={t.analytics.writers} hint={t.analytics.writersHint} of={writers} items={(v) => v.writers} file={(items) => csv([['participant', 'user', 'name', 'messages'], ...items.map((w) => [w.participant, w.user, w.name, w.messages])])} name={`${name}-writers-${a.from}-${a.to}`} head={[t.common.name, t.analytics.userId, t.analytics.messages]}>
						{(w) => (
							<tr key={w.participant}>
								<td className="name">
									<Link to={`${base}/participants/${w.participant}`}>{w.name || w.user}</Link>
								</td>
								<td className="name">{w.user}</td>
								<td className="num">{count(w.messages)}</td>
							</tr>
						)}
					</Top>
				</>
			)}
		</Read>
	);
}

function Top<V, T>({ title, hint, of, items, file, name, head, children }: { title: string; hint?: string; of: Loaded<V>; items: (v: V) => readonly T[]; file: (items: readonly T[]) => Blob; name: string; head: string[]; children: (item: T) => ReactNode }) {
	const list = of.data && items(of.data);
	return (
		<Card title={title} flush actions={!!list?.length && <Csv of={() => file(list)} name={name} label={t.analytics.csvOf(title)} />}>
			<Read of={of}>
				{(v) =>
					items(v).length ? (
						<Table label={title} head={head}>
							{items(v).map(children)}
						</Table>
					) : (
						<Empty title={t.usage.nothing} />
					)
				}
			</Read>
			{hint && <p className="hint foot">{hint}</p>}
		</Card>
	);
}

export function BoardAnalytics({ board }: { board: string }) {
	const admin = useAdmin();
	const range = useRange();
	return (
		<>
			<div>{range.pick}</div>
			<Whole key={range.days} of={admin.board(board)} name={`board-${board}`} board={board} days={range.days} />
		</>
	);
}

export function TenantAnalytics() {
	const admin = useAdmin();
	const { id, alias } = useArea();
	const range = useRange();
	return (
		<>
			<Title sub={t.analytics.sub} actions={range.pick}>
				{t.analytics.title}
			</Title>
			<Whole key={range.days} of={admin.tenant(id)} name={alias} days={range.days} />
		</>
	);
}

/** For the operator: all tenants together, and which of them have the most. */
export function AllAnalytics() {
	const admin = useAdmin();
	const { control } = useApp();
	const range = useRange();
	const tenants = useLoad('tenants', () => everything((after) => control.tenant.list({ size: 100, after })));
	const numbers = useLoad(`analytics of all ${range.days}`, () => admin.analytics(lastDays(range.days)));
	const busiest = useLoad(`busiest tenants ${range.days}`, () => admin.busiestTenants({ ...lastDays(range.days), limit: 200 }));
	const names = new Map(tenants.data?.items.map((v) => [uuid(v.id), v.name || v.alias]));
	const file = (items: BusyTenants['tenants']) => {
		const fields = Object.keys(nothing) as (keyof Counts)[];
		return csv([['tenant', 'name', ...fields.map(snake)], ...items.map((v) => [v.tenant, names.get(v.tenant) ?? '', ...fields.map((f) => v[f])])]);
	};
	return (
		<>
			<Title sub={t.analytics.allSub} actions={range.pick}>
				{t.nav.activity}
			</Title>
			<Read of={numbers}>
				{(a) => (
					<>
						<Counted asOf={a.asOf} />
						<Top title={t.analytics.tenants} hint={t.analytics.tenantsHint} of={busiest} items={(v) => v.tenants} file={file} name={`tenants-${a.from}-${a.to}`} head={[t.operator.tenant, t.analytics.messages, t.analytics.reactions, t.analytics.newPeople, t.analytics.reported, t.analytics.removed, t.analytics.sockets]}>
							{(v) => (
								<tr key={v.tenant}>
									<td className="name">{names.has(v.tenant) ? <Link to={`/tenants/${v.tenant}/analytics`}>{names.get(v.tenant)}</Link> : <code>{v.tenant}</code>}</td>
									<td className="num">{count(v.messages)}</td>
									<td className="num">{count(v.reactions)}</td>
									<td className="num">{count(v.newUsers + v.newAnonymous)}</td>
									<td className="num">{count(v.reported)}</td>
									<td className="num">{count(v.removed)}</td>
									<td className="num">{count(v.peakSockets)}</td>
								</tr>
							)}
						</Top>
						<Charts of={a} name="all" />
					</>
				)}
			</Read>
		</>
	);
}
