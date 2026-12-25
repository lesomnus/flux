// What a tenant may use and what it uses: for its own staff, and for the operator who
// makes the plans.

import { type ReactNode, useState } from 'react';
import { type Plan, Standing } from '../../gen/app/plan_pb.js';
import type { TenantUsage } from '../../gen/app/usage_pb.js';
import { byId, dateOf, everything } from '../api/control.ts';
import { failure } from '../api/failure.ts';
import { uuid } from '../api/ids.ts';
import { useApp, useArea } from '../context.tsx';
import { ageUnits, byteUnits } from '../draft.ts';
import { compact, count, duration, size } from '../format.ts';
import { t } from '../i18n/index.ts';
import { useAction, useLoad } from '../load.ts';
import { type Bytes, csvOf, type KeepDraft, keepsLess, type Measure, measures, type PlanDraft, type PlanMistakes, planDraft, planMistakes, type QuotaDraft, quotaDraft, quotaMistakes, share, toPlan, toQuotas } from '../plan.ts';
import { navigate } from '../router.tsx';
import { Days, Meter } from '../ui/chart.tsx';
import { Badge, Button, Card, Check, Confirm, Empty, Facts, Link, LinkButton, Note, Problem, Read, say, SelectField, Table, TextField, Time, Title } from '../ui/index.tsx';
import { save } from './data.tsx';
import { filled, lastDays } from './usage.tsx';

const tones = { [Standing.UNSPECIFIED]: 'plain', [Standing.OK]: 'good', [Standing.NEAR]: 'warn', [Standing.OVER]: 'warn', [Standing.FAR_OVER]: 'bad' } as const;

const standingName = (s: Standing) => ({ [Standing.UNSPECIFIED]: t.common.unknown, [Standing.OK]: t.plans.ok, [Standing.NEAR]: t.plans.near, [Standing.OVER]: t.plans.over, [Standing.FAR_OVER]: t.plans.farOver })[s];

const StandingBadge = ({ of }: { of: Standing }) => <Badge tone={tones[of]}>{standingName(of)}</Badge>;

/** How a tenant is, as the operator's lists have it; nothing where all is well and `quiet`. */
export function HowItStands({ usage: u, quiet }: { usage?: TenantUsage; quiet?: boolean }) {
	if (!u || (quiet && u.standing <= Standing.OK)) return null;
	return (
		<>
			{(u.plan.length > 0 || u.standing > Standing.OK) && <StandingBadge of={u.standing} />} {u.restricted && <Badge tone="bad">{t.plans.readOnly}</Badge>} {u.exempt && <Badge>{t.plans.exempt}</Badge>}
		</>
	);
}

/** Those past what is well, `Events this month: 85 %`. */
const past = (u: TenantUsage) =>
	measures(u)
		.filter((m) => m.standing > Standing.OK)
		.map((m) => t.plans.partOf(m.label, count(share(m))))
		.join(', ');

/** What the staff of a tenant are told on every page of it. */
export function PlanBanner() {
	const { base, plan } = useArea();
	const u = plan.data;
	if (!u || u.standing <= Standing.OK) return null;
	const [title, body] = u.restricted
		? [t.plans.bannerReadOnly, t.plans.bannerReadOnlyHint]
		: u.standing === Standing.NEAR
			? [t.plans.bannerNear, t.plans.bannerNearHint]
			: [t.plans.bannerOver, u.enforce && !u.exempt ? t.plans.bannerOverEnforced(count(u.gracePercent)) : t.plans.bannerOverHint];
	return (
		<Note tone="warn" title={title}>
			{past(u)}. {body} <Link to={`${base}/plan`}>{t.plans.title}</Link>
		</Note>
	);
}

/** Said where the plan keeps something from being turned on; absent when it does not. */
export function useLacks(): (feature: 'files' | 'search' | 'webhooks' | 'holds') => string | undefined {
	const u = useArea().plan.data;
	return (feature) => (u?.features && !u.features[feature] ? t.plans.lacks(u.planName) : undefined);
}

