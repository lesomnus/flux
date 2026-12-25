import { useState } from 'react';
import type { Totals } from '@lesomnus/flux-admin';
import { byId, dateOf, everything, type Tenant } from '../api/control.ts';
import { failure } from '../api/failure.ts';
import { uuid } from '../api/ids.ts';
import { useAdmin, useApp, useArea } from '../context.tsx';
import { compact, count, duration, size } from '../format.ts';
import { t } from '../i18n/index.ts';
import { type Loaded, useLoad } from '../load.ts';
import { Stat } from '../ui/chart.tsx';
import { Badge, Button, Card, Confirm, Empty, Facts, Id, Link, Problem, Read, say, Table, Time, Title } from '../ui/index.tsx';
import { PurgeDialog } from './data.tsx';
import { HowItStands, TenantPlanCard, useStandings } from './plans.tsx';
import { filesOf, lastDays, UsageCharts, useRange } from './usage.tsx';

const mostTotals = 1000;

export function Tenants() {
	const { control, admin, info } = useApp();
	const tenants = useLoad('tenants', () => everything((after) => control.tenant.list({ size: 100, after })));
	const totals = useLoad('totals', async () => {
		const by = new Map<string, Totals>();
		let cursor: string | undefined;
		do {
			const v = await admin?.tenants({ limit: 200, cursor }).page();
			for (const of of v?.items ?? []) by.set(of.tenant, of);
			cursor = v?.next ?? undefined;
		} while (cursor && by.size < mostTotals);
		return { by, more: cursor !== undefined };
	});
	const standings = useStandings();
	const [purging, setPurging] = useState<string>();
	const known = new Set(tenants.data?.items.map((v) => uuid(v.id)));
	const strays = tenants.data && !tenants.data.more ? [...(totals.data?.by.keys() ?? [])].filter((id) => !known.has(id)) : [];
	const cells = (id: string) => {
		const v = totals.data?.by.get(id);
		if (totals.data?.more && !v) return <td colSpan={5} className="faint">{t.operator.openToSee}</td>;
		return (
			<>
				<td className="num">{totals.data ? count(v?.rooms ?? 0) : '…'}</td>
				<td className="num">{totals.data ? count(v?.events ?? 0) : '…'}</td>
				<td className="num">{totals.data ? size(v?.bytes ?? 0) : '…'}</td>
				<td className="num">{totals.data ? filesOf(v) : '…'}</td>
				<td className="num">{totals.data ? <Time at={v?.lastActivity} /> : '…'}</td>
			</>
		);
	};
	const at = info.roster.replaceAll('{tenant}', '');
	return (
		<>
			<Title
				sub={t.operator.tenantsSub}
				actions={
					info.roster && !info.roster.includes('{tenant}') && (
						<a className="button" href={at} target="_blank" rel="noreferrer">
							{t.operator.atRoster}
						</a>
					)
				}
			>
				{t.operator.tenants}
			</Title>
			<Problem error={totals.error} retry={totals.reload} />
			<Card flush>
				<Read of={tenants}>
					{({ items }) =>
						items.length === 0 ? (
							<Empty title={t.operator.empty}>{t.operator.emptyHint}</Empty>
						) : (
							<Table label={t.operator.tenants} head={[t.operator.tenant, t.common.rooms, t.common.events, t.common.content, t.usage.files, t.common.lastActive]}>
								{items.map((v) => (
									<tr key={uuid(v.id)}>
										<td className="name">
											<Link to={`/tenants/${uuid(v.id)}`}>{v.name || v.alias}</Link> {v.dateClosed && <Badge tone="warn">{t.operator.closed}</Badge>} <HowItStands usage={standings.data?.items.find((u) => uuid(u.tenant) === uuid(v.id))} quiet />
											{v.name && v.name !== v.alias && <div className="hint">{v.alias}</div>}
										</td>
										{cells(uuid(v.id))}
									</tr>
								))}
								{strays.map((id) => (
									<tr key={id}>
										<td className="name">
											<code>{id}</code>
											<div className="hint">{t.operator.stray}</div>
											<Button small onClick={() => setPurging(id)}>
												{t.purge.ask}
											</Button>
										</td>
										{cells(id)}
									</tr>
								))}
							</Table>
						)
					}
				</Read>
			</Card>
			<p className="hint">{t.operator.totals}</p>
			{purging && <PurgeDialog tenant={purging} name={purging} onClose={() => setPurging(undefined)} onDone={totals.reload} />}
		</>
	);
}

