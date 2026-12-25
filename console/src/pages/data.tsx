// Taking data along and having it gone: of one participant, and of a tenant.

import { useEffect, useRef, useState } from 'react';
import type { Exported } from '../api/admin.ts';
import { useAdmin, useArea } from '../context.tsx';
import { count, size } from '../format.ts';
import { t } from '../i18n/index.ts';
import { useAction } from '../load.ts';
import { Button, Card, Confirm, Link, Note, Problem, say, Title } from '../ui/index.tsx';

/** Hands a file to the browser, as a download would. */
function save(file: Blob, name: string) {
	const a = document.createElement('a');
	a.href = URL.createObjectURL(file);
	a.download = name;
	a.click();
	setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

export function ExportCard({ title, hint, name, act }: { title: string; hint: string; name: string; act: (onSize: (bytes: number) => void, signal: AbortSignal) => Promise<Exported> }) {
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
			const { file, whole } = await act((bytes) => {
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

/** Calls again until there is no more to do, or whoever asked has gone. */
async function untilDone<T extends { done: boolean }>(call: () => Promise<T>, onStep: (v: T) => void, stopped: () => boolean): Promise<boolean> {
	for (;;) {
		const v = await call();
		onStep(v);
		if (v.done || stopped()) return v.done;
		await new Promise((r) => setTimeout(r, 500));
		if (stopped()) return false;
	}
}

function useStopped() {
	const stopped = useRef(false);
	useEffect(() => {
		stopped.current = false;
		return () => {
			stopped.current = true;
		};
	}, []);
	return () => stopped.current;
}

/** As it is shown, which is how it can be typed. */
const plain = (v: string) => v.trim().replace(/\s+/g, ' ');

export function EraseDialog({ participant, name, banned, onClose, onDone }: { participant: string; name: string; banned: boolean; onClose: () => void; onDone: () => void }) {
	const admin = useAdmin();
	const { id } = useArea();
	const [events, setEvents] = useState<number>();
	const stopped = useStopped();
	return (
		<Confirm
			title={t.data.eraseTitle(name)}
			act={t.data.erase}
			word={plain(name)}
			onClose={onClose}
			does={async () => {
				setEvents((n) => n ?? 0);
				let all = events ?? 0;
				try {
					const done = await untilDone(
						() => admin.eraseParticipant(id, participant),
						(v) => {
							all += v.events;
							setEvents(all);
						},
						stopped,
					);
					if (done) say(t.data.erased(count(all)));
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

/** The operator's: everything that the message server stores for a tenant. */
export function PurgeDialog({ tenant, name, open, onClose, onDone }: { tenant: string; name: string; open?: boolean; onClose: () => void; onDone: () => void }) {
	const admin = useAdmin();
	const [did, setDid] = useState<{ rooms: number; events: number }>();
	const stopped = useStopped();
	return (
		<Confirm
			title={t.purge.titleOf(name)}
			act={t.purge.act}
			word={tenant}
			onClose={onClose}
			does={async () => {
				let all = did ?? { rooms: 0, events: 0 };
				setDid(all);
				let files = 0;
				try {
					const done = await untilDone(
						() => admin.purge(tenant),
						(v) => {
							all = { rooms: all.rooms + v.rooms, events: all.events + v.events };
							files = v.files;
							setDid(all);
						},
						stopped,
					);
					if (done) say(files ? t.purge.doneFiles(count(files)) : t.purge.done);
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
			<ExportCard title={t.data.all} hint={t.data.allHint} name={`flux-${alias}`} act={(onSize, signal) => admin.exportTenant(id, onSize, signal)} />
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
