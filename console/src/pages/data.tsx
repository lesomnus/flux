// Taking data along and having it gone: of one participant, and of a tenant.

import { useEffect, useRef, useState } from 'react';
import { keep, save } from '../api/export.ts';
import { Failure } from '../api/failure.ts';
import { uuid } from '../api/ids.ts';
import { useAdmin, useArea } from '../context.tsx';
import { count, size } from '../format.ts';
import { t } from '../i18n/index.ts';
import { useAction } from '../load.ts';
import { Button, Card, Choices, Confirm, Link, Note, Problem, say, SelectField, TextField, Title } from '../ui/index.tsx';
import { badEnd, endOf, HowLong, noEnd } from './moderate.tsx';

export function ExportCard({ title, hint, name, act }: { title: string; hint: string; name: string; act: (signal: AbortSignal) => AsyncIterable<Uint8Array<ArrayBuffer>> }) {
	const [got, setGot] = useState<number>();
	const [came, setCame] = useState<{ whole: boolean; size: number }>();
	const abort = useRef<AbortController>(undefined);
	useEffect(() => () => abort.current?.abort(), []);
	const run = useAction(async () => {
		const mine = new AbortController();
		abort.current = mine;
		setCame(undefined);
		setGot(0);
		// Many small pieces come: the page is not drawn for each.
		let drawn = 0;
		try {
			const { file, whole } = await keep(act(mine.signal), (bytes) => {
				if (Date.now() - drawn < 200) return;
				drawn = Date.now();
				setGot(bytes);
			}, mine.signal);
			save(file, `${name}-${new Date().toISOString().slice(0, 10)}${whole ? '' : '-incomplete'}.ndjson`);
			setCame({ whole, size: file.size });
		} catch (e) {
			if (!mine.signal.aborted) throw e;
		} finally {
			setGot(undefined);
		}
	});
	return (
		<Card title={title}>
			<p>{hint}</p>
			<div className="actions">
				<Button busy={run.busy} onClick={() => run.run()}>
					{t.data.export}
				</Button>
				{run.busy && <Button onClick={() => abort.current?.abort()}>{t.common.cancel}</Button>}
				{got !== undefined && (
					<span className="hint" role="status">
						{t.data.got(size(got))}
					</span>
				)}
			</div>
			<Problem error={run.error} />
			{came?.whole && <Note>{t.data.whole(size(came.size))}</Note>}
			{came && !came.whole && (
				<Note tone="warn" title={t.data.broken}>
					{t.data.brokenHint}
				</Note>
			)}
		</Card>
	);
}

/** What aborts when whoever asked has gone. */
function useLeaving() {
	const abort = useRef<AbortController>(undefined);
	useEffect(() => () => abort.current?.abort(), []);
	return () => (abort.current = new AbortController()).signal;
}

/** As it is shown, which is how it can be typed. */
const plain = (v: string) => v.trim().replace(/\s+/g, ' ');

export function EraseDialog({ participant, name, banned, onClose, onDone }: { participant: string; name: string; banned: boolean; onClose: () => void; onDone: () => void }) {
	const admin = useAdmin();
	const { id } = useArea();
	const [events, setEvents] = useState<number>();
	const leaving = useLeaving();
	return (
		<Confirm
			title={t.data.eraseTitle(name)}
			act={t.data.erase}
			word={plain(name)}
			onClose={onClose}
			does={async () => {
				setEvents((n) => n ?? 0);
				const before = events ?? 0;
				const signal = leaving();
				try {
					const v = await admin.tenant(id).eraseParticipant(participant, { signal, onProgress: (v) => setEvents(before + v.events) });
					say(t.data.erased(count(before + v.events)));
				} catch (e) {
					if (!signal.aborted) throw e;
				} finally {
					onDone();
				}
			}}
		>
			<p>{t.data.eraseWhat}</p>
			<p>{t.data.eraseStays}</p>
			<ul>
				{t.data.eraseLeft.map((v) => (
					<li key={v}>{v}</li>
				))}
			</ul>
			{!banned && <Note tone="warn">{t.data.eraseBan}</Note>}
			{events !== undefined && (
				<p role="status">
					<strong>{t.data.erasing(count(events))}</strong> {t.data.stop}
				</p>
			)}
		</Confirm>
	);
}

const spans = ['', '3600', '86400', '604800'] as const;