/** The first page of a tenant the operator opened. */
export function TenantOverview({ tenant }: { tenant: Loaded<Tenant> }) {
	const { control, admin } = useApp();
	const { id, alias } = useArea();
	const range = useRange();
	const usage = useLoad(`tenant usage ${id} ${range.days}`, async () => admin?.tenant(id).usage(lastDays(range.days)));
	const secret = useLoad(`secret ${id}`, () =>
		control.secret.get({ ref: { key: { case: 'of', value: { tenant: byId(id) } } } }).catch((e) => {
			if (['not_found', 'permission_denied'].includes(failure(e).code)) return null;
			throw e;
		}),
	);
	const [asking, setAsking] = useState<'close' | 'reopen' | 'rotate' | 'purge'>();
	const row = tenant.data;
	const closed = row?.dateClosed;
	const done = () => setAsking(undefined);
	const again = (v: Tenant) => {
		// The answer may leave fields out; the whole row is read again.
		if (row) tenant.set({ ...row, dateClosed: v.dateClosed });
		tenant.reload();
	};
	return (
		<>
			<Title
				above={<Link to="/tenants">{t.operator.tenants}</Link>}
				badges={closed && <Badge tone="warn">{t.operator.closed}</Badge>}
				actions={range.pick}
			>
				{row?.name || row?.alias || t.operator.tenant}
			</Title>
			<Card>
				<Facts
					items={[
						[t.operator.tenantId, <Id key="i" id={id} />],
						[t.common.alias, alias],
						[t.operator.since, <Time key="s" at={dateOf(row?.dateCreated)} />],
						[t.operator.status, closed ? t.operator.closedAt(<Time at={dateOf(closed)} />) : t.operator.open],
						[t.operator.rotated, <Time key="r" at={dateOf(secret.data?.dateRotated)} />],
					]}
				/>
			</Card>
			<TenantPlanCard />
			{admin && <Read of={{ ...usage, data: usage.data }}>{(u) => u && <UsageCharts usage={u} />}</Read>}
			<div className="pair">
				<Card title={closed ? t.operator.reopen : t.operator.close}>
					<p>{closed ? t.operator.reopenHint : t.operator.closeHint}</p>
					<div>
						<Button onClick={() => setAsking(closed ? 'reopen' : 'close')}>
							{closed ? t.operator.reopenAsk : t.operator.closeAsk}
						</Button>
					</div>
				</Card>
				<Card title={t.operator.rotate}>
					<p>{t.operator.rotateShort}</p>
					<div>
						<Button onClick={() => setAsking('rotate')}>
							{t.operator.rotateAsk}
						</Button>
					</div>
				</Card>
			</div>
			{admin && (
				<Card title={t.purge.title}>
					<p>{t.purge.hint}</p>
					<p className="hint">{t.purge.against}</p>
					<div>
						<Button onClick={() => setAsking('purge')}>{t.purge.ask}</Button>
					</div>
				</Card>
			)}
			{asking === 'purge' && <PurgeDialog tenant={id} name={alias} open={!closed} onClose={done} onDone={usage.reload} />}
			{asking === 'close' && (
				<Confirm
					title={t.operator.closeTitle(alias)}
					act={t.operator.close}
					word={alias}
					onClose={done}
					does={async () => {
						again(await control.tenant.close({ ref: byId(id) }));
						say(t.operator.wasClosed);
					}}
				>
					<p>{t.operator.closeHint}</p>
				</Confirm>
			)}
			{asking === 'reopen' && (
				<Confirm
					title={t.operator.reopenTitle(alias)}
					act={t.operator.reopen}
					danger={false}
					onClose={done}
					does={async () => {
						again(await control.tenant.reopen({ ref: byId(id) }));
						say(t.operator.reopened);
					}}
				>
					<p>{t.operator.reopenHint}</p>
				</Confirm>
			)}
			{asking === 'rotate' && (
				<Confirm
					title={t.operator.rotateTitle(alias)}
					act={t.operator.rotateAct}
					word={alias}
					onClose={done}
					does={async () => {
						await control.secret.rotate({ tenant: byId(id) });
						secret.reload();
						say(t.operator.wasRotated);
					}}
				>
					<p>{t.operator.rotateHint}</p>
				</Confirm>
			)}
		</>
	);
}

export function Deployment() {
	const { info, admin } = useApp();
	return (
		<>
			<Title sub={t.operator.deploymentSub}>{t.operator.deployment}</Title>
			{admin && <AllUsage />}
			{admin && <Process />}
			<Card title={t.operator.control}>
				<Facts
					items={[
						[t.operator.version, info.version || t.common.unknown],
						[t.operator.message, info.messageServer || t.operator.notConfigured('console.message_server')],
						[t.operator.directory, info.directory ? t.operator.served : t.operator.notServed],
						[t.operator.signInAt, info.signIn ? info.issuer : t.operator.nobodySignsIn],
						[t.operator.managedAt, info.roster || t.operator.notConfigured('console.roster')],
					]}
				/>
				<p className="hint">{t.operator.configHint}</p>
			</Card>
		</>
	);
}

function AllUsage() {
	const admin = useAdmin();
	const range = useRange();
	const usage = useLoad(`usage of all ${range.days}`, () => admin.usage(lastDays(range.days)));
	return (
		<>
			<div>{range.pick}</div>
			<Read of={usage}>{(u) => <UsageCharts usage={u} />}</Read>
		</>
	);
}

function Process() {
	const admin = useAdmin();
	const stats = useLoad('stats', () => admin.stats());
	return (
		<Card
			title={t.operator.message}
			actions={
				<Button small onClick={stats.reload} busy={stats.loading}>
					{t.common.refresh}
				</Button>
			}
		>
			<Read of={stats}>
				{(s) => (
					<>
						<div className="stats">
							<Stat label={t.operator.connections} value={compact(s.connections)} />
							<Stat label={t.operator.subscriptions} value={compact(s.subscriptions)} />
							<Stat label={t.operator.roomsOpen} value={compact(s.rooms)} />
							<Stat label={t.operator.database} value={t.operator.inUse(s.database.inUse, s.database.max)} />
						</div>
						<Facts
							items={[
								[t.operator.node, s.node],
								[t.operator.version, s.version || t.common.unknown],
								[t.operator.uptime, duration(s.uptimeSeconds)],
								[t.operator.bus, s.bus === 'nats' ? t.operator.nats : t.operator.local],
								[t.operator.goroutines, count(s.goroutines)],
								[t.operator.waited, t.operator.waitedOf(count(s.database.waited), count(s.database.acquires))],
								[t.operator.acquire, s.database.acquires ? t.operator.average((s.database.acquireMs / s.database.acquires).toFixed(2)) : t.common.unknown],
								[t.operator.goVersion, s.go],
							]}
						/>
						<p className="hint">{t.operator.statsHint}</p>
					</>
				)}
			</Read>
		</Card>
	);
}
