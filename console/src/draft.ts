import type { MessageInitShape } from '@bufbuild/protobuf';
import { Anonymity, type Board, Preset, Who } from '../gen/app/board_pb.js';
import type { BoardUpdateRequestSchema } from '../gen/app/board_svc_pb.js';

export const ageUnits = { days: 86_400, hours: 3600, minutes: 60, seconds: 1 } as const;
export const byteUnits = { GiB: 2 ** 30, MiB: 2 ** 20, KiB: 1024, bytes: 1 } as const;

/** A board as its form holds it: numbers are what was typed, and empty is no bound. */
export interface Draft {
	alias: string;
	name: string;
	desc: string;
	preset: Preset;
	anonymity: Anonymity;
	publicRead: boolean;
	write: Who;
	react: Who;
	origins: string;
	age: string;
	ageUnit: keyof typeof ageUnits;
	events: string;
	bytes: string;
	bytesUnit: keyof typeof byteUnits;
	typing: boolean;
	presence: boolean;
}

export function newDraft(): Draft {
	return {
		alias: '',
		name: '',
		desc: '',
		preset: Preset.COMMENTS,
		anonymity: Anonymity.BOARD,
		publicRead: false,
		write: Who.ANYONE,
		react: Who.ANYONE,
		origins: '',
		age: '',
		ageUnit: 'days',
		events: '',
		bytes: '',
		bytesUnit: 'MiB',
		typing: false,
		presence: false,
	};
}

export function draftOf(b: Board): Draft {
	const [age, ageUnit] = inUnits(b.retention?.maxAgeSeconds ?? 0, ageUnits, 'days');
	const [bytes, bytesUnit] = inUnits(Number(b.retention?.maxBytes ?? 0n), byteUnits, 'MiB');
	return {
		alias: b.alias,
		name: b.name,
		desc: b.desc,
		preset: b.preset,
		anonymity: b.anonymity,
		publicRead: b.publicRead,
		write: b.write,
		react: b.react,
		origins: b.origins?.items.join('\n') ?? '',
		age,
		ageUnit,
		events: b.retention?.maxEvents ? String(b.retention.maxEvents) : '',
		bytes,
		bytesUnit,
		typing: b.features?.typing ?? false,
		presence: b.features?.presence ?? false,
	};
}

/** The number in the largest unit that leaves nothing over. */
function inUnits<U extends string>(n: number, units: Record<U, number>, none: U): [string, U] {
	if (!n) return ['', none];
	for (const [unit, of] of Object.entries(units) as [U, number][]) if (n % of === 0) return [String(n / of), unit];
	return [String(n), none];
}

export type Mistakes = Partial<Record<keyof Draft, string>>;

const uint32 = 2 ** 32 - 1;

export function mistakes(d: Draft): Mistakes {
	const m: Mistakes = {};
	if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(d.alias)) m.alias = 'Small letters, digits, - and _, beginning with a letter or a digit; 63 at most.';
	const bound = (field: 'age' | 'events' | 'bytes', unit: number, max: number) => {
		const v = d[field].trim();
		if (!v) return;
		if (!/^\d+$/.test(v) || Number(v) === 0) m[field] = 'A whole number above 0, or nothing for no bound.';
		else if (Number(v) * unit > max) m[field] = 'More than can be kept here. Leave it empty for no bound.';
	};
	bound('age', ageUnits[d.ageUnit], uint32);
	bound('events', 1, uint32);
	bound('bytes', byteUnits[d.bytesUnit], Number.MAX_SAFE_INTEGER);
	const bad = origins(d).find((o) => !/^https?:\/\/[^/?#\s]+$/i.test(o));
	if (bad) m.origins = `“${bad}” is no origin. It is https://, a host, and a port if it has one, with nothing after.`;
	else if (origins(d).length > 100) m.origins = '100 at most.';
	return m;
}

function origins(d: Draft): string[] {
	return d.origins
		.split(/[\s,]+/)
		.map((v) => v.replace(/\/$/, ''))
		.filter(Boolean);
}

const n = (v: string) => Number(v.trim() || 0);
const retention = (d: Draft) => ({ maxAgeSeconds: n(d.age) * ageUnits[d.ageUnit], maxEvents: n(d.events), maxBytes: BigInt(n(d.bytes) * byteUnits[d.bytesUnit]) });
const features = (d: Draft) => ({ typing: d.typing, presence: d.presence });

export function toAdd(d: Draft) {
	const { alias, name, desc, preset, anonymity, publicRead, write, react } = d;
	return { alias, name, desc, preset, anonymity, publicRead, write, react, origins: { items: origins(d) }, retention: retention(d), features: features(d) };
}

/** What of a board the draft changes; undefined when that is nothing. */
export function toUpdate(from: Board, d: Draft): MessageInitShape<typeof BoardUpdateRequestSchema> | undefined {
	const was = draftOf(from);
	const v: Record<string, unknown> = {};
	for (const k of ['alias', 'name', 'desc', 'preset', 'anonymity', 'publicRead', 'write', 'react'] as const) if (d[k] !== was[k]) v[k] = d[k];
	const same = (a: unknown, b: unknown) => JSON.stringify(a, (_, x) => (typeof x === 'bigint' ? String(x) : x)) === JSON.stringify(b, (_, x) => (typeof x === 'bigint' ? String(x) : x));
	if (!same(origins(d), origins(was))) v.origins = { items: origins(d) };
	if (!same(retention(d), retention(was))) v.retention = retention(d);
	if (!same(features(d), features(was))) v.features = { ...from.features, ...features(d) }; // Replaced whole: one this form does not know stays.
	if (!Object.keys(v).length) return undefined;
	return { ...v, ref: { key: { case: 'id', value: from.id } }, dateUpdated: from.dateUpdated };
}
