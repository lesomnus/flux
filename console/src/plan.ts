// A plan as its form holds it, and what a tenant uses of one.

import { isFieldSet } from '@bufbuild/protobuf';
import type { Retention } from '../gen/app/board_pb.js';
import { type Plan, type Quotas, QuotasSchema, Standing } from '../gen/app/plan_pb.js';
import type { TenantUsage, UsageExportResponse, UsedOf } from '../gen/app/usage_pb.js';
import { uuid } from './api/ids.ts';
import { ageUnits, byteUnits, inUnits } from './draft.ts';
import { count, size } from './format.ts';
import { t } from './i18n/index.ts';

export type Bytes = { n: string; unit: keyof typeof byteUnits };

/** Numbers are what was typed. Empty is no quota in a plan, and the plan's in a tenant's own. */
export interface QuotaDraft {
	events: string;
	stored: Bytes;
	files: Bytes;
	boards: string;
}

export interface KeepDraft {
	age: string;
	ageUnit: keyof typeof ageUnits;
	events: string;
	bytes: Bytes;
}

export interface PlanDraft {
	alias: string;
	name: string;
	desc: string;
	quotas: QuotaDraft;
	files: boolean;
	search: boolean;
	webhooks: boolean;
	holds: boolean;
	least: KeepDraft;
	most: KeepDraft;
	enforce: boolean;
	grace: string;
	initial: boolean;
}

const bytesOf = (v: number, zero = ''): Bytes => {
	const [n, unit] = inUnits(v, byteUnits, 'GiB');
	return { n: n || zero, unit };
};

export function quotaDraft(q?: Quotas, own = false): QuotaDraft {
	// Of a tenant's own, 0 is said: it is no quota where the plan has one.
	const zero = (field: keyof typeof QuotasSchema.field) => (own && q && isFieldSet(q, QuotasSchema.field[field]) ? '0' : '');
	return {
		events: q?.monthEvents ? String(q.monthEvents) : zero('monthEvents'),
		stored: bytesOf(Number(q?.storedBytes ?? 0n), zero('storedBytes')),
		files: bytesOf(Number(q?.fileBytes ?? 0n), zero('fileBytes')),
		boards: q?.boards ? String(q.boards) : zero('boards'),
	};
}

export function keepDraft(r?: Retention): KeepDraft {
	const [age, ageUnit] = inUnits(r?.maxAgeSeconds ?? 0, ageUnits, 'days');
	const [n, unit] = inUnits(Number(r?.maxBytes ?? 0n), byteUnits, 'MiB');
	return { age, ageUnit, events: r?.maxEvents ? String(r.maxEvents) : '', bytes: { n, unit } };
}

export function planDraft(p?: Plan): PlanDraft {
	const f = p?.features;
	return {
		alias: p?.alias ?? '',
		name: p?.name ?? '',
		desc: p?.desc ?? '',
		quotas: quotaDraft(p?.quotas),
		files: f?.files ?? !p,
		search: f?.search ?? !p,
		webhooks: f?.webhooks ?? !p,
		holds: f?.holds ?? !p,
		least: keepDraft(p?.retentionDefault),
		most: keepDraft(p?.retentionMax),
		enforce: p?.enforce ?? false,
		grace: String(p?.gracePercent || 150),
		initial: p?.initial ?? false,
	};
}

export type PlanMistakes = Partial<Record<'alias' | 'events' | 'stored' | 'files' | 'boards' | 'grace' | `${'least' | 'most'}.${'age' | 'events' | 'bytes'}`, string>>;

const uint32 = 2 ** 32 - 1;

function number(v: string, unit: number, max: number, zero: boolean): string | undefined {
	if (!v.trim()) return undefined;
	if (!/^\d+$/.test(v.trim()) || (!zero && Number(v) === 0)) return zero ? t.plans.badOwn : t.form.badNumber;
	return Number(v) * unit > max ? t.form.tooMuch : undefined;
}

export function quotaMistakes(q: QuotaDraft, own = false): PlanMistakes {
	const most = Number.MAX_SAFE_INTEGER;
	return said({
		events: number(q.events, 1, most, own),
		stored: number(q.stored.n, byteUnits[q.stored.unit], most, own),
		files: number(q.files.n, byteUnits[q.files.unit], most, own),
		boards: number(q.boards, 1, most, own),
	});
}

