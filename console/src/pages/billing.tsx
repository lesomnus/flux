// What a tenant may do, what it uses and what that comes to: for its own staff, and for
// the operator, who does the rest of it at levyan.

import type { BillingStanding, BillingStatement, BillingUse, TenantBilling } from '../../gen/app/billing_pb.js';
import { BillingUseSchema } from '../../gen/app/billing_pb.js';
import { isFieldSet } from '@bufbuild/protobuf';
import { dateOf } from '../api/control.ts';
import { bytes, uuid } from '../api/ids.ts';
import { useApp, useArea } from '../context.tsx';
import { count, dayName, money, size } from '../format.ts';
import { t } from '../i18n/index.ts';
import { useLoad } from '../load.ts';
import { Meter } from '../ui/chart.tsx';
import { Badge, Card, Empty, Facts, Link, Note, Read, Snippet, Table, Time, Title } from '../ui/index.tsx';

interface Measure {
	label: string;
	used: number;
	/** Absent is none. */
	quota?: number;
	/** In percent, rounded down so that 100 is all of it. */
	share: number;
	text: (n: number) => string;
}

function measures(v: BillingStanding): Measure[] {
	const of = (label: string, u: BillingUse | undefined, text: Measure['text']): Measure => {
		const used = Number(u?.used ?? 0);
		const quota = u && isFieldSet(u, BillingUseSchema.field.quota) ? Number(u.quota) : undefined;
		return { label, used, quota, share: quota === undefined ? 0 : quota === 0 ? (used ? 100 : 0) : Math.floor((used / quota) * 100), text };
	};
	return [
		of(t.billing.monthEvents, v.monthEvents, count),
		of(t.billing.eventBytes, v.eventBytes, size),
		of(t.billing.fileBytes, v.fileBytes, size),
		of(t.nav.boards, v.boards, count),
	];
}

const near = 80;
const toneOf = (share: number) => (share >= near ? 'warn' : 'good');

/** How a tenant is, as the operator's lists have it; nothing where all is well. */
export function HowItStands({ of: v }: { of?: BillingStanding }) {
	if (!v) return null;
	const most = Math.max(...measures(v).map((m) => m.share));
	return (
		<>
			{v.readonly ? <Badge tone="bad">{t.billing.readonly}</Badge> : v.restricted && <Badge tone="bad">{t.billing.restricted}</Badge>}{' '}
			{most >= near && <Badge tone="warn">{most >= 100 ? t.billing.over : t.billing.near}</Badge>}
		</>
	);
}

/** What the administrators of a tenant are told on every page of it. */
export function BillingBanner() {
	const { base, billing } = useArea();
	const v = billing.data;
	if (!v) return null;
	const past = measures(v).filter((m) => m.share >= near);
	const said = v.readonly
		? [t.billing.bannerReadonly, t.billing.bannerReadonlyHint]
		: v.restricted
			? [t.billing.bannerRestricted, t.billing.bannerRestrictedHint]
			: past.length
				? [past.some((m) => m.share >= 100) ? t.billing.bannerOver : t.billing.bannerNear, `${past.map((m) => t.billing.partOf(m.label, count(m.share))).join(', ')}. ${t.billing.bannerQuotaHint}`]
				: undefined;
	if (!said) return null;
	return (
		<Note tone="warn" title={said[0]}>
			{said[1]} <Link to={`${base}/billing`}>{t.billing.title}</Link>
		</Note>
	);
}

/** Said where the plan keeps something from being turned on; absent when it does not. */
export function useLacks(): (feature: 'files' | 'search' | 'webhooks' | 'holds') => string | undefined {
	const v = useArea().billing.data;
	return (feature) => (!v?.features ? undefined : !v.features[feature] ? t.billing.lacks : v.restricted && feature !== 'webhooks' ? t.billing.lacksPaid : undefined);
}

const Meters = ({ of: v }: { of: BillingStanding }) => (
	<>
		<div className="stats meters">
			{measures(v).map((m) => (
				<Meter
					key={m.label}
					label={m.label}
					value={m.text(m.used)}
					note={m.quota === undefined ? t.billing.noQuota : t.billing.ofQuota(m.text(m.quota), count(m.share))}
					share={m.quota === undefined ? undefined : m.share / 100}
					tone={toneOf(m.share)}
					badge={m.share >= near && <Badge tone="warn">{m.share >= 100 ? t.billing.over : t.billing.near}</Badge>}
				/>
			))}
		</div>
		<p className="hint">
			{v.dateRead ? t.billing.lastRead(<Time at={dateOf(v.dateRead)} />) : t.billing.notRead} {t.billing.counted}
		</p>
	</>
);

