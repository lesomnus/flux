// What a board does against abuse. Each part is saved on its own, as the server replaces it.

import type { Guard, GuardPatch, GuardSettings } from '@lesomnus/flux-admin';
import { type ReactNode, useState } from 'react';
import { useAdmin, useApp } from '../context.tsx';
import { count, duration } from '../format.ts';
import { t } from '../i18n/index.ts';
import { useAction, useLoad } from '../load.ts';
import { Badge, Button, Card, Check, Choices, Copy, Dialog, Note, Problem, Read, say, SelectField, TextField } from '../ui/index.tsx';

const waits = [0, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21600];

/** How long a participant waits between two messages; null, where that can be, is as the board has it. */
export function SlowMode({ value, onChange, inherits }: { value: number | null; onChange: (v: number | null) => void; inherits?: boolean }) {
	const all = value === null || waits.includes(value) ? waits : [...waits, value].sort((a, b) => a - b);
	return (
		<SelectField label={t.guard.slow} value={value ?? ''} onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))}>
			{inherits && <option value="">{t.who.asBoard}</option>}
			{all.map((v) => (
				<option key={v} value={v}>
					{slowText(v)}
				</option>
			))}
		</SelectField>
	);
}

export const slowText = (v: number) => (v ? t.guard.every(duration(v)) : t.common.off);

type Name = keyof Guard;

interface Part {
	now: GuardSettings;
	save: (patch: GuardPatch) => Promise<void>;
}

/** A setting: whether it was set here, its form, and what it cannot do. */
function Setting({ name, title, hint, limits, of, badge, patch, children }: { name: Name; title: string; hint: string; limits: string[]; of: Part; badge?: ReactNode; patch: () => GuardPatch | undefined; children: ReactNode }) {
	const { can } = useApp();
	const set = of.now.set.includes(name);
	const act = useAction(of.save);
	return (
		<Card
			title={title}
			actions={
				<>
					{badge}
					<Badge tone={set ? 'info' : 'plain'}>{set ? t.guard.setHere : t.guard.byDefault}</Badge>
				</>
			}
		>
			<form
				className="narrow"
				noValidate
				onSubmit={(e) => {
					e.preventDefault();
					const v = patch();
					if (v) act.run(v);
				}}
			>
				<p>{hint}</p>
				<fieldset className="plain" disabled={!can.administer}>
					{children}
				</fieldset>
				<ul className="hint">
					{limits.map((v) => (
						<li key={v}>{v}</li>
					))}
				</ul>
				<Problem error={act.error} />
				{can.administer && (
					<div className="buttons">
						{set && (
							<Button busy={act.busy} onClick={() => act.run({ [name]: null })} aria-label={t.guard.resetOf(title)}>
								{t.guard.reset}
							</Button>
						)}
						<Button type="submit" look="primary" busy={act.busy}>
							{t.guard.save(title)}
						</Button>
					</div>
				)}
			</form>
		</Card>
	);
}

/** What was typed as a whole number within bounds, or what is wrong with it. */
export function whole(typed: string, least: number, most: number): { value: number; wrong?: string } {
	const value = /^\d+$/.test(typed.trim()) ? Number(typed) : Number.NaN;
	return value >= least && value <= most ? { value } : { value: least, wrong: t.guard.between(count(least), count(most)) };
}

function Slow(of: Part) {
	const [v, setV] = useState(of.now.guard.slowMode);
	return (
		<Setting name="slowMode" title={t.guard.slow} hint={t.guard.slowHint} limits={[t.guard.perServer]} of={of} patch={() => ({ slowMode: v })}>
			<SlowMode value={v} onChange={(v) => setV(v ?? 0)} />
		</Setting>
	);
}

