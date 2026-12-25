import { type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { type Failure, failure } from '../api/failure.ts';
import { ago, short, when } from '../format.ts';
import { Link, usePath } from '../router.tsx';

export { Link };

// Buttons

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
	look?: 'plain' | 'primary' | 'danger' | 'quiet';
	small?: boolean;
	busy?: boolean;
}

export function Button({ look = 'plain', small, busy, className = '', type = 'button', disabled, ...rest }: ButtonProps) {
	return <button {...rest} type={type} disabled={disabled || busy} aria-busy={busy || undefined} className={`button ${look} ${small ? 'small' : ''} ${className}`} />;
}

export function LinkButton({ to, look = 'plain', children }: { to: string; look?: ButtonProps['look']; children: ReactNode }) {
	return (
		<Link to={to} className={`button ${look}`}>
			{children}
		</Link>
	);
}

// Forms

interface FieldProps {
	label: ReactNode;
	hint?: ReactNode;
	error?: string;
	children: (props: { id: string; 'aria-describedby'?: string; 'aria-invalid'?: boolean }) => ReactNode;
}

export function Field({ label, hint, error, children }: FieldProps) {
	const id = useId();
	const about = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ');
	return (
		<div className="field">
			<label htmlFor={id}>{label}</label>
			{children({ id, 'aria-describedby': about || undefined, 'aria-invalid': error ? true : undefined })}
			{hint && (
				<p className="hint" id={`${id}-hint`}>
					{hint}
				</p>
			)}
			{error && (
				<p className="wrong" id={`${id}-error`}>
					{error}
				</p>
			)}
		</div>
	);
}

type Labelled = { label: ReactNode; hint?: ReactNode; error?: string };

export function TextField({ label, hint, error, ...rest }: Labelled & InputHTMLAttributes<HTMLInputElement>) {
	return (
		<Field label={label} hint={hint} error={error}>
			{(p) => <input type="text" autoComplete="off" {...rest} {...p} />}
		</Field>
	);
}

export function TextArea({ label, hint, error, ...rest }: Labelled & TextareaHTMLAttributes<HTMLTextAreaElement>) {
	return (
		<Field label={label} hint={hint} error={error}>
			{(p) => <textarea rows={4} spellCheck={false} {...rest} {...p} />}
		</Field>
	);
}

export function SelectField({ label, hint, error, children, ...rest }: Labelled & SelectHTMLAttributes<HTMLSelectElement>) {
	return (
		<Field label={label} hint={hint} error={error}>
			{(p) => (
				<select {...rest} {...p}>
					{children}
				</select>
			)}
		</Field>
	);
}

export function Check({ label, hint, ...rest }: Labelled & InputHTMLAttributes<HTMLInputElement>) {
	const id = useId();
	return (
		<div className="choice">
			<input type="checkbox" {...rest} id={id} aria-describedby={hint ? `${id}-hint` : undefined} />
			<div>
				<label htmlFor={id}>{label}</label>
				{hint && (
					<p className="hint" id={`${id}-hint`}>
						{hint}
					</p>
				)}
			</div>
		</div>
	);
}

export interface Option<T> {
	value: T;
	label: string;
	hint?: ReactNode;
}

export function Choices<T extends string | number>({ legend, hint, options, value, onChange, disabled }: { legend: string; hint?: ReactNode; options: Option<T>[]; value: T; onChange: (v: T) => void; disabled?: boolean }) {
	const name = useId();
	return (
		<fieldset className="choices" disabled={disabled}>
			<legend>{legend}</legend>
			{hint && <p className="hint">{hint}</p>}
			{options.map((o) => (
				<div className="choice" key={o.value}>
					<input type="radio" id={`${name}-${o.value}`} name={name} checked={o.value === value} onChange={() => onChange(o.value)} aria-describedby={o.hint ? `${name}-${o.value}-hint` : undefined} />
					<div>
						<label htmlFor={`${name}-${o.value}`}>{o.label}</label>
						{o.hint && (
							<p className="hint" id={`${name}-${o.value}-hint`}>
								{o.hint}
							</p>
						)}
					</div>
				</div>
			))}
		</fieldset>
	);
}

// Saying things