function included(v: BillingStanding): string {
	const f = v.features;
	return [f?.files && t.form.files, f?.search && t.common.search, f?.webhooks && t.nav.webhooks, f?.holds && t.billing.holds].filter(Boolean).join(', ') || t.common.none;
}

/** A bill has the days of its own zone, `Asia/Seoul`; one that a browser does not know is shown in its own time. */
function period(s: BillingStatement): string {
	const start = dateOf(s.dateStart);
	const end = dateOf(s.dateEnd);
	if (!start || !end) return t.common.unknown;
	return `${dayName(start, s.zone)} – ${dayName(new Date(end.getTime() - 1), s.zone)}`;
}

function meterName(meter: string): string {
	return { 'flux.events': t.common.events, 'flux.event_bytes': t.billing.eventBytes, 'flux.file_bytes': t.billing.fileBytes, 'flux.boards': t.nav.boards }[meter] ?? meter;
}

function Lines({ of: s }: { of: BillingStatement }) {
	const n = (v: string, unit: string) => (unit === 'By' ? size(Number(v)) : count(Number(v)));
	if (!s.lines.length) return <Empty title={t.billing.noLines} />;
	return (
		<Table label={period(s)} head={[t.billing.meter, t.billing.usage, t.billing.included, t.billing.billable, t.billing.amount]}>
			{s.lines.map((l, i) => (
				<tr key={i}>
					<td className="name">
						{meterName(l.meter)}
						{l.correction && <div className="hint">{t.billing.corrects(<Time at={dateOf(l.dateCorrects)} />)}</div>}
					</td>
					<td className="num">{n(l.usage, l.unit)}</td>
					<td className="num">{n(l.included, l.unit)}</td>
					<td className="num">{n(l.billable, l.unit)}</td>
					<td className="num">{money(Number(l.amount), s.currency)}</td>
				</tr>
			))}
		</Table>
	);
}

function Unpaid({ of: v }: { of: TenantBilling }) {
	const when = (at: Parameters<typeof dateOf>[0]) => <Time at={dateOf(at)} />;
	return (
		<>
			{v.overdue.map((o, i) => (
				<Note key={i} tone="warn" title={t.billing.failed}>
					{t.billing.failedAt(when(o.dateFailed))} {o.dateNextRetried ? t.billing.retried(when(o.dateNextRetried)) : t.billing.notRetried}{' '}
					{o.dateRestricted && t.billing.restrictedFrom(when(o.dateRestricted))} {o.dateReadonly && t.billing.readonlyFrom(when(o.dateReadonly))}
				</Note>
			))}
			{v.datePayerless && (
				<Note tone="warn" title={t.billing.payerless}>
					{t.billing.payerlessSince(when(v.datePayerless))} {v.dateRestricted && t.billing.restrictedFrom(when(v.dateRestricted))} {v.dateReadonly && t.billing.readonlyFrom(when(v.dateReadonly))}
				</Note>
			)}
		</>
	);
}