function Daily(of: Part) {
	const [typed, setTyped] = useState(String(of.now.guard.dailyMessages));
	const [wrong, setWrong] = useState<string>();
	return (
		<Setting
			name="dailyMessages"
			title={t.guard.daily}
			hint={t.guard.dailyHint}
			limits={[t.guard.perServer, t.guard.dailyLimit]}
			of={of}
			patch={() => {
				const v = whole(typed, 0, 1_000_000);
				setWrong(v.wrong);
				return v.wrong ? undefined : { dailyMessages: v.value };
			}}
		>
			<TextField label={t.guard.dailyCount} hint={t.guard.zeroAny} inputMode="numeric" value={typed} error={wrong} onChange={(e) => setTyped(e.target.value)} />
		</Setting>
	);
}

function Newcomers(of: Part) {
	const now = of.now.guard.newcomers;
	const [minutes, setMinutes] = useState(String(now.minutes));
	const [anonymous, setAnonymous] = useState(now.anonymous);
	const [links, setLinks] = useState(now.links);
	const [messages, setMessages] = useState(now.messages);
	const [wrong, setWrong] = useState<string>();
	return (
		<Setting
			name="newcomers"
			title={t.guard.newcomers}
			hint={t.guard.newcomersHint}
			limits={t.guard.newcomersLimits}
			of={of}
			patch={() => {
				const v = whole(minutes, 0, 525_600);
				setWrong(v.wrong);
				return v.wrong ? undefined : { newcomers: { minutes: v.value, anonymous, links, messages } };
			}}
		>
			<TextField label={t.guard.newFor} hint={t.guard.newForHint} inputMode="numeric" value={minutes} error={wrong} onChange={(e) => setMinutes(e.target.value)} />
			<Check label={t.guard.newAnonymous} hint={t.guard.newAnonymousHint} checked={anonymous} onChange={(e) => setAnonymous(e.target.checked)} />
			<SelectField label={t.guard.newLinks} value={links} onChange={(e) => setLinks(e.target.value as typeof links)}>
				<option value="reject">{t.guard.refuse}</option>
				<option value="hold">{t.guard.hold}</option>
				<option value="allow">{t.guard.allow}</option>
			</SelectField>
			<SelectField label={t.guard.newMessages} value={messages} onChange={(e) => setMessages(e.target.value as typeof messages)}>
				<option value="allow">{t.guard.allow}</option>
				<option value="hold">{t.guard.hold}</option>
			</SelectField>
		</Setting>
	);
}

function Flood(of: Part) {
	const now = of.now.guard.flood;
	const [on, setOn] = useState(now.writers > 0);
	const [writers, setWriters] = useState(String(now.writers || 3));
	const [seconds, setSeconds] = useState(String(now.seconds));
	const [wrong, setWrong] = useState<{ writers?: string; seconds?: string }>({});
	return (
		<Setting
			name="flood"
			title={t.guard.flood}
			hint={t.guard.floodHint}
			limits={[t.guard.perServer, ...t.guard.floodLimits]}
			of={of}
			patch={() => {
				if (!on) return { flood: { writers: 0 } };
				const [w, s] = [whole(writers, 2, 20), whole(seconds, 1, 3600)];
				setWrong({ writers: w.wrong, seconds: s.wrong });
				return w.wrong || s.wrong ? undefined : { flood: { writers: w.value, seconds: s.value } };
			}}
		>
			<Check label={t.guard.floodOn} checked={on} onChange={(e) => setOn(e.target.checked)} />
			{on && (
				<>
					<TextField label={t.guard.floodWriters} inputMode="numeric" value={writers} error={wrong.writers} onChange={(e) => setWriters(e.target.value)} />
					<TextField label={t.guard.floodSeconds} inputMode="numeric" value={seconds} error={wrong.seconds} onChange={(e) => setSeconds(e.target.value)} />
				</>
			)}
		</Setting>
	);
}

