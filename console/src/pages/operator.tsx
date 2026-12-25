import { useState } from 'react';
import type { Totals } from '../api/admin.ts';
import { byId, dateOf, everything, type Tenant } from '../api/control.ts';
import { failure } from '../api/failure.ts';
import { uuid } from '../api/ids.ts';
import { useAdmin, useApp, useArea } from '../context.tsx';
import { compact, count, duration, size } from '../format.ts';
import { text } from '../limits.ts';
import { type Loaded, useLoad } from '../load.ts';
import { Stat } from '../ui/chart.tsx';
import { Badge, Button, Card, Confirm, Empty, Facts, Id, Link, Problem, Read, say, Table, Time, Title } from '../ui/index.tsx';
import { lastDays, UsageCharts, useRange } from './usage.tsx';

const mostTotals = 1000;

export function Tenants() {
	const { control, admin, info } = useApp();
	const tenants = useLoad('tenants', () => everything((after) => control.tenant.list({ size: 100, after })));
	const totals = useLoad('totals', async () => {
		const by = new Map<string, Totals>();
		let cursor: string | undefined;
		do {
			const v = await admin?.tenants({ limit: 200, cursor });
			for (const t of v?.items ?? []) by.set(t.tenant, t);
			cursor = v?.next;
		} while (cursor && by.size < mostTotals);
		return { by, more: cursor !== undefined };
	});
	const known = new Set(tenants.data?.items.map((t) => uuid(t.id)));
	const strays = tenants.data && !tenants.data.more ? [...(totals.data?.by.keys() ?? [])].filter((id) => !known.has(id)) : [];
	const cells = (id: string) => {
		const t = totals.data?.by.get(id);
		if (totals.data?.more && !t) return <td colSpan={4} className="faint">Open it to see</td>;
		return (
			<>
				<td className="num">{totals.data ? count(t?.rooms ?? 0) : '…'}</td>
				<td className="num">{totals.data ? count(t?.events ?? 0) : '…'}</td>
				<td className="num">{totals.data ? size(t?.bytes ?? 0) : '…'}</td>
				<td className="num">{totals.data ? <Time at={t?.last_activity} /> : '…'}</td>
			</>
		);
	};
	const at = info.roster.replaceAll('{tenant}', '');
	return (
		<>
			<Title
				sub="The customers of this deployment. One is made at roster, and is here within a minute of flux being installed in it."
				actions={
					info.roster && !info.roster.includes('{tenant}') && (
						<a className="button" href={at} target="_blank" rel="noreferrer">
							Tenants at roster
						</a>
					)
				}
			>
				Tenants
			</Title>
			<Problem error={totals.error} retry={totals.reload} />
			<Card flush>
				<Read of={tenants}>
					{({ items }) =>
						items.length === 0 ? (
							<Empty title="No tenants yet">Install flux in a tenant at roster.</Empty>
						) : (
							<Table label="Tenants" head={['Tenant', 'Rooms', 'Events', 'Content', 'Last active']}>
								{items.map((t) => (
									<tr key={uuid(t.id)}>
										<td className="name">
											<Link to={`/tenants/${uuid(t.id)}`}>{t.name || t.alias}</Link> {t.dateClosed && <Badge tone="warn">Closed</Badge>}
											{t.name && t.name !== t.alias && <div className="hint">{t.alias}</div>}
										</td>
										{cells(uuid(t.id))}
									</tr>
								))}
								{strays.map((id) => (
									<tr key={id}>
										<td className="name">
											<code>{id}</code>
											<div className="hint">Not a tenant of the control plane</div>
										</td>
										{cells(id)}
									</tr>
								))}
							</Table>
						)
					}
				</Read>
			</Card>
			<p className="hint">Totals are what is stored now. {text.usage}</p>
		</>
	);
}