export const keptText = (r?: { maxAgeSeconds: number; maxEvents: number; maxBytes: bigint }) => {
	const bounds = [r?.maxAgeSeconds ? duration(r.maxAgeSeconds) : '', r?.maxEvents ? t.boards.eventCount(r.maxEvents, count(r.maxEvents)) : '', r?.maxBytes ? size(Number(r.maxBytes)) : ''].filter(Boolean);
	return bounds.length ? bounds.join(', ') : '';
};

function featuresText(f?: { files: boolean; search: boolean; webhooks: boolean; holds: boolean }): string {
	return [f?.files && t.form.files, f?.search && t.common.search, f?.webhooks && t.nav.webhooks, f?.holds && t.plans.holds].filter(Boolean).join(', ') || t.common.none;
}

const MeterOf = ({ of: m }: { of: Measure }) => (
	<Meter
		label={m.label}
		value={m.text(m.used)}
		note={m.quota ? t.plans.ofQuota(m.text(m.quota), count(share(m))) : t.plans.noQuota}
		share={m.quota ? m.used / m.quota : undefined}
		tone={tones[m.standing]}
		badge={m.standing > Standing.OK && <StandingBadge of={m.standing} />}
	/>
);

const chartDays = 90;

export function PlanUsage({ usage: u }: { usage: TenantUsage }) {
	const range = lastDays(chartDays);
	const by = new Map(u.days.map((d) => [d.day, d]));
	const events = filled({ ...range, days: u.days.map((d) => ({ day: d.day, events: Number(d.events), bytes: Number(d.bytes), active: Number(d.active) })) });
	const stored = (of: 'storedBytes' | 'fileBytes') => events.map(({ day }) => ({ day, value: Number(by.get(day)?.[of] ?? 0), missing: !by.get(day)?.sampled }));
	return (
		<>
			<div className="stats meters">
				{measures(u).map((m) => (
					<MeterOf key={m.key} of={m} />
				))}
			</div>
			<Card title={t.plans.history(chartDays)}>
				<div className="pair">
					<Days title={t.usage.eventsDaily} bars={events.map((d) => ({ day: d.day, value: d.events }))} />
					<Days title={t.plans.storedBytes} bars={stored('storedBytes')} format={size} />
					<Days title={t.plans.fileBytes} bars={stored('fileBytes')} format={size} />
				</div>
				<p className="hint">
					{u.intervalSeconds ? t.plans.sampled(duration(u.intervalSeconds)) : t.plans.notSampled} {u.dateSampled && t.plans.lastSample(<Time at={dateOf(u.dateSampled)} />)} {t.plans.unmeasured}
				</p>
			</Card>
		</>
	);
}