export function Badge({ tone = 'plain', children }: { tone?: 'plain' | 'good' | 'warn' | 'bad' | 'info'; children: ReactNode }) {
	return <span className={`badge ${tone}`}>{children}</span>;
}

export function Note({ tone = 'info', title, children }: { tone?: 'info' | 'warn'; title?: string; children: ReactNode }) {
	return (
		<div className={`note ${tone}`}>
			{title && <strong>{title}</strong>}
			<div>{children}</div>
		</div>
	);
}

/** What a server refused, with its code. */
export function Problem({ error, retry }: { error?: Failure; retry?: () => void }) {
	if (!error) return null;
	return (
		<div className="note bad" role="alert">
			<strong>{titles[error.code] ?? 'That did not work'}</strong>
			<div>
				{error.message} <code className="code">{error.code}</code>
			</div>
			{retry && (
				<Button small onClick={retry}>
					Try again
				</Button>
			)}
		</div>
	);
}

const titles: Record<string, string> = {
	network: 'No answer',
	unavailable: 'Not available right now',
	not_found: 'Not found',
	permission_denied: 'Not yours to do',
	forbidden: 'Not yours to do',
	unauthenticated: 'Not signed in',
	aborted: 'Somebody else changed this',
	already: 'Already there',
	already_exists: 'Already there',
	invalid: 'Something in it is not right',
	invalid_argument: 'Something in it is not right',
};

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
	return (
		<div className="empty">
			<strong>{title}</strong>
			{children && <div>{children}</div>}
		</div>
	);
}

export function Loading() {
	return (
		<p className="loading" role="status">
			Loading…
		</p>
	);
}

/** What was read, or that it is being read, or why it was not. */
export function Read<T>({ of, children }: { of: { data?: T; error?: Failure; reload(): void }; children: (v: T) => ReactNode }) {
	return (
		<>
			<Problem error={of.error} retry={of.reload} />
			{of.data !== undefined ? children(of.data) : !of.error && <Loading />}
		</>
	);
}

const said = { text: '', listeners: new Set<() => void>(), timer: 0 as ReturnType<typeof setTimeout> | 0 };

/** Says for a moment that something was done. */
export function say(text: string) {
	const tell = (v: string) => {
		said.text = v;
		for (const fn of said.listeners) fn();
	};
	clearTimeout(said.timer || undefined);
	tell(text);
	said.timer = setTimeout(() => tell(''), 5000);
}

export function Said() {
	const text = useSyncExternalStore(
		(fn) => {
			said.listeners.add(fn);
			return () => said.listeners.delete(fn);
		},
		() => said.text,
	);
	return (
		<div className="said" role="status" aria-live="polite">
			{text && <span>{text}</span>}
		</div>
	);
}

// Layout

export function Title({ children, above, actions, badges, sub }: { children: ReactNode; above?: ReactNode; actions?: ReactNode; badges?: ReactNode; sub?: ReactNode }) {
	return (
		<header className="title">
			<div>
				{above && <div className="above">{above}</div>}
				<h1>
					{children} {badges}
				</h1>
				{sub && <p className="sub">{sub}</p>}
			</div>
			{actions && <div className="actions">{actions}</div>}
		</header>
	);
}

export function Card({ title, tools, actions, children, flush }: { title?: ReactNode; tools?: ReactNode; actions?: ReactNode; children: ReactNode; flush?: boolean }) {
	return (
		<section className={`card ${flush ? 'flush' : ''}`}>
			{(title || tools || actions) && (
				<div className="head">
					{title && <h2>{title}</h2>}
					{tools}
					{actions && <div className="actions">{actions}</div>}
				</div>
			)}
			{children}
		</section>
	);
}

export function Tabs({ label, tabs }: { label: string; tabs: { to: string; label: string; also?: string }[] }) {
	const path = usePath();
	return (
		<nav className="tabs" aria-label={label}>
			{tabs.map((t) => (
				<Link key={t.to} to={t.to} aria-current={path === t.to || path === t.also ? 'page' : undefined}>
					{t.label}
				</Link>
			))}
		</nav>
	);
}

