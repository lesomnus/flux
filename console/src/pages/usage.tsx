import type { Totals, Usage, UsageDay } from '@lesomnus/flux-admin';
import { useAdmin, useArea } from '../context.tsx';
import { compact, count, size } from '../format.ts';
import { t } from '../i18n/index.ts';
import { useLoad } from '../load.ts';
import { useSearch } from '../router.tsx';
import { Days, Stat } from '../ui/chart.tsx';
import { Card, Empty, Link, Read, Segments, Table, Time, Title } from '../ui/index.tsx';

const ranges = ['7', '30', '90', '365'];

const iso = (d: Date) => d.toISOString().slice(0, 10);

export function lastDays(n: number, now = new Date()): { from: string; to: string } {
	return { from: iso(new Date(now.getTime() - (n - 1) * 86_400_000)), to: iso(now) };
}

/** Every day from the first to the last, those that were left out for having nothing too. */
export function everyDay<D extends { day: string }>(u: { from: string; to: string; days: readonly D[] }, empty: (day: string) => D): D[] {
	const by = new Map(u.days.map((d) => [d.day, d]));
	const days: D[] = [];
	const end = Date.parse(u.to);
	for (let t = Date.parse(u.from); t <= end && days.length < 400; t += 86_400_000) {
		const day = iso(new Date(t));
		days.push(by.get(day) ?? empty(day));
	}
	return days;
}

export const filled = (u: Pick<Usage, 'from' | 'to' | 'days'>): UsageDay[] => everyDay(u, (day) => ({ day, events: 0, bytes: 0, active: 0 }));

export function useRange() {
	const [q, setQ] = useSearch();
	const days = ranges.includes(q.get('days') ?? '') ? (q.get('days') as string) : '30';
	return { days: Number(days), pick: <Segments label={t.usage.range} options={ranges.map((v) => ({ value: v, label: t.usage.days(Number(v)) }))} value={days} onChange={(v) => setQ({ days: v === '30' ? '' : v })} /> };
}

export function UsageCharts({ usage }: { usage: Usage & { totals?: Totals } }) {
	const days = filled(usage);
	const written = usage.days.reduce((n, d) => n + d.events, 0);
	return (
		<>
			{usage.totals && (
				<div className="stats">
					<Stat label={t.common.rooms} value={compact(usage.totals.rooms)} />
					<Stat label={t.usage.eventsStored} value={compact(usage.totals.events)} />
					<Stat label={t.usage.contentStored} value={size(usage.totals.bytes)} />
					<Stat label={t.usage.filesStored} value={size(usage.totals.fileBytes ?? 0)} note={t.usage.fileCount(usage.totals.files ?? 0, count(usage.totals.files ?? 0))} />
					<Stat label={t.usage.written(days.length)} value={compact(written)} />
				</div>
			)}
			<Card>
				<div className="pair">
					<Days title={t.usage.eventsDaily} bars={days.map((d) => ({ day: d.day, value: d.events }))} />
					<Days title={t.usage.activeDaily} bars={days.map((d) => ({ day: d.day, value: d.active }))} />
					<Days title={t.usage.contentDaily} bars={days.map((d) => ({ day: d.day, value: d.bytes }))} format={size} />
				</div>
				<p className="hint">
					{t.usage.hint} {t.usage.activeHint}
				</p>
			</Card>
		</>
	);
}

/** How many files there are and what they take, in one cell. */
export const filesOf = (v?: { files?: number; fileBytes?: number }) => (v?.files ? t.usage.filesOf(count(v.files), size(v.fileBytes ?? 0)) : count(0));

export function BoardUsage({ board }: { board: string }) {
	const admin = useAdmin();
	const range = useRange();
	const usage = useLoad(`usage ${board} ${range.days}`, () => admin.board(board).usage(lastDays(range.days)));
	return (
		<>
			<div>{range.pick}</div>
			<Read of={usage}>{(u) => <UsageCharts usage={u} />}</Read>
		</>
	);
}

export function TenantUsage() {
	const admin = useAdmin();
	const { id, base, boardName, gone } = useArea();
	const range = useRange();
	const usage = useLoad(`usage of ${id} ${range.days}`, () => admin.tenant(id).usage(lastDays(range.days)));
	return (
		<>
			<Title actions={range.pick}>{t.usage.title}</Title>
			<Read of={usage}>
				{(u) => (
					<>
						<UsageCharts usage={u} />
						<Card title={t.usage.byBoard} flush>
							{u.boards?.length ? (
								<Table label={t.usage.byBoard} head={[t.common.board, t.common.rooms, t.common.events, t.common.content, t.usage.files, t.common.lastActive]}>
									{u.boards.map((b) => (
										<tr key={b.board}>
											<td className="name">
												{gone(b.board) ? <span title={b.board}>{boardName(b.board)}</span> : <Link to={`${base}/boards/${b.board}/usage`}>{boardName(b.board)}</Link>}
											</td>
											<td className="num">{count(b.rooms)}</td>
											<td className="num">{count(b.events)}</td>
											<td className="num">{size(b.bytes)}</td>
											<td className="num">{filesOf(b)}</td>
											<td className="num">
												<Time at={b.lastActivity} />
											</td>
										</tr>
									))}
								</Table>
							) : (
								<Empty title={t.usage.noRooms} />
							)}
						</Card>
					</>
				)}
			</Read>
		</>
	);
}