/** A tenant's own page of it. */
export function BillingPage() {
	const { control } = useApp();
	const { id } = useArea();
	const bill = useLoad(`bill of ${id}`, () => control.billing.get({ tenant: bytes(id), bill: true }));
	return (
		<>
			<Title sub={t.billing.sub}>{t.billing.title}</Title>
			<Read of={bill}>
				{(v) =>
					v.standing && (
						<>
							{!v.reachable && (
								<Note tone="warn" title={t.billing.away}>
									{t.billing.awayHint}
								</Note>
							)}
							<Unpaid of={v} />
							<Card title={v.planName ? t.billing.planOf(v.planName) : t.billing.includes}>
								{v.planDesc && <p>{v.planDesc}</p>}
								<Facts
									items={[
										[t.billing.includes, included(v.standing)],
										[t.operator.status, v.standing.readonly ? <Badge key="s" tone="bad">{t.billing.readonly}</Badge> : v.standing.restricted ? <Badge key="s" tone="bad">{t.billing.restricted}</Badge> : t.billing.normal],
									]}
								/>
							</Card>
							<Card title={t.billing.uses}>
								<Meters of={v.standing} />
								<p className="hint">{t.billing.soft}</p>
							</Card>
							{v.current?.currency && (
								<Card title={t.billing.current} flush>
									<p className="total">
										<strong>{money(Number(v.current.total), v.current.currency)}</strong> <span className="hint">{t.billing.currentHint(period(v.current))}</span>
									</p>
									<Lines of={v.current} />
								</Card>
							)}
							{v.reachable && (
								<Card title={t.billing.statements} flush>
									{v.statements.length === 0 ? (
										<Empty title={t.billing.noStatements}>{t.billing.noStatementsHint}</Empty>
									) : (
										v.statements.map((s) => (
											<details className="statement" key={s.id}>
												<summary>
													{period(s)} <span className="num">{money(Number(s.total), s.currency)}</span>
												</summary>
												<Lines of={s} />
											</details>
										))
									)}
								</Card>
							)}
							<Card title={t.billing.unpaid}>
								<ul>
									<li>{t.billing.unpaidRestricted}</li>
									<li>{t.billing.unpaidReadonly}</li>
									<li>{t.billing.unpaidLifts}</li>
								</ul>
							</Card>
						</>
					)
				}
			</Read>
		</>
	);
}

// The operator's

const mostTenants = 1000;

export const useStandings = () => {
	const { control, info } = useApp();
	return useLoad('standings', async () => (info.billing ? control.billing.list({ limit: mostTenants }) : undefined));
};

export function BillingOfAll() {
	const all = useStandings();
	return (
		<>
			<Title sub={t.billing.operatorSub}>{t.billing.operatorTitle}</Title>
			<Card title={t.billing.tenants} flush>
				<Read of={all}>
					{(v) =>
						!v?.items.length ? (
							<Empty title={t.operator.empty}>{t.operator.emptyHint}</Empty>
						) : (
							<>
								<Table label={t.billing.tenants} head={[t.operator.tenant, t.operator.status, t.billing.includes, ...['monthEvents', 'eventBytes', 'fileBytes'].map((k) => t.billing[k as 'monthEvents']), t.nav.boards]}>
									{v.items.map((s) => (
										<tr key={uuid(s.tenant)}>
											<td className="name">
												<Link to={`/tenants/${uuid(s.tenant)}`}>{s.tenantName || s.tenantAlias}</Link>
											</td>
											<td>
												<HowItStands of={s} />
											</td>
											<td>{included(s)}</td>
											{measures(s).map((m) => (
												<td key={m.label} className="num">
													{m.text(m.used)}
													{m.quota !== undefined && <div className="hint">{t.billing.ofQuota(m.text(m.quota), count(m.share))}</div>}
												</td>
											))}
										</tr>
									))}
								</Table>
								{v.total > v.items.length && <p className="more hint">{t.common.onlyFirst(count(v.items.length))}</p>}
							</>
						)
					}
				</Read>
			</Card>
			<Card title={t.billing.atLevyan}>
				<p>{t.billing.atLevyanHint}</p>
				<Snippet label={t.billing.commands} code={commands()} />
			</Card>
		</>
	);
}

/** What is asked of levyan, where the console repeats nothing. Without a tenant, of all. */
function commands(tenant?: string): string {
	const w = tenant ?? 'TENANT_ID';
	return [
		...(tenant ? [] : ['levyan-admin plan ls flux', 'levyan-admin price ls flux']),
		`levyan-admin plan assign --workspace ${w} --plan PLAN --yes flux`,
		`levyan-admin grant ls --workspace ${w} flux`,
		`levyan-admin payer set --workspace ${w} --billing-account ID --yes flux`,
	].join('\n');
}

/** On the operator's page of a tenant. */
export function TenantBillingCard() {
	const { info } = useApp();
	const { base, id, billing } = useArea();
	if (!info.billing) return null;
	return (
		<Card title={t.billing.title}>
			<Read of={billing}>
				{(v) =>
					v && (
						<>
							<p>
								{t.billing.includes}: {included(v)} <HowItStands of={v} />
							</p>
							<Meters of={v} />
						</>
					)
				}
			</Read>
			<p>
				<Link to={`${base}/billing`}>{t.billing.more}</Link>
			</p>
			<Snippet label={t.billing.commands} code={commands(id)} />
		</Card>
	);
}