function Challenge(of: Part) {
	const now = of.now.guard.challenge;
	const [kind, setKind] = useState(now.kind);
	const [difficulty, setDifficulty] = useState(String(now.difficulty));
	const [provider, setProvider] = useState(now.provider === 'turnstile' || now.provider === 'hcaptcha' ? now.provider : now.verifyUrl ? '' : 'turnstile');
	const [verifyUrl, setVerifyUrl] = useState(now.verifyUrl);
	const [siteKey, setSiteKey] = useState(now.siteKey);
	const [secret, setSecret] = useState('');
	const [wrong, setWrong] = useState<{ difficulty?: string; verifyUrl?: string; siteKey?: string; secret?: string }>({});
	const known = provider !== '';
	// The secret stays only for the service it was given for.
	const keeps = now.hasSecret && (known ? provider === now.provider : now.provider === '' && verifyUrl.trim() === now.verifyUrl);
	return (
		<Setting
			name="challenge"
			title={t.guard.challenge}
			hint={t.guard.challengeHint}
			limits={kind === 'captcha' ? t.guard.captchaLimits : kind === 'pow' ? t.guard.powLimits : [t.guard.challengeOnce]}
			of={of}
			patch={() => {
				if (kind === 'none') return { challenge: { kind } };
				if (kind === 'pow') {
					const v = whole(difficulty, 1, 24);
					setWrong({ difficulty: v.wrong });
					return v.wrong ? undefined : { challenge: { kind, difficulty: v.value } };
				}
				const w = {
					verifyUrl: !known && !verifyUrl.trim().startsWith('https://') ? t.guard.needsHttps : undefined,
					siteKey: siteKey.trim() ? undefined : t.guard.needsSiteKey,
					secret: secret.trim() || keeps ? undefined : t.guard.needsSecret,
				};
				setWrong(w);
				if (w.verifyUrl || w.siteKey || w.secret) return undefined;
				return { challenge: { kind, siteKey: siteKey.trim(), ...(known ? { provider } : { verifyUrl: verifyUrl.trim() }), ...(secret.trim() ? { secret: secret.trim() } : {}) } };
			}}
		>
			<Choices
				legend={t.guard.challengeKind}
				options={[
					{ value: 'none' as const, label: t.common.none },
					{ value: 'pow' as const, label: t.guard.pow, hint: t.guard.powHint },
					{ value: 'captcha' as const, label: t.guard.captcha, hint: t.guard.captchaHint },
				]}
				value={kind}
				onChange={setKind}
			/>
			{kind !== 'none' && (
				<Note tone="warn" title={t.guard.challengeWarn}>
					{t.guard.challengeWarnHint}
				</Note>
			)}
			{kind === 'pow' && <TextField label={t.guard.difficulty} hint={t.guard.difficultyHint} inputMode="numeric" value={difficulty} error={wrong.difficulty} onChange={(e) => setDifficulty(e.target.value)} />}
			{kind === 'captcha' && (
				<>
					<SelectField label={t.guard.provider} value={provider} onChange={(e) => setProvider(e.target.value)}>
						<option value="turnstile">Cloudflare Turnstile</option>
						<option value="hcaptcha">hCaptcha</option>
						<option value="">{t.guard.otherProvider}</option>
					</SelectField>
					{!known && <TextField label={t.guard.verifyUrl} hint={t.guard.verifyUrlHint} placeholder="https://" value={verifyUrl} error={wrong.verifyUrl} onChange={(e) => setVerifyUrl(e.target.value)} />}
					<TextField label={t.guard.siteKey} value={siteKey} error={wrong.siteKey} onChange={(e) => setSiteKey(e.target.value)} />
					<TextField label={t.guard.captchaSecret} hint={keeps ? t.guard.secretKept : t.guard.captchaSecretHint} type="password" autoComplete="new-password" value={secret} error={wrong.secret} onChange={(e) => setSecret(e.target.value)} />
				</>
			)}
		</Setting>
	);
}

