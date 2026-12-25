import { locale, t } from './i18n/index.ts';

export function count(n: number): string {
	return n.toLocaleString(locale);
}

/** 1,284 / 12.9K / 4.2M, or 1.3만 */
export function compact(n: number): string {
	return n < 10_000 ? count(n) : new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(n);
}

export function size(bytes: number): string {
	const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
	let i = 0;
	let v = bytes;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return `${v.toLocaleString(locale, { maximumFractionDigits: i === 0 || v >= 100 ? 0 : 1 })} ${units[i]}`;
}

const spans = [
	[86_400, 'day'],
	[3600, 'hour'],
	[60, 'minute'],
	[1, 'second'],
] as const;

export function duration(seconds: number): string {
	const [n, unit] = spans.find(([n]) => seconds >= n) ?? [1, 'second'];
	return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long', maximumFractionDigits: 1 }).format(seconds / n);
}

export function ago(at: Date, now = new Date()): string {
	const s = Math.round((at.getTime() - now.getTime()) / 1000);
	if (Math.abs(s) < 45) return s <= 0 ? t.time.now : t.time.soon;
	const [n, unit] = spans.find(([n, unit]) => Math.abs(s) >= n && unit !== 'second') ?? [60, 'minute'];
	return new Intl.RelativeTimeFormat(locale).format(Math.sign(s) * Math.max(1, Math.round(Math.abs(s) / n)), unit);
}

export function when(at: Date): string {
	return at.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
}

/** Of a day of UTC, `YYYY-MM-DD`; or of a moment in a zone, with its year. */
export function dayName(day: string | Date, zone = 'UTC'): string {
	if (typeof day === 'string') return new Date(`${day}T00:00:00Z`).toLocaleDateString(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' });
	try {
		return day.toLocaleDateString(locale, { dateStyle: 'medium', timeZone: zone || 'UTC' });
	} catch {
		return day.toLocaleDateString(locale, { dateStyle: 'medium' }); // no such zone here
	}
}

/** The short name of a day of the week, 0 is Monday. */
export function weekday(n: number): string {
	return new Date(Date.UTC(2024, 0, 1 + n)).toLocaleDateString(locale, { weekday: 'short', timeZone: 'UTC' });
}

/** A part of a whole, as a percentage. */
export function percent(part: number, whole: number): string {
	return (whole > 0 ? part / whole : 0).toLocaleString(locale, { style: 'percent', maximumFractionDigits: 1 });
}

/** An amount in the minor unit of a currency. */
export function money(minor: number, currency: string): string {
	try {
		const f = new Intl.NumberFormat(locale, { style: 'currency', currency });
		return f.format(minor / 10 ** (f.resolvedOptions().maximumFractionDigits ?? 0));
	} catch {
		return `${count(minor)} ${currency}`.trim();
	}
}

export function short(id: string): string {
	return id.length > 14 ? `${id.slice(0, 13)}…` : id;
}
