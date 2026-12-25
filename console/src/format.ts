export function count(n: number): string {
	return n.toLocaleString('en-US');
}

/** 1,284 / 12.9K / 4.2M */
export function compact(n: number): string {
	return n < 10_000 ? count(n) : new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
}

export function size(bytes: number): string {
	const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
	let i = 0;
	let v = bytes;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return `${i === 0 || v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')} ${units[i]}`;
}

const spans: [number, string][] = [
	[86_400, 'day'],
	[3600, 'hour'],
	[60, 'minute'],
	[1, 'second'],
];

export function duration(seconds: number): string {
	for (const [n, unit] of spans) {
		if (seconds >= n) {
			const v = Math.round((seconds / n) * 10) / 10;
			return `${v} ${unit}${v === 1 ? '' : 's'}`;
		}
	}
	return '0 seconds';
}

export function ago(at: Date, now = new Date()): string {
	const s = Math.round((now.getTime() - at.getTime()) / 1000);
	if (Math.abs(s) < 45) return s >= 0 ? 'just now' : 'in a moment';
	const [n, unit] = spans.find(([n]) => Math.abs(s) >= n) ?? [60, 'minute'];
	const v = Math.max(1, Math.round(Math.abs(s) / n));
	const text = `${v} ${unit}${v === 1 ? '' : 's'}`;
	return s >= 0 ? `${text} ago` : `in ${text}`;
}

export function when(at: Date): string {
	return at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function short(id: string): string {
	return id.length > 14 ? `${id.slice(0, 13)}…` : id;
}