function Hook(of: Part) {
	const now = of.now.guard.hook;
	const [url, setUrl] = useState(now.url);
	const [timeout, setTime] = useState(String(now.timeoutMs));
	const [onFailure, setOnFailure] = useState(now.onFailure);
	const [secret, setSecret] = useState('');
	const [wrong, setWrong] = useState<{ url?: string; timeout?: string; secret?: string }>({});
	return (
		<Setting
			name="hook"
			title={t.guard.hook}
			hint={t.guard.hookHint}
			limits={t.guard.hookLimits}
			of={of}
			badge={now.url && (now.down ? <Badge tone="bad">{t.guard.down}</Badge> : <Badge tone="good">{t.guard.asked}</Badge>)}
			patch={() => {
				const v = whole(timeout, 50, 3000);
				const w = {
					url: url.trim() && !url.trim().startsWith('https://') ? t.guard.needsHttps : undefined,
					timeout: v.wrong,
					secret: secret && new TextEncoder().encode(secret).length < 16 ? t.guard.shortSecret : undefined,
				};
				setWrong(w);
				if (w.url || w.timeout || w.secret) return undefined;
				return { hook: { url: url.trim(), timeoutMs: v.value, onFailure, ...(secret ? { secret } : {}) } };
			}}
		>
			{now.down && (
				<Note tone="warn" title={t.guard.downTitle}>
					{t.guard.downHint}
				</Note>
			)}
			<TextField label={t.guard.hookUrl} hint={t.guard.hookUrlHint} placeholder="https://" value={url} error={wrong.url} onChange={(e) => setUrl(e.target.value)} />
			<TextField label={t.guard.timeout} hint={t.guard.timeoutHint} inputMode="numeric" value={timeout} error={wrong.timeout} onChange={(e) => setTime(e.target.value)} />
			<SelectField label={t.guard.onFailure} hint={t.guard.onFailureHint} value={onFailure} onChange={(e) => setOnFailure(e.target.value as typeof onFailure)}>
				<option value="allow">{t.guard.publishUnchecked}</option>
				<option value="hold">{t.guard.hold}</option>
			</SelectField>
			<TextField label={t.guard.hookSecret} hint={now.hasSecret ? t.guard.secretKept : t.guard.hookSecretHint} type="password" autoComplete="new-password" value={secret} error={wrong.secret} onChange={(e) => setSecret(e.target.value)} />
			<Note title={t.guard.hookPrivate}>{t.guard.hookPrivateHint}</Note>
		</Setting>
	);
}

export function BoardGuard({ board }: { board: string }) {
	const admin = useAdmin();
	const { can } = useApp();
	const guard = useLoad(`guard ${board}`, () => admin.board(board).guard());
	const [made, setMade] = useState<string>();
	const save = async (patch: GuardPatch) => {
		const v = await admin.board(board).setGuard(patch);
		setMade(v.guard.hook.secret);
		const { secret: _, ...hook } = v.guard.hook;
		guard.set({ ...v, guard: { ...v.guard, hook } });
		say(t.common.saved);
	};
	return (
		<>
			<p>{t.guard.intro}</p>
			{!can.administer && <Note>{t.guard.readOnly}</Note>}
			<Read of={guard}>
				{(now) => {
					// Of what was saved, the form begins anew; what is typed in the others stays.
					const { slowMode, dailyMessages, newcomers, flood, challenge, hook } = now.guard;
					const key = (name: Name, v: unknown) => JSON.stringify([name, v]);
					return (
						<>
							<Slow key={key('slowMode', slowMode)} now={now} save={save} />
							<Daily key={key('dailyMessages', dailyMessages)} now={now} save={save} />
							<Newcomers key={key('newcomers', newcomers)} now={now} save={save} />
							<Flood key={key('flood', flood)} now={now} save={save} />
							<Challenge key={key('challenge', challenge)} now={now} save={save} />
							<Hook key={key('hook', hook)} now={now} save={save} />
						</>
					);
				}}
			</Read>
			<p className="hint">{t.guard.limits}</p>
			{made && (
				<Dialog title={t.guard.secretReady} onClose={() => setMade(undefined)}>
					<div className="prose">
						<TextField label={t.keys.secret} readOnly value={made} />
						<div>
							<Copy text={made} />
						</div>
						<Note tone="warn" title={t.keys.copyNow}>
							{t.guard.secretReadyHint}
						</Note>
						<div className="buttons">
							<Button look="primary" onClick={() => setMade(undefined)}>
								{t.common.done}
							</Button>
						</div>
					</div>
				</Dialog>
			)}
		</>
	);
}