/** A tenant's own page of its plan. */
export function PlanPage() {
	const { plan } = useArea();
	return (
		<>
			<Title sub={t.plans.sub}>{t.plans.title}</Title>
			<Read of={plan}>
				{(u) =>
					u && (
						<>
							<Card title={u.plan.length ? t.plans.planOf(u.planName) : t.plans.noPlan}>
								{u.plan.length ? u.planDesc && <p>{u.planDesc}</p> : <p>{t.plans.noPlanHint}</p>}
								<Facts
									items={[
										[t.plans.standing, <HowItStands key="s" usage={u} />],
										[t.plans.includes, featuresText(u.features)],
										...(keptText(u.retentionMax) ? [[t.plans.most, keptText(u.retentionMax)] as [ReactNode, ReactNode]] : []),
										...(keptText(u.retentionDefault) ? [[t.plans.least, keptText(u.retentionDefault)] as [ReactNode, ReactNode]] : []),
									]}
								/>
							</Card>
							<PlanUsage usage={u} />
							<Card title={t.plans.whenPast}>
								<ul>
									<li>{t.plans.whenNear}</li>
									<li>{t.plans.whenOver}</li>
									<li>{!u.enforce ? t.plans.neverReadOnly : u.exempt ? t.plans.exemptHint : t.plans.whenFar(count(u.gracePercent), duration(Math.max(60, u.intervalSeconds)))}</li>
									<li>{t.plans.whenBoards}</li>
								</ul>
								<p className="hint">{t.plans.counted}</p>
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

const usePlans = () => {
	const { control } = useApp();
	return useLoad('plans', () => everything((after) => control.plan.list({ size: 100, after })));
};

export const useStandings = () => {
	const { control } = useApp();
	return useLoad('standings', () => control.usage.list({ limit: mostTenants }));
};

export function Plans() {
	const plans = usePlans();
	const usage = useStandings();
	const having = (p: Plan) => usage.data?.items.filter((u) => u.plan.length && uuid(u.plan) === uuid(p.id)).length;
	const cell = (m: Measure) => (
		<td key={m.key} className="num">
			{m.text(m.used)}
			{m.quota > 0 && (
				<div className="hint">
					{m.standing > Standing.OK ? <Badge tone={tones[m.standing]}>{t.plans.percent(count(share(m)))}</Badge> : t.plans.percent(count(share(m)))} {t.plans.outOf(m.text(m.quota))}
				</div>
			)}
		</td>
	);
	return (
		<>
			<Title sub={t.plans.operatorSub} actions={<LinkButton to="/plans/new" look="primary">{t.plans.add}</LinkButton>}>
				{t.plans.plans}
			</Title>
			<Card title={t.plans.offered} flush>
				<Read of={plans}>
					{({ items }) =>
						items.length === 0 ? (
							<Empty title={t.plans.empty}>{t.plans.emptyHint}</Empty>
						) : (
							<Table label={t.plans.offered} head={[t.plans.plan, t.plans.monthEvents, t.plans.storedBytes, t.plans.fileBytes, t.nav.boards, t.plans.includes, t.nav.tenants]}>
								{items.map((p) => {
									const q = p.quotas;
									const n = (v: bigint | undefined, text: (n: number) => string) => <td className="num">{v ? text(Number(v)) : t.plans.unlimited}</td>;
									return (
										<tr key={uuid(p.id)}>
											<td className="name">
												<Link to={`/plans/${uuid(p.id)}`}>{p.name || p.alias}</Link> {p.initial && <Badge tone="info">{t.plans.initialBadge}</Badge>}
												<div className="hint">{p.enforce ? t.plans.enforcedAt(count(p.gracePercent)) : t.plans.notEnforced}</div>
											</td>
											{n(q?.monthEvents, compact)}
											{n(q?.storedBytes, size)}
											{n(q?.fileBytes, size)}
											{n(q?.boards, count)}
											<td>{featuresText(p.features)}</td>
											<td className="num">{having(p) ?? '…'}</td>
										</tr>
									);
								})}
							</Table>
						)
					}
				</Read>
			</Card>
			<Card title={t.plans.tenants} flush>
				<Read of={usage}>
					{(v) =>
						v.items.length === 0 ? (
							<Empty title={t.operator.empty}>{t.operator.emptyHint}</Empty>
						) : (
							<>
								<Table label={t.plans.tenants} head={[t.operator.tenant, t.plans.plan, t.plans.standing, t.plans.monthEvents, t.plans.storedBytes, t.plans.fileBytes, t.nav.boards]}>
									{v.items.map((u) => (
										<tr key={uuid(u.tenant)}>
											<td className="name">
												<Link to={`/tenants/${uuid(u.tenant)}`}>{u.tenantName || u.tenantAlias}</Link>
											</td>
											<td>{u.plan.length ? u.planName : t.common.none}</td>
											<td className="num">
												<HowItStands usage={u} />
											</td>
											{measures(u).map(cell)}
										</tr>
									))}
								</Table>
								{v.total > v.items.length && <p className="more hint">{t.common.onlyFirst(count(v.items.length))}</p>}
							</>
						)
					}
				</Read>
			</Card>
			<Export />
		</>
	);
}

/** The first day of a month that is `ago` before this one, `2026-12`. */
function month(ago: number, now = new Date()): string {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - ago, 1)).toISOString().slice(0, 7);
}

function Export() {
	const { control } = useApp();
	const [of, setOf] = useState(month(1));
	const run = useAction(async () => {
		const v = await control.usage.export({ month: of });
		save(new Blob([csvOf(v)], { type: 'text/csv;charset=utf-8' }), `flux-usage-${v.month}.csv`);
		say(t.plans.exported(count(v.rows.length)));
	});
	return (
		<Card title={t.plans.export}>
			<p>{t.plans.exportHint}</p>
			<div className="filters">
				<SelectField label={t.plans.month} value={of} onChange={(e) => setOf(e.target.value)}>
					{Array.from({ length: 13 }, (_, i) => month(i)).map((m) => (
						<option key={m}>{m}</option>
					))}
				</SelectField>
				<Button busy={run.busy} onClick={() => run.run()}>
					{t.plans.exportAct}
				</Button>
			</div>
			<Problem error={run.error} />
		</Card>
	);
}

export function NewPlan() {
	const { control } = useApp();
	const add = useAction(async (d: PlanDraft) => {
		await control.plan.add(toPlan(d));
		say(t.plans.wasCreated);
		navigate('/plans');
	});
	return (
		<>
			<Title above={<Link to="/plans">{t.plans.plans}</Link>}>{t.plans.add}</Title>
			<PlanForm from={planDraft()} act={t.plans.create} busy={add.busy} onSubmit={add.run}>
				<Problem error={add.error} />
			</PlanForm>
		</>
	);
}

export function EditPlan({ id }: { id: string }) {
	const { control } = useApp();
	const plan = useLoad(`plan ${id}`, () => Promise.resolve().then(() => control.plan.get({ ref: byId(id), select: { all: true } })));
	const [asking, setAsking] = useState<'erase' | PlanDraft>();
	const patch = async (p: Plan, d: PlanDraft) => {
		await control.plan.patch({ ...toPlan(d), ref: byId(id), dateUpdated: p.dateUpdated });
		say(t.common.saved);
		navigate('/plans');
	};
	const change = useAction(patch);
	const p = plan.data;
	return (
		<>
			<Title above={<Link to="/plans">{t.plans.plans}</Link>}>{p ? p.name || p.alias : t.plans.plan}</Title>
			<Read of={plan}>
				{(p) => (
					<>
						<PlanForm from={planDraft(p)} act={t.common.save} busy={change.busy} onSubmit={(d) => (keepsLess(p.retentionMax, toPlan(d).retentionMax) ? setAsking(d) : change.run(p, d))}>
							<Problem error={change.error} />
						</PlanForm>
						<Card title={t.plans.erase}>
							<p>{t.plans.eraseHint}</p>
							<div>
								<Button onClick={() => setAsking('erase')}>{t.plans.eraseAsk}</Button>
							</div>
						</Card>
						{asking === 'erase' && (
							<Confirm
								title={t.plans.eraseTitle(p.name || p.alias)}
								act={t.plans.erase}
								onClose={() => setAsking(undefined)}
								does={async () => {
									await control.plan.erase({ key: { case: 'id', value: p.id } });
									say(t.plans.erased);
									navigate('/plans');
								}}
							>
								<p>{t.plans.eraseHint}</p>
							</Confirm>
						)}
						{asking && asking !== 'erase' && (
							<Confirm title={t.plans.keepsLess} act={t.common.save} onClose={() => setAsking(undefined)} does={() => patch(p, asking)}>
								<p>{t.plans.keepsLessHint}</p>
							</Confirm>
						)}
					</>
				)}
			</Read>
		</>
	);
}

function Size({ label, hint, error, value, placeholder, onChange }: { label: string; hint?: string; error?: string; value: Bytes; placeholder?: string; onChange: (v: Bytes) => void }) {
	return (
		<>
			<div className="withunit">
				<TextField label={label} inputMode="numeric" placeholder={placeholder ?? t.form.noLimit} error={error} value={value.n} onChange={(e) => onChange({ ...value, n: e.target.value })} />
				<SelectField label={t.plans.unitOf(label)} value={value.unit} onChange={(e) => onChange({ ...value, unit: e.target.value as Bytes['unit'] })}>
					{Object.keys(byteUnits).map((u) => (
						<option key={u} value={u}>
							{u === 'bytes' ? t.form.bytes : u}
						</option>
					))}
				</SelectField>
			</div>
			{hint && <p className="hint">{hint}</p>}
		</>
	);
}

function QuotaFields({ value: q, wrong, onChange, of }: { value: QuotaDraft; wrong: PlanMistakes; onChange: (q: QuotaDraft) => void; /** The plan's, for a tenant's own. */ of?: QuotaDraft }) {
	const unless = (v: string, unit = '') => (of ? (v ? t.plans.asPlan(`${v}${unit && ` ${unit}`}`) : t.plans.asPlan(t.plans.unlimited)) : undefined);
	return (
		<>
			<TextField label={t.plans.monthEvents} hint={of ? undefined : t.plans.monthEventsHint} inputMode="numeric" placeholder={unless(of?.events ?? '') ?? t.form.noLimit} error={wrong.events} value={q.events} onChange={(e) => onChange({ ...q, events: e.target.value })} />
			<Size label={t.plans.storedBytes} hint={of ? undefined : t.plans.storedBytesHint} placeholder={unless(of?.stored.n ?? '', of?.stored.unit)} error={wrong.stored} value={q.stored} onChange={(stored) => onChange({ ...q, stored })} />
			<Size label={t.plans.fileBytes} placeholder={unless(of?.files.n ?? '', of?.files.unit)} error={wrong.files} value={q.files} onChange={(files) => onChange({ ...q, files })} />
			<TextField label={t.nav.boards} hint={of ? undefined : t.plans.boardsHint} inputMode="numeric" placeholder={unless(of?.boards ?? '') ?? t.form.noLimit} error={wrong.boards} value={q.boards} onChange={(e) => onChange({ ...q, boards: e.target.value })} />
		</>
	);
}

function KeepFields({ legend, hint, value: k, wrong, onChange }: { legend: string; hint: string; value: KeepDraft; wrong: (field: 'age' | 'events' | 'bytes') => string | undefined; onChange: (v: KeepDraft) => void }) {
	return (
		<fieldset className="choices">
			<legend>{legend}</legend>
			<p className="hint">{hint}</p>
			<div className="withunit">
				<TextField label={t.form.age} inputMode="numeric" placeholder={t.form.noLimit} error={wrong('age')} value={k.age} onChange={(e) => onChange({ ...k, age: e.target.value })} />
				<SelectField label={t.form.ageUnit} value={k.ageUnit} onChange={(e) => onChange({ ...k, ageUnit: e.target.value as KeepDraft['ageUnit'] })}>
					{(Object.keys(ageUnits) as KeepDraft['ageUnit'][]).map((u) => (
						<option key={u} value={u}>
							{t.form.units[u]}
						</option>
					))}
				</SelectField>
			</div>
			<TextField label={t.form.events} inputMode="numeric" placeholder={t.form.noLimit} error={wrong('events')} value={k.events} onChange={(e) => onChange({ ...k, events: e.target.value })} />
			<Size label={t.form.size} error={wrong('bytes')} value={k.bytes} onChange={(bytes) => onChange({ ...k, bytes })} />
		</fieldset>
	);
}

function PlanForm({ from, act, busy, onSubmit, children }: { from: PlanDraft; act: string; busy: boolean; onSubmit: (d: PlanDraft) => void; children?: ReactNode }) {
	const [d, setD] = useState(from);
	const [wrong, setWrong] = useState<PlanMistakes>({});
	const set = (v: Partial<PlanDraft>) => setD({ ...d, ...v });
	return (
		<form
			className="narrow"
			noValidate
			onSubmit={(e) => {
				e.preventDefault();
				const m = planMistakes(d);
				setWrong(m);
				if (Object.keys(m).length === 0) return onSubmit(d);
				const form = e.currentTarget;
				setTimeout(() => form.querySelector<HTMLElement>('[aria-invalid]')?.focus());
			}}
		>
			<Card title={t.form.basics}>
				<TextField label={t.common.alias} hint={t.plans.aliasHint} error={wrong.alias} value={d.alias} onChange={(e) => set({ alias: e.target.value })} />
				<TextField label={t.common.name} hint={t.plans.nameHint} maxLength={200} value={d.name} onChange={(e) => set({ name: e.target.value })} />
				<TextField label={t.form.desc} value={d.desc} onChange={(e) => set({ desc: e.target.value })} />
				<Check label={t.plans.initial} hint={t.plans.initialHint} checked={d.initial} onChange={(e) => set({ initial: e.target.checked })} />
			</Card>
			<Card title={t.plans.quotas}>
				<p className="hint">{t.plans.quotasHint}</p>
				<QuotaFields value={d.quotas} wrong={wrong} onChange={(quotas) => set({ quotas })} />
			</Card>
			<Card title={t.plans.whenPast}>
				<p>{t.plans.softHint}</p>
				<Check label={t.plans.enforce} hint={t.plans.enforceHint} checked={d.enforce} onChange={(e) => set({ enforce: e.target.checked })} />
				<TextField label={t.plans.grace} hint={t.plans.graceHint} inputMode="numeric" error={wrong.grace} value={d.grace} onChange={(e) => set({ grace: e.target.value })} />
			</Card>
			<Card title={t.plans.includes}>
				<p className="hint">{t.plans.includesHint}</p>
				<Check label={t.form.files} checked={d.files} onChange={(e) => set({ files: e.target.checked })} />
				<Check label={t.common.search} checked={d.search} onChange={(e) => set({ search: e.target.checked })} />
				<Check label={t.nav.webhooks} checked={d.webhooks} onChange={(e) => set({ webhooks: e.target.checked })} />
				<Check label={t.plans.holds} hint={t.plans.holdsHint} checked={d.holds} onChange={(e) => set({ holds: e.target.checked })} />
			</Card>
			<Card title={t.form.keeps}>
				<KeepFields legend={t.plans.least} hint={t.plans.leastHint} value={d.least} wrong={(f) => wrong[`least.${f}`]} onChange={(least) => set({ least })} />
				<KeepFields legend={t.plans.most} hint={t.plans.mostHint} value={d.most} wrong={(f) => wrong[`most.${f}`]} onChange={(most) => set({ most })} />
			</Card>
			{children}
			<div className="buttons">
				<Button onClick={() => navigate('/plans')}>{t.common.cancel}</Button>
				<Button type="submit" look="primary" busy={busy}>
					{act}
				</Button>
			</div>
		</form>
	);
}

/** Which plan a tenant has, on the operator's page of it. */
export function TenantPlanCard() {
	const { control } = useApp();
	const { id, plan } = useArea();
	const plans = usePlans();
	const row = useLoad(`plan of ${id}`, async () => {
		const [v] = (await control.tenantPlan.get({ ref: { key: { case: 'of', value: { tenant: byId(id) } } }, select: { all: true, plan: { all: true } } }).then((v) => [v], (e) => (absent(e) ? [] : Promise.reject(e))));
		return { plan: v?.plan?.id.length ? uuid(v.plan.id) : '', overrides: v?.overrides, exempt: v?.exempt ?? false };
	});
	return (
		<Card title={t.plans.title}>
			{plan.data && (
				<>
					<p>
						<b>{plan.data.plan.length ? plan.data.planName : t.plans.noPlan}</b> <HowItStands usage={plan.data} />
					</p>
					<div className="stats meters">
						{measures(plan.data).map((m) => (
							<MeterOf key={m.key} of={m} />
						))}
					</div>
				</>
			)}
			<Read of={plans}>
				{({ items }) =>
					items.length === 0 ? (
						<p>
							{t.plans.emptyHint} <Link to="/plans/new">{t.plans.add}</Link>
						</p>
					) : (
						<Read of={row}>
							{(r) => (
								<Assign
									key={JSON.stringify([r.plan, r.exempt, quotaDraft(r.overrides, true)])}
									was={r}
									plans={items}
									onDone={() => {
										row.reload();
										plan.reload();
									}}
								/>
							)}
						</Read>
					)
				}
			</Read>
		</Card>
	);
}

const absent = (e: unknown) => failure(e).code === 'not_found';

function Assign({ was, plans, onDone }: { was: { plan: string; overrides?: Parameters<typeof quotaDraft>[0]; exempt: boolean }; plans: Plan[]; onDone: () => void }) {
	const { control } = useApp();
	const { id, name } = useArea();
	const [to, setTo] = useState(was.plan);
	const [own, setOwn] = useState(() => quotaDraft(was.overrides, true));
	const [exempt, setExempt] = useState(was.exempt);
	const [wrong, setWrong] = useState<PlanMistakes>({});
	const [asking, setAsking] = useState(false);
	const find = (of: string) => plans.find((p) => uuid(p.id) === of);
	const chosen = find(to);
	const assign = async () => {
		await control.tenantPlan.assign({ tenant: byId(id), plan: chosen && byId(to), overrides: toQuotas(own, true), exempt });
		say(t.common.saved);
		onDone();
	};
	const run = useAction(assign);
	return (
		<form
			className="narrow"
			noValidate
			onSubmit={(e) => {
				e.preventDefault();
				const m = quotaMistakes(own, true);
				setWrong(m);
				if (Object.keys(m).length) return;
				if (keepsLess(find(was.plan)?.retentionMax, chosen?.retentionMax)) setAsking(true);
				else run.run();
			}}
		>
			<SelectField label={t.plans.plan} value={to} onChange={(e) => setTo(e.target.value)}>
				<option value="">{t.plans.noPlan}</option>
				{plans.map((p) => (
					<option key={uuid(p.id)} value={uuid(p.id)}>
						{p.name || p.alias}
					</option>
				))}
			</SelectField>
			<Check label={t.plans.exemptAsk} hint={t.plans.exemptAskHint} checked={exempt} onChange={(e) => setExempt(e.target.checked)} />
			<details open={Object.values(was.overrides ?? {}).some((v) => typeof v === 'bigint')}>
				<summary>{t.plans.own}</summary>
				<div className="prose">
					<p className="hint">{t.plans.ownHint}</p>
					<QuotaFields value={own} of={quotaDraft(chosen?.quotas)} wrong={wrong} onChange={setOwn} />
				</div>
			</details>
			<Problem error={run.error} />
			<div>
				<Button type="submit" look="primary" busy={run.busy}>
					{t.plans.assign}
				</Button>
			</div>
			{asking && (
				<Confirm title={t.plans.keepsLess} act={t.plans.assign} word={name} onClose={() => setAsking(false)} does={assign}>
					<p>{t.plans.keepsLessHint}</p>
					<p>
						{t.plans.most}: {keptText(chosen?.retentionMax)}
					</p>
				</Confirm>
			)}
		</form>
	);
}