/** What one participant sent, gone; they themselves stay, and may be banned with it. */
export function RemoveAllDialog({ participant, name, onClose, onDone }: { participant: string; name: string; onClose: () => void; onDone: () => void }) {
	const admin = useAdmin();
	const { id, boards } = useArea();
	const [board, setBoard] = useState('');
	const [span, setSpan] = useState<(typeof spans)[number]>('');
	const [also, setAlso] = useState<'' | 'ban' | 'mute'>('');
	const [ending, setEnding] = useState(noEnd);
	const [reason, setReason] = useState('');
	const [events, setEvents] = useState<number>();
	const banned = useRef(false);
	const since = useRef<Date>(undefined);
	const leaving = useLeaving();
	const words = { '': t.removeAll.everything, '3600': t.removeAll.hour, '86400': t.removeAll.day, '604800': t.removeAll.week };
	const going = events !== undefined;
	return (
		<Confirm
			title={t.removeAll.titleOf(name)}
			act={t.removeAll.act}
			word={plain(name)}
			onClose={onClose}
			does={async () => {
				const bad = also && !banned.current ? badEnd(ending) : undefined;
				if (bad) throw new Failure('invalid', bad);
				const before = events ?? 0;
				setEvents(before);
				since.current ??= span ? new Date(Date.now() - Number(span) * 1000) : undefined;
				const signal = leaving();
				const at = { board: board || undefined, reason: reason.trim() || undefined };
				try {
					const v = await admin.tenant(id).purgeParticipant(participant, {
						...at,
						since: since.current,
						// Once is enough when it is gone on with.
						ban: also && !banned.current ? { ...at, kind: also, expiresAt: endOf(ending) } : undefined,
						signal,
						onProgress: (v) => {
							banned.current = true;
							setEvents(before + v.events);
						},
					});
					say(t.removeAll.done(count(before + v.events)));
				} catch (e) {
					if (!signal.aborted) throw e;
				} finally {
					onDone();
				}
			}}
		>
			<p>{t.removeAll.what}</p>
			<fieldset className="plain" disabled={going}>
				<SelectField label={t.common.where} value={board} onChange={(e) => setBoard(e.target.value)}>
					<option value="">{t.people.allBoards}</option>
					{boards.data?.items.map((b) => (
						<option key={uuid(b.id)} value={uuid(b.id)}>
							{b.name || b.alias}
						</option>
					))}
				</SelectField>
				<SelectField label={t.removeAll.span} value={span} onChange={(e) => setSpan(e.target.value as typeof span)}>
					{spans.map((v) => (
						<option key={v} value={v}>
							{words[v]}
						</option>
					))}
				</SelectField>
				<Choices
					legend={t.removeAll.also}
					options={[
						{ value: '' as const, label: t.removeAll.alsoNothing, hint: t.removeAll.alsoNothingHint },
						{ value: 'mute' as const, label: t.moderate.mute, hint: t.moderate.muteHint },
						{ value: 'ban' as const, label: t.moderate.ban, hint: t.moderate.banHint },
					]}
					value={also}
					onChange={setAlso}
				/>
				{also && <HowLong value={ending} onChange={setEnding} />}
				<TextField label={t.common.reason} hint={t.moderate.removeReasonHint} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
			</fieldset>
			<Note>{t.removeAll.stays}</Note>
			{going && (
				<p role="status">
					<strong>{t.removeAll.removing(count(events))}</strong> {t.data.stop}
				</p>
			)}
		</Confirm>
	);
}

/** The operator's: everything that the message server stores for a tenant. */
export function PurgeDialog({ tenant, name, open, onClose, onDone }: { tenant: string; name: string; open?: boolean; onClose: () => void; onDone: () => void }) {
	const admin = useAdmin();
	const [did, setDid] = useState<{ rooms: number; events: number }>();
	const leaving = useLeaving();
	return (
		<Confirm
			title={t.purge.titleOf(name)}
			act={t.purge.act}
			word={tenant}
			onClose={onClose}
			does={async () => {
				const before = did ?? { rooms: 0, events: 0 };
				setDid(before);
				const signal = leaving();
				try {
					const { files } = await admin.tenant(tenant).purge(tenant, { signal, onProgress: (v) => setDid({ rooms: before.rooms + v.rooms, events: before.events + v.events }) });
					say(files ? t.purge.doneFiles(count(files)) : t.purge.done);
				} catch (e) {
					if (!signal.aborted) throw e;
				} finally {
					onDone();
				}
			}}
		>
			<p>{t.purge.what}</p>
			<p>{t.purge.against}</p>
			{open && (
				<Note tone="warn" title={t.purge.open}>
					{t.purge.openHint}
				</Note>
			)}
			{did && (
				<p role="status">
					<strong>{t.purge.progress(count(did.rooms), count(did.events))}</strong> {t.data.stop}
				</p>
			)}
		</Confirm>
	);
}

/** What of the tenant can be taken along. */
export function Data() {
	const admin = useAdmin();
	const { id, alias, base } = useArea();
	return (
		<>
			<Title sub={t.data.sub}>{t.data.title}</Title>
			<ExportCard title={t.data.all} hint={t.data.allHint} name={`flux-${alias}`} act={(signal) => admin.tenant(id).exportBytes({ signal })} />
			<Card title={t.data.format}>
				<p>{t.data.formatHint}</p>
				<ul>
					{t.data.notInIt.map((v) => (
						<li key={v}>{v}</li>
					))}
				</ul>
			</Card>
			<Card title={t.data.one}>
				<p>{t.data.oneHint}</p>
				<p>
					<Link to={`${base}/participants`}>{t.data.find}</Link>
				</p>
			</Card>
		</>
	);
}
