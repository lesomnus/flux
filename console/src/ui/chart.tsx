import { type ReactNode, useId, useState } from 'react';
import { compact, dayName } from '../format.ts';
import { t } from '../i18n/index.ts';

export interface Bar {
	/** `YYYY-MM-DD` */
	day: string;
	value: number;
	/** Nothing is known of the day. */
	missing?: boolean;
}

// About as wide as it is shown, so that its text is about as large as said.
const W = 340;
const H = 130;
const left = 52;
const bottom = 20;
const top = 8;

/** A top for the axis that divides into round ticks. */
export function ceiling(max: number): number {
	if (max <= 4) return 4;
	const step = 10 ** Math.floor(Math.log10(max));
	for (const m of [1, 2, 4, 5, 10]) if (m * step >= max) return m * step;
	return 10 * step;
}

/** One number a day, as columns, with the same as a table for who cannot see them. */
export function Days({ title, bars, format = compact }: { title: string; bars: Bar[]; format?: (n: number) => string }) {
	const [at, setAt] = useState<number>();
	const [table, setTable] = useState(false);
	const id = useId();
	const max = ceiling(Math.max(0, ...bars.map((b) => b.value)));
	const slot = (W - left) / Math.max(1, bars.length);
	const wide = Math.max(1, Math.min(24, slot - 2));
	const tall = H - top - bottom;
	const y = (v: number) => top + tall * (1 - v / max);
	const pointed = at === undefined ? undefined : bars[at];
	const every = Math.max(1, Math.ceil(bars.length / 4));
	const total = bars.reduce((n, b) => n + b.value, 0);

	return (
		<figure className="chart" aria-labelledby={id}>
			<figcaption id={id}>
				<span>{title}</span>
				<button type="button" className="aslink" onClick={() => setTable(!table)}>
					{table ? t.usage.chart : t.usage.table}
				</button>
			</figcaption>
			{table ? (
				<div className="scroll low" role="region" aria-label={t.usage.asTable(title)} tabIndex={0}>
					<table>
						<thead>
							<tr>
								<th scope="col">{t.usage.day}</th>
								<th scope="col">{title}</th>
							</tr>
						</thead>
						<tbody>
							{bars.map((b) => (
								<tr key={b.day}>
									<td>{b.day}</td>
									<td>{b.missing ? t.common.unknown : format(b.value)}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			) : (
				<div className="plot">
					<svg
						viewBox={`0 0 ${W} ${H}`}
						role="img"
						aria-label={t.usage.summary(title, bars.length, format(Math.max(0, ...bars.map((b) => b.value))))}
						onPointerMove={(e) => {
							const box = e.currentTarget.getBoundingClientRect();
							const i = Math.floor((((e.clientX - box.left) / box.width) * W - left) / slot);
							setAt(i >= 0 && i < bars.length ? i : undefined);
						}}
						onPointerLeave={() => setAt(undefined)}
					>
						{[0, 0.5, 1].map((f) => (
							<g key={f}>
								<line className="grid" x1={left} x2={W} y1={y(max * f)} y2={y(max * f)} />
								<text x={left - 6} y={y(max * f) + 4} textAnchor="end">
									{format(max * f)}
								</text>
							</g>
						))}
						{at !== undefined && <rect className="band" x={left + at * slot} y={top} width={slot} height={tall} />}
						{bars.map((b, i) => (
							<g key={b.day}>
								{b.value > 0 && <path className="bar" d={column(left + i * slot + (slot - wide) / 2, y(b.value), wide, H - bottom - y(b.value))} />}
								{i % every === 0 && i <= bars.length - every / 2 && (
									<text x={left + i * slot + slot / 2} y={H - 4} textAnchor={i === 0 ? 'start' : 'middle'}>
										{dayName(b.day)}
									</text>
								)}
							</g>
						))}
					</svg>
					{total === 0 && <p className="none">{t.usage.nothing}</p>}
					{pointed && at !== undefined && (
						<div className="tip" style={{ left: `${((left + (at + 0.5) * slot) / W) * 100}%`, transform: `translateX(${at > bars.length / 2 ? '-100%' : '0'})` }}>
							<strong>{pointed.missing ? t.common.unknown : format(pointed.value)}</strong> {dayName(pointed.day)}
						</div>
					)}
				</div>
			)}
		</figure>
	);
}

/** A column, rounded at its end and square on the baseline. */
function column(x: number, y: number, w: number, h: number): string {
	const r = Math.min(4, w / 2, h);
	return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

export function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
	return (
		<div className="stat">
			<span className="label">{label}</span>
			<span className="value">{value}</span>
			{note && <span className="hint">{note}</span>}
		</div>
	);
}

/** A number against the most it should be, `share` of it; without one it is the number alone. */
export function Meter({ label, value, note, share, tone, badge }: { label: string; value: string; note: string; share?: number; tone: string; badge?: ReactNode }) {
	return (
		<div className="stat">
			<span className="label">
				{label} {badge}
			</span>
			<span className="value">{value}</span>
			{share !== undefined && (
				<div className={`meter ${tone}`} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.floor(share * 100))} aria-valuetext={`${value}, ${note}`}>
					<div style={{ width: `${Math.min(100, share * 100)}%` }} />
				</div>
			)}
			<span className="hint">{note}</span>
		</div>
	);
}