export function Table({ label, head, children }: { label: string; head: ReactNode[]; children: ReactNode }) {
	return (
		// Focusable, so that a keyboard scrolls a table wider than the page.
		<div className="scroll" role="region" aria-label={label} tabIndex={0}>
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
				<tbody>{children}</tbody>
			</table>
		</div>
	);
}

export function Facts({ items }: { items: [ReactNode, ReactNode][] }) {
	return (
		<dl className="facts">
			{items.map(([k, v], i) => (
				<div key={i}>
					<dt>{k}</dt>
					<dd>{v}</dd>
				</div>
			))}
		</dl>
	);
}

export function More({ of }: { of: { more: boolean; loading: boolean; loadMore(): void } }) {
	if (!of.more) return null;
	return (
		<div className="more">
			<Button onClick={of.loadMore} busy={of.loading}>
				Load more
			</Button>
		</div>
	);
}

export function Time({ at }: { at?: string | Date | null }) {
	if (!at) return <span className="faint">never</span>;
	const d = typeof at === 'string' ? new Date(at) : at;
	return (
		<time dateTime={d.toISOString()} title={when(d)}>
			{ago(d)}
		</time>
	);
}

export function Copy({ text, label = 'Copy' }: { text: string; label?: string }) {
	const [done, setDone] = useState(false);
	useEffect(() => {
		if (!done) return;
		const t = setTimeout(() => setDone(false), 2000);
		return () => clearTimeout(t);
	}, [done]);
	return (
		<Button small look="quiet" onClick={() => navigator.clipboard.writeText(text).then(() => setDone(true), () => say('The browser did not let the page copy.'))}>
			{done ? 'Copied' : label}
		</Button>
	);
}

/** An id: shortened when asked to, whole in its title, and copied whole. */
export function Id({ id, cut }: { id: string; cut?: boolean }) {
	return (
		<span className="id">
			<code title={id}>{cut ? short(id) : id}</code>
			<Copy text={id} />
		</span>
	);
}

export function Snippet({ code, label }: { code: string; label: string }) {
	return (
		<figure className="snippet">
			<figcaption>
				{label}
				<Copy text={code} />
			</figcaption>
			{/* Focusable for the same reason as a table. */}
			<pre tabIndex={0}>
				<code>{code}</code>
			</pre>
		</figure>
	);
}

export function Segments<T extends string>({ label, options, value, onChange }: { label: string; options: { value: T; label: string }[]; value: T; onChange: (v: T) => void }) {
	return (
		<div className="segments" role="group" aria-label={label}>
			{options.map((o) => (
				<button type="button" key={o.value} aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
					{o.label}
				</button>
			))}
		</div>
	);
}

// Dialogs

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
	const ref = useRef<HTMLDialogElement>(null);
	const id = useId();
	useEffect(() => {
		const d = ref.current;
		d?.showModal();
		return () => d?.close();
	}, []);
	return (
		<dialog
			ref={ref}
			aria-labelledby={id}
			onCancel={(e) => {
				e.preventDefault();
				onClose();
			}}
		>
			<h2 id={id}>{title}</h2>
			{children}
		</dialog>
	);
}

/** Asks before something that is not taken back. `word` has to be typed first. */
export function Confirm({ title, children, act, does, word, onClose, danger = true }: { title: string; children: ReactNode; act: string; does: () => Promise<unknown>; word?: string; onClose: () => void; danger?: boolean }) {
	const [typed, setTyped] = useState('');
	const [state, setState] = useState<{ busy: boolean; error?: Failure }>({ busy: false });
	return (
		<Dialog title={title} onClose={onClose}>
			<form
				onSubmit={async (e) => {
					e.preventDefault();
					setState({ busy: true });
					try {
						await does();
						onClose();
					} catch (err) {
						setState({ busy: false, error: failure(err) });
					}
				}}
			>
				<div className="prose">{children}</div>
				{word !== undefined && (
					<TextField
						label={
							<>
								Type <code>{word}</code> to go on
							</>
						}
						value={typed}
						onChange={(e) => setTyped(e.target.value)}
					/>
				)}
				<Problem error={state.error} />
				<div className="buttons">
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" look={danger ? 'danger' : 'primary'} busy={state.busy} disabled={word !== undefined && typed !== word}>
						{act}
					</Button>
				</div>
			</form>
		</Dialog>
	);
}
