// The control plane's own trail: what was done to boards, keys and the tenant.

import { BoardSchema } from '../../gen/app/board_pb.js';
import { type Audit, byId, dateOf, everything } from '../api/control.ts';
import { bytes, uuid } from '../api/ids.ts';
import { useApp, useArea } from '../context.tsx';
import { short } from '../format.ts';
import { t } from '../i18n/index.ts';
import { useLoad, usePages } from '../load.ts';
import { useSearch } from '../router.tsx';
import { useStaff } from '../staff.ts';
import { Card, Empty, Link, Loading, More, Problem, SelectField, Table, Time, Title } from '../ui/index.tsx';

// The domains of control/ts/gen/domains.ts, which cannot be imported without payday.
const domains = { tenant: 1, boards: 7, keys: 8, secret: 9, grants: 11 };
const shown = { '': Object.values(domains), boards: [domains.boards], keys: [domains.keys], tenant: [domains.tenant, domains.secret], plan: [domains.grants] };
type Shown = keyof typeof shown;

const nobody = '00000000-0000-0000-0000-000000000000';

/** The settings of a board that a change set, by the numbers of its fields. */
export function settingsOf(fields: number[]): string[] {
	const names: Record<string, () => string> = {
		alias: () => t.common.alias,
		name: () => t.common.name,
		desc: () => t.form.desc,
		preset: () => t.common.kind,
		anonymity: () => t.boards.visitors,
		publicRead: () => t.form.publicRead,
		write: () => t.boards.mayWrite,
		react: () => t.boards.mayReact,
		pin: () => t.boards.mayPin,
		userIds: () => t.form.userIds,
		presenceList: () => t.boards.presenceList,
		origins: () => t.boards.sites,
		retention: () => t.boards.keeps,
		features: () => t.boards.features,
		limits: () => t.boards.rates,
		moderation: () => t.boards.moderation,
		files: () => t.form.files,
		notifications: () => t.form.notifications,
	};
	return BoardSchema.fields.filter((f) => fields.includes(f.number) && names[f.localName]).map((f) => (names[f.localName] as () => string)());
}

export function Changes() {
	const { control, can } = useApp();
	const { id, base, boards, boardName, gone } = useArea();
	const staff = useStaff();
	const [q, setQ] = useSearch();
	const show = q.get('show') ?? '';
	const what = (Object.hasOwn(shown, show) ? show : '') as Shown;
	const list = usePages(`changes ${id} ${what}`, async (cursor) => {
		const tenantId = bytes(id);
		const v = await control.audit.list({ filters: shown[what].map((domain) => ({ tenantId, domain })), size: 50, after: cursor });
		return { items: v.items, next: v.next || undefined };
	});
	const keys = useLoad(`key names ${id}`, async () => (can.seeKeys ? (await everything((after) => control.key.list({ filters: [{ tenant: byId(id) }], size: 100, after }))).items : []));

	const who = (a: Audit) => {
		const by = uuid(a.actorId);
		return by === nobody ? t.changes.system : staff(`${uuid(a.actorTenantId) === id ? 'staff' : 'operator'}/${by}`);
	};
	const target = (a: Audit) => {
		const of = uuid(a.objectId);
		if (a.domain === domains.boards) {
			if (!boards.data) return short(of);
			return gone(of) ? <span title={of}>{boardName(of)}</span> : <Link to={`${base}/boards/${of}`}>{boardName(of)}</Link>;
		}
		if (a.domain === domains.keys) {
			const key = keys.data?.find((k) => uuid(k.id) === of);
			return <span title={of}>{key ? key.name || t.keys.unnamed : keys.data && can.seeKeys ? t.keys.deleted(short(of)) : short(of)}</span>;
		}
		// The trail names the row of a grant and not what is granted.
		if (a.domain === domains.grants) return can.seeBilling ? <Link to={`${base}/billing`}>{t.changes.plan}</Link> : t.changes.plan;
		return t.operator.tenant;
	};
	return (
		<>
			<Title sub={t.changes.sub}>{t.changes.title}</Title>
			<Card
				flush
				tools={
					<div className="filters">
						<SelectField label={t.changes.what} value={what} onChange={(e) => setQ({ show: e.target.value })}>
							<option value="">{t.common.all}</option>
							<option value="boards">{t.changes.boards}</option>
							<option value="keys">{t.changes.keys}</option>
							<option value="tenant">{t.changes.tenant}</option>
							<option value="plan">{t.changes.plan}</option>
						</SelectField>
					</div>
				}
			>
				<Problem error={list.error} retry={list.reload} />
				{!list.items && !list.error && <Loading />}
				{list.items?.length === 0 && <Empty title={t.changes.empty} />}
				{list.items && list.items.length > 0 && (
					<Table label={t.changes.title} head={[t.common.when, t.common.by, t.common.what, t.changes.target, t.changes.settings]}>
						{list.items.map((a) => {
							const action = a.action.replace(/^\/flux\./, '');
							return (
								<tr key={uuid(a.id)}>
									<td className="num">
										<Time at={dateOf(a.dateCreated)} />
									</td>
									<td className="name">{who(a)}</td>
									<td className="num">{t.changes.actions[action] ?? action}</td>
									<td className="name">{target(a)}</td>
									<td className="name">
										{action === 'BoardService/Update' && settingsOf(a.fields).join(', ')}
										{a.reason && <div className="hint">{a.reason}</div>}
									</td>
								</tr>
							);
						})}
					</Table>
				)}
				<More of={list} />
			</Card>
			<p className="hint">{t.changes.kept}</p>
		</>
	);
}