export function planMistakes(d: PlanDraft): PlanMistakes {
	const keep = (k: 'least' | 'most'): PlanMistakes => ({
		[`${k}.age`]: number(d[k].age, ageUnits[d[k].ageUnit], uint32, false),
		[`${k}.events`]: number(d[k].events, 1, uint32, false),
		[`${k}.bytes`]: number(d[k].bytes.n, byteUnits[d[k].bytes.unit], Number.MAX_SAFE_INTEGER, false),
	});
	return said({
		alias: /^[a-z0-9][a-z0-9_-]{0,62}$/.test(d.alias) ? undefined : t.form.badAlias,
		...quotaMistakes(d.quotas),
		...keep('least'),
		...keep('most'),
		grace: /^\d+$/.test(d.grace.trim()) && Number(d.grace) >= 100 && Number(d.grace) <= 10_000 ? undefined : t.plans.badGrace,
	});
}

const said = (m: PlanMistakes): PlanMistakes => Object.fromEntries(Object.entries(m).filter(([, v]) => v));

const whole = (v: string, unit = 1) => Number(v.trim() || 0) * unit;

/** Of a plan, where empty is 0; or of a tenant alone, where empty is not said. */
export function toQuotas(q: QuotaDraft, own = false) {
	const of = (v: string, unit = 1) => (own && !v.trim() ? undefined : BigInt(whole(v, unit)));
	return { monthEvents: of(q.events), storedBytes: of(q.stored.n, byteUnits[q.stored.unit]), fileBytes: of(q.files.n, byteUnits[q.files.unit]), boards: of(q.boards) };
}

const toKeep = (k: KeepDraft) => ({ maxAgeSeconds: whole(k.age, ageUnits[k.ageUnit]), maxEvents: whole(k.events), maxBytes: BigInt(whole(k.bytes.n, byteUnits[k.bytes.unit])) });

export function toPlan(d: PlanDraft) {
	return {
		alias: d.alias,
		name: d.name.trim(),
		desc: d.desc.trim(),
		quotas: toQuotas(d.quotas),
		features: { files: d.files, search: d.search, webhooks: d.webhooks, holds: d.holds },
		retentionDefault: toKeep(d.least),
		retentionMax: toKeep(d.most),
		enforce: d.enforce,
		gracePercent: whole(d.grace),
		initial: d.initial,
	};
}

type Kept = Pick<Retention, 'maxAgeSeconds' | 'maxEvents' | 'maxBytes'>;

/** Whether boards may keep less than before, which deletes. */
export function keepsLess(was: Kept | undefined, now: Kept | undefined): boolean {
	const bounds = (r?: Kept) => [r?.maxAgeSeconds, r?.maxEvents, Number(r?.maxBytes ?? 0)].map((n) => n || Number.POSITIVE_INFINITY);
	const before = bounds(was);
	return bounds(now).some((n, i) => n < (before[i] ?? 0));
}

export interface Measure {
	key: 'events' | 'stored' | 'files' | 'boards';
	label: string;
	used: number;
	/** 0 is none. */
	quota: number;
	standing: Standing;
	text: (n: number) => string;
}

export function measures(u: TenantUsage): Measure[] {
	const of = (key: Measure['key'], label: string, v: UsedOf | undefined, text: Measure['text']): Measure => ({ key, label, used: Number(v?.used ?? 0), quota: Number(v?.quota ?? 0), standing: v?.standing ?? Standing.OK, text });
	return [
		of('events', t.plans.monthEvents, u.monthEvents, count),
		of('stored', t.plans.storedBytes, u.storedBytes, size),
		of('files', t.plans.fileBytes, u.fileBytes, size),
		of('boards', t.nav.boards, u.boards, count),
	];
}

/** In percent, rounded down so that 100 is all of it. */
export const share = (m: Pick<Measure, 'used' | 'quota'>) => (m.quota ? Math.floor((m.used / m.quota) * 100) : 0);

/** One line for each tenant, for a spreadsheet or a program that bills. */
export function csvOf(v: UsageExportResponse): string {
	// A name that begins like a formula is one to a spreadsheet, and customers choose theirs.
	const cell = (s: string) => {
		const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
		return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
	};
	const rows = v.rows.map((r) => [v.month, uuid(r.tenant), r.tenantAlias, r.tenantName, r.planAlias, r.events, r.bytes, r.storedBytesPeak, r.fileBytesPeak, r.boardsPeak, r.daysSampled].map((c) => cell(String(c))));
	return `${[['month', 'tenant', 'alias', 'name', 'plan', 'events', 'bytes', 'stored_bytes_peak', 'file_bytes_peak', 'boards_peak', 'days_sampled'], ...rows].map((r) => r.join(',')).join('\r\n')}\r\n`;
}
