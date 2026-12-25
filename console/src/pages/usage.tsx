import type { Day, Usage } from '../api/admin.ts';
import { useAdmin, useArea } from '../context.tsx';
import { compact, count, size } from '../format.ts';
import { text } from '../limits.ts';
import { useLoad } from '../load.ts';
import { useSearch } from '../router.tsx';
import { Days, Stat } from '../ui/chart.tsx';
import { Card, Empty, Link, Read, Segments, Table, Time, Title } from '../ui/index.tsx';

const ranges = [
	{ value: '7', label: '7 days' },
	{ value: '30', label: '30 days' },
	{ value: '90', label: '90 days' },
	{ value: '365', label: 'A year' },
];

const iso = (d: Date) => d.toISOString().slice(0, 10);

export function lastDays(n: number, now = new Date()): { from: string; to: string } {
	return { from: iso(new Date(now.getTime() - (n - 1) * 86_400_000)), to: iso(now) };
}

/** Every day from the first to the last, those that were left out for having nothing too. */
export function filled(u: Pick<Usage, 'from' | 'to' | 'days'>): Day[] {
	const by = new Map(u.days.map((d) => [d.day, d]));
	const days: Day[] = [];
	const end = Date.parse(u.to);
	for (let t = Date.parse(u.from); t <= end && days.length < 400; t += 86_400_000) {
		const day = iso(new Date(t));
		days.push(by.get(day) ?? { day, events: 0, bytes: 0, active: 0 });
	}
	return days;
}

export function useRange() {
	const [q, setQ] = useSearch();
	const days = ranges.some((r) => r.value === q.get('days')) ? (q.get('days') as string) : '30';
	return { days: Number(days), pick: <Segments label="Range" options={ranges} value={days} onChange={(v) => setQ({ days: v === '30' ? '' : v })} /> };
}

export function UsageCharts({ usage }: { usage: Usage }) {
	const days = filled(usage);
	const written = usage.days.reduce((n, d) => n + d.events, 0);
	return (
		<>
			{usage.totals && (
				<div className="stats">
					<Stat label="Rooms" value={compact(usage.totals.rooms)} />
					<Stat label="Events stored" value={compact(usage.totals.events)} />
					<Stat label="Content stored" value={size(usage.totals.bytes)} />
					<Stat label={`Written in ${days.length} days`} value={compact(written)} />
				</div>
			)}
			<Card>
				<div className="pair">
					<Days title="Events a day" bars={days.map((d) => ({ day: d.day, value: d.events }))} />
					<Days title="Active participants a day" bars={days.map((d) => ({ day: d.day, value: d.active }))} />
					<Days title="Content a day" bars={days.map((d) => ({ day: d.day, value: d.bytes }))} format={size} />
				</div>
				<p className="hint">
					Days are of UTC. {text.usage} {text.usageActive}
				</p>
			</Card>
		</>
	);
}

export function BoardUsage({ board }: { board: string }) {
	const admin = useAdmin();
	const range = useRange();
	const usage = useLoad(`usage ${board} ${range.days}`, () => admin.boardUsage(board, lastDays(range.days)));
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
	const usage = useLoad(`usage of ${id} ${range.days}`, () => admin.tenantUsage(id, lastDays(range.days)));
	return (
		<>
			<Title actions={range.pick}>Usage</Title>
			<Read of={usage}>
				{(u) => (
					<>
						<UsageCharts usage={u} />
						<Card title="By board" flush>
							{u.boards?.length ? (
								<Table label="Usage by board" head={['Board', 'Rooms', 'Events', 'Content', 'Last active']}>
									{u.boards.map((b) => (
										<tr key={b.board}>
											<td className="name">
												{gone(b.board) ? <span title={b.board}>{boardName(b.board)}</span> : <Link to={`${base}/boards/${b.board}/usage`}>{boardName(b.board)}</Link>}
											</td>
											<td className="num">{count(b.rooms)}</td>
											<td className="num">{count(b.events)}</td>
											<td className="num">{size(b.bytes)}</td>
											<td className="num">
												<Time at={b.last_activity} />
											</td>
										</tr>
									))}
								</Table>
							) : (
								<Empty title="No board has a room yet" />
							)}
						</Card>
					</>
				)}
			</Read>
		</>
	);
}