/** The first page of a tenant the operator opened. */
export function TenantOverview({ tenant }: { tenant: Loaded<Tenant> }) {
	const { control, admin } = useApp();
	const { id, alias } = useArea();
	const range = useRange();
	const usage = useLoad(`tenant usage ${id} ${range.days}`, async () => admin?.tenantUsage(id, lastDays(range.days)));
	const secret = useLoad(`secret ${id}`, () =>
		control.secret.get({ ref: { key: { case: 'of', value: { tenant: byId(id) } } } }).catch((e) => {
			if (['not_found', 'permission_denied'].includes(failure(e).code)) return null;
			throw e;
		}),
	);
	const [asking, setAsking] = useState<'close' | 'reopen' | 'rotate'>();
	const t = tenant.data;
	const closed = t?.dateClosed;
	const done = () => setAsking(undefined);
	const again = (v: Tenant) => {
		// The answer may leave fields out; the whole row is read again.
		if (t) tenant.set({ ...t, dateClosed: v.dateClosed });
		tenant.reload();
	};
	return (
		<>
			<Title
				above={<Link to="/tenants">Tenants</Link>}
				badges={closed && <Badge tone="warn">Closed</Badge>}
				actions={range.pick}
			>
				{t?.name || t?.alias || 'Tenant'}
			</Title>
			<Card>
				<Facts
					items={[
						['Tenant id', <Id key="i" id={id} />],
						['Alias', alias],
						['Here since', <Time key="s" at={dateOf(t?.dateCreated)} />],
						['Status', closed ? <>Closed <Time at={dateOf(closed)} /></> : 'Open'],
						['Anonymous secret replaced', <Time key="r" at={dateOf(secret.data?.dateRotated)} />],
					]}
				/>
			</Card>
			{admin && <Read of={{ ...usage, data: usage.data }}>{(u) => u && <UsageCharts usage={u} />}</Read>}
			<div className="pair">
				<Card title={closed ? 'Reopen the tenant' : 'Close the tenant'}>
					<p>{closed ? 'Its boards and keys come back as they were.' : text.close}</p>
					<div>
						<Button look={closed ? 'primary' : 'danger'} onClick={() => setAsking(closed ? 'reopen' : 'close')}>
							{closed ? 'Reopen…' : 'Close…'}
						</Button>
					</div>
				</Card>
				<Card title="Replace the anonymous secret">
					<p>What anonymous visitors get their identity from. Replace it only when it has leaked: every one of them becomes somebody else.</p>
					<div>
						<Button look="danger" onClick={() => setAsking('rotate')}>
							Replace the secret…
						</Button>
					</div>
				</Card>
			</div>
			{asking === 'close' && (
				<Confirm
					title={`Close ${alias}?`}
					act="Close the tenant"
					word={alias}
					onClose={done}
					does={async () => {
						again(await control.tenant.close({ ref: byId(id) }));
						say('The tenant is closed.');
					}}
				>
					<p>{text.close}</p>
				</Confirm>
			)}
			{asking === 'reopen' && (
				<Confirm
					title={`Reopen ${alias}?`}
					act="Reopen the tenant"
					danger={false}
					onClose={done}
					does={async () => {
						again(await control.tenant.reopen({ ref: byId(id) }));
						say('The tenant is open again.');
					}}
				>
					<p>Its boards and keys work again within moments, as they were.</p>
				</Confirm>
			)}
			{asking === 'rotate' && (
				<Confirm
					title={`Replace the anonymous secret of ${alias}?`}
					act="Replace the secret"
					word={alias}
					onClose={done}
					does={async () => {
						await control.secret.rotate({ tenant: byId(id) });
						secret.reload();
						say('The secret is replaced.');
					}}
				>
					<p>{text.rotate}</p>
				</Confirm>
			)}
		</>
	);
}

export function Deployment() {
	const { info, admin } = useApp();
	return (
		<>
			<Title sub="All tenants together, and the servers behind them.">Deployment</Title>
			{admin && <AllUsage />}
			{admin && <Process />}
			<Card title="Control plane">
				<Facts
					items={[
						['Version', info.version || '—'],
						['Message server', info.messageServer || 'Not configured (console.message_server)'],
						['Directory', info.directory ? 'Served: the message server can ask for boards and keys' : 'Not served (directory.addr), so staff passes cannot be read either'],
						['People sign in at', info.signIn ? info.issuer : 'Nobody signs in (auth_plain)'],
						['People are managed at', info.roster || 'Not configured (console.roster)'],
					]}
				/>
				<p className="hint">These are of the control plane’s configuration file and are changed there. The message server has its own; docs/msg.md lists it.</p>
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
			title="Message server"
			actions={
				<Button small onClick={stats.reload} busy={stats.loading}>
					Refresh
				</Button>
			}
		>
			<Read of={stats}>
				{(s) => (
					<>
						<div className="stats">
							<Stat label="Connections" value={compact(s.connections)} />
							<Stat label="Subscriptions" value={compact(s.subscriptions)} />
							<Stat label="Rooms with sockets" value={compact(s.rooms)} />
							<Stat label="Database in use" value={`${s.database.in_use} of ${s.database.max}`} />
						</div>
						<Facts
							items={[
								['Node', s.node],
								['Version', s.version || '—'],
								['Up for', duration(s.uptime_seconds)],
								['Bus', s.bus === 'nats' ? 'NATS, with other servers' : 'Within this process alone'],
								['Goroutines', count(s.goroutines)],
								['Waited for the database', `${count(s.database.waited)} of ${count(s.database.acquires)} times`],
								['An acquire took', s.database.acquires ? `${(s.database.acquire_ms / s.database.acquires).toFixed(2)} ms on average` : '—'],
								['Go', s.go],
							]}
						/>
						<p className="hint">{text.stats}</p>
					</>
				)}
			</Read>
		</Card>
	);
}
