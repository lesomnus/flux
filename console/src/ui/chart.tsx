import { type PointerEvent, type ReactNode, useId, useState } from 'react';
import { compact, dayName, weekday } from '../format.ts';
import { t } from '../i18n/index.ts';

export interface Bar {
	/** `YYYY-MM-DD` */
	day: string;
	value: number;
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

/** A chart under its title, and the same numbers as a table for who cannot see it. */
function Chart({ title, legend, head, rows, children }: { title: string; legend?: ReactNode; head: string[]; rows: () => string[][]; children: ReactNode }) {
	const [table, setTable] = useState(false);
	const id = useId();
	return (
		<figure className="chart" aria-labelledby={id}>
			<figcaption>
				<span id={id}>{title}</span>
				<button type="button" className="aslink" onClick={() => setTable(!table)}>
					{table ? t.usage.chart : t.usage.table}
				</button>
			</figcaption>
			{table ? (
				<div className="scroll low" role="region" aria-label={t.usage.asTable(title)} tabIndex={0}>
					<table>
						<thead>
							<tr>
								{head.map((h, i) => (
									<th key={i} scope="col">
										{h}
									</th>
								))}
							</tr>
						</thead>
						<tbody>
							{rows().map(([first, ...rest]) => (
								<tr key={first}>
									<th scope="row">{first}</th>
									{rest.map((v, i) => (
										<td key={i}>{v}</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			) : (
				<>
					{legend}
					<div className="plot">{children}</div>
				</>
			)}
		</figure>
	);
}

/** What charts by day share: the axes, and which day the pointer is on. */
function useDays(days: string[], highest: number, format: (n: number) => string) {
	const [at, setAt] = useState<number>();
	const max = ceiling(highest);
	const slot = (W - left) / Math.max(1, days.length);
	const tall = H - top - bottom;
	const y = (v: number) => top + tall * (1 - v / max);
	const every = Math.max(1, Math.ceil(days.length / 4));
	return {
		y,
		slot,
		at: at !== undefined && at < days.length ? at : undefined,
		pointer: {
			onPointerMove: (e: PointerEvent<SVGSVGElement>) => {
				const box = e.currentTarget.getBoundingClientRect();
				const i = Math.floor((((e.clientX - box.left) / box.width) * W - left) / slot);
				setAt(i >= 0 && i < days.length ? i : undefined);
			},
			onPointerLeave: () => setAt(undefined),
		},
		axes: (
			<>
				{[0, 0.5, 1].map((f) => (
					<g key={f}>
						<line className="grid" x1={left} x2={W} y1={y(max * f)} y2={y(max * f)} />
						<text x={left - 6} y={y(max * f) + 4} textAnchor="end">
							{format(max * f)}
						</text>
					</g>
				))}
				{days.map(
					(day, i) =>
						i % every === 0 &&
						// Where days are narrow each label starts at its day, so that all are as far apart.
						i <= days.length - every / 2 && (
							<text key={day} x={left + i * slot + slot / 2} y={H - 4} textAnchor={slot < 30 ? 'start' : 'middle'}>
								{dayName(day)}
							</text>
						),
				)}
			</>
		),
	};
}

/** What is said of the day under the pointer. */
function Tip({ at, slot, of, children }: { at: number; slot: number; of: number; children: ReactNode }) {
	return (
		<div className="tip" style={{ left: `${((left + (at + 0.5) * slot) / W) * 100}%`, transform: `translateX(${at > of / 2 ? '-100%' : '0'})` }}>
			{children}
		</div>
	);
}

/** One number a day, as columns. */
export function Days({ title, bars, format = compact }: { title: string; bars: Bar[]; format?: (n: number) => string }) {
	const highest = Math.max(0, ...bars.map((b) => b.value));
	const { y, slot, at, pointer, axes } = useDays(
		bars.map((b) => b.day),
		highest,
		format,
	);
	const wide = Math.max(1, Math.min(24, slot - 2));
	const pointed = at === undefined ? undefined : bars[at];
	return (
		<Chart title={title} head={[t.usage.day, title]} rows={() => bars.map((b) => [b.day, format(b.value)])}>
			<svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t.usage.summary(title, bars.length, format(highest))} {...pointer}>
				{at !== undefined && <rect className="band" x={left + at * slot} y={top} width={slot} height={H - top - bottom} />}
				{axes}
				{bars.map((b, i) => b.value > 0 && <path key={b.day} className="bar" d={column(left + i * slot + (slot - wide) / 2, y(b.value), wide, H - bottom - y(b.value))} />)}
			</svg>
			{highest === 0 && <p className="none">{t.usage.nothing}</p>}
			{pointed && at !== undefined && (
				<Tip at={at} slot={slot} of={bars.length}>
					<strong>{format(pointed.value)}</strong> {dayName(pointed.day)}
				</Tip>
			)}
		</Chart>
	);
}

export interface Line {
	name: string;
	values: number[];
}

/** Two numbers a day of the same kind, as lines on one axis. */
export function Lines({ title, days, lines, format = compact }: { title: string; days: string[]; lines: [Line, Line]; format?: (n: number) => string }) {
	const highest = Math.max(0, ...lines.flatMap((l) => l.values));
	const { y, slot, at, pointer, axes } = useDays(days, highest, format);
	const x = (i: number) => left + (i + 0.5) * slot;
	return (
		<Chart
			title={title}
			head={[t.usage.day, ...lines.map((l) => l.name)]}
			rows={() => days.map((d, i) => [d, ...lines.map((l) => format(l.values[i] ?? 0))])}
			legend={
				<ul className="legend">
					{lines.map((l, i) => (
						<li key={l.name} className={`of${i}`}>
							{l.name}
						</li>
					))}
				</ul>
			}
		>
			<svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t.usage.summary(title, days.length, format(highest))} {...pointer}>
				{axes}
				{at !== undefined && <line className="cross" x1={x(at)} x2={x(at)} y1={top} y2={H - bottom} />}
				{highest > 0 &&
					lines.map((l, i) => (
						<g key={l.name} className={`of${i}`}>
							<polyline className="line" points={l.values.map((v, j) => `${x(j).toFixed(1)},${y(v).toFixed(1)}`).join(' ')} />
							{at !== undefined && <circle className="dot" cx={x(at)} cy={y(l.values[at] ?? 0)} r={4} />}
						</g>
					))}
			</svg>
			{highest === 0 && <p className="none">{t.usage.nothing}</p>}
			{at !== undefined && (
				<Tip at={at} slot={slot} of={days.length}>
					{dayName(days[at] ?? '')}
					{lines.map((l, i) => (
						<div key={l.name} className={`key of${i}`}>
							<strong>{format(l.values[at] ?? 0)}</strong> {l.name}
						</div>
					))}
				</Tip>
			)}
		</Chart>
	);
}

/** Which of the 5 steps of the scale a number has; 0 is for none at all. */
export const stepOf = (v: number, most: number) => (v <= 0 ? 0 : Math.min(5, Math.ceil((v / most) * 5)));

/** A number for each hour of a week, as a grid of darker and lighter cells. */
export function Week({ title, hours }: { title: string; hours: readonly (readonly number[])[] }) {
	const [on, setOn] = useState<[number, number]>();
	const most = Math.max(0, ...hours.flat());
	const names = hours.map((_, i) => weekday(i));
	const [cell, tall, edge] = [27, 22, 44];
	const wide = edge + 24 * cell;
	const high = 7 * tall + 18;
	const value = on && (hours[on[0]]?.[on[1]] ?? 0);
	return (
		<Chart
			title={title}
			head={[t.analytics.hour, ...names]}
			rows={() => Array.from({ length: 24 }, (_, h) => [hour(h), ...hours.map((d) => compact(d[h] ?? 0))])}
			legend={
				<div className="scale">
					<span>{t.analytics.fewer}</span>
					{[0, 1, 2, 3, 4, 5].map((i) => (
						<i key={i} className={`heat${i}`} />
					))}
					<span>{t.analytics.most(compact(most))}</span>
				</div>
			}
		>
			{/* On a phone it is wider than the page, and scrolls by itself. */}
			<div className="week" role="group" aria-label={title} tabIndex={0}>
				<svg
					viewBox={`0 0 ${wide} ${high}`}
					role="img"
					aria-label={t.analytics.weekSummary(compact(most))}
					onPointerMove={(e) => {
						const box = e.currentTarget.getBoundingClientRect();
						const h = Math.floor((((e.clientX - box.left) / box.width) * wide - edge) / cell);
						const d = Math.floor((((e.clientY - box.top) / box.height) * high) / tall);
						setOn(h >= 0 && h < 24 && d >= 0 && d < 7 ? [d, h] : undefined);
					}}
					onPointerLeave={() => setOn(undefined)}
				>
					{hours.map((day, d) => (
						<g key={d}>
							<text x={edge - 8} y={d * tall + 15} textAnchor="end">
								{names[d]}
							</text>
							{day.map((v, h) => (
								<rect key={h} className={`heat${stepOf(v, most)} ${on?.[0] === d && on[1] === h ? 'on' : ''}`} x={edge + h * cell + 1} y={d * tall + 1} width={cell - 2} height={tall - 2} rx={3} />
							))}
						</g>
					))}
					{[0, 6, 12, 18].map((h) => (
						<text key={h} x={edge + h * cell + 1} y={high - 3}>
							{hour(h)}
						</text>
					))}
				</svg>
			</div>
			{on && (
				<div className="tip" style={{ left: `${((edge + (on[1] + 0.5) * cell) / wide) * 100}%`, transform: `translateX(${on[1] > 11 ? '-100%' : '0'})` }}>
					<strong>{compact(value ?? 0)}</strong> {names[on[0]]} {hour(on[1])}
				</div>
			)}
		</Chart>
	);
}

const hour = (h: number) => `${String(h).padStart(2, '0')}:00`;

/** Numbers beside each other, as bars from one side with a common scale. */
export function Bars({ label, bars, most }: { label: string; bars: { name: string; value: number; note?: string }[]; most: number }) {
	return (
		<table className="bars" aria-label={label}>
			<tbody>
				{bars.map((b) => (
					<tr key={b.name}>
						<th scope="row">{b.name}</th>
						<td className="run" aria-hidden="true">
							{b.value > 0 && <div style={{ width: `${(b.value / most) * 100}%` }} />}
						</td>
						<td className="num">
							{compact(b.value)}
							{b.note && <span className="hint"> {b.note}</span>}
						</td>
					</tr>
				))}
			</tbody>
		</table>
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
			<span className="label">{label}</span>
			<span className="value">
				{value} {badge}
			</span>
			{share !== undefined && (
				<div className={`meter ${tone}`} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.floor(share * 100))} aria-valuetext={`${value}, ${note}`}>
					<div style={{ width: `${Math.min(100, share * 100)}%` }} />
				</div>
			)}
			<span className="hint">{note}</span>
		</div>
	);
}
