// History that was written elsewhere, put into a room.

import { useEffect, useRef, useState } from 'react';
import { BadLine, type FromRoom, importRoom, look, type Sum } from '../api/import.ts';
import { uuid } from '../api/ids.ts';
import { useAdmin, useApp, useArea } from '../context.tsx';
import { count, duration } from '../format.ts';
import { t } from '../i18n/index.ts';
import { useAction, useLoad } from '../load.ts';
import { Button, Card, Field, Link, Note, Problem, SelectField, Snippet, TextField, Title } from '../ui/index.tsx';
import { Stat } from '../ui/chart.tsx';
import { badRoom, roomPath } from './rooms.tsx';

export function ImportPage({ board, name: given }: { board: string; name: string }) {
	const admin = useAdmin();
	const { info } = useApp();
	const { base, boards, boardName } = useArea();
	const [name, setName] = useState(given);
	const [settled, setSettled] = useState(given);
	const [file, setFile] = useState<File>();
	const [found, setFound] = useState<{ rooms: FromRoom[]; cut: boolean }>();
	const [from, setFrom] = useState('');
	const [wrong, setWrong] = useState<{ name?: string; file?: string }>({});
	const [sent, setSent] = useState<{ events: number; of: number; sum: Sum; room: string; done: boolean }>();
	const abort = useRef<AbortController>(undefined);
	const reading = useRef(0);
	useEffect(() => () => abort.current?.abort(), []);
	const there = useLoad(`import into ${board} ${settled}`, async () => {
		if (badRoom(settled)) return null;
		// Of the names that begin so, it is the first. Asking for the room itself is an error while there is none.
		const { items } = await admin.board(board).rooms({ order: 'name', prefix: settled, limit: 1 }).page();
		return items.find((r) => r.room === settled) ?? null;
	});
	const maxAge = boards.data?.items.find((b) => uuid(b.id) === board)?.retention?.maxAgeSeconds;

	const choose = async (f?: File) => {
		const mine = ++reading.current;
		setFile(f);
		setFound(undefined);
		setSent(undefined);
		setWrong((w) => ({ ...w, file: undefined }));
		if (!f) return;
		try {
			const v = await look(f);
			if (mine !== reading.current) return;
			setFound(v);
			setFrom((v.rooms.find((r) => r.room === name) ?? v.rooms[0])?.key ?? '');
			if (!v.rooms.length) setWrong((w) => ({ ...w, file: t.imports.nothing }));
		} catch (e) {
			if (mine === reading.current) setWrong((w) => ({ ...w, file: e instanceof BadLine ? t.imports.badLine(count(e.line)) : t.imports.badFile }));
		}
	};
	const run = useAction(async () => {
		const of = found?.rooms.find((r) => r.key === from);
		if (!file || !of) return;
		const mine = new AbortController();
		abort.current = mine;
		const room = name;
		const begun = { events: 0, of: of.events, sum: { imported: 0, duplicates: 0, dangling: 0, expiring: 0 }, room, done: false };
		setSent(begun);
		try {
			await importRoom(
				file,
				from,
				(lines) => admin.board(board).room(room).import(lines, { signal: mine.signal }),
				(events, sum) => setSent((v) => ({ ...(v ?? begun), events: (v?.events ?? 0) + events, sum })),
			);
			setSent((v) => v && { ...v, done: true });
		} catch (e) {
			if (!mine.signal.aborted) throw e;
		} finally {
			there.reload();
		}
	});
	const command = `export FLUX_URL=${info.messageServer || 'https://flux.example.com'} FLUX_TOKEN=...
flux import disqus -board ${board} -file export.xml.gz -dry-run
flux import disqus -board ${board} -file export.xml.gz`;
	return (
		<>
			<Title
				above={
					<>
						<Link to={`${base}/boards/${board}`}>{boardName(board)}</Link> / <Link to={`${base}/boards/${board}/rooms`}>{t.common.rooms}</Link>
					</>
				}
				sub={t.imports.sub}
			>
				{t.imports.title}
			</Title>
			<Card>
				<Note tone="warn" title={t.imports.first}>
					{t.imports.firstHint}
				</Note>
				{!!maxAge && (
					<Note tone="warn" title={t.imports.age(duration(maxAge))}>
						{t.imports.ageHint} <Link to={`${base}/boards/${board}/settings`}>{t.boards.settings}</Link>
					</Note>
				)}
				<form
					className="narrow"
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						const w = { name: badRoom(name) ? t.rooms.badName : undefined, file: wrong.file ?? (file ? undefined : t.imports.noFile) };
						setWrong(w);
						if (!w.name && !w.file && found) run.run();
					}}
				>
					<TextField label={t.common.room} hint={t.imports.roomHint} error={wrong.name} disabled={run.busy} value={name} onChange={(e) => setName(e.target.value)} onBlur={() => setSettled(name)} />
					{settled === name && !!there.data?.headSeq && !sent && <Note tone="warn">{t.imports.notEmpty(count(there.data.headSeq))}</Note>}
					<Field label={t.imports.file} hint={t.imports.fileHint} error={wrong.file}>
						{(p) => <input type="file" accept=".ndjson,.jsonl,.gz,application/x-ndjson" disabled={run.busy} {...p} onChange={(e) => choose(e.target.files?.[0])} />}
					</Field>
					{file && !found && !wrong.file && <p role="status">{t.imports.reading}</p>}
					{found?.cut && <Note tone="warn">{t.imports.cut}</Note>}
					{found && found.rooms.length > 1 && (
						<SelectField label={t.imports.which} hint={t.imports.whichHint} disabled={run.busy} value={from} onChange={(e) => setFrom(e.target.value)}>
							{found.rooms.map((r) => (
								<option key={r.key} value={r.key}>
									{t.imports.option(r.room || t.common.unknown, r.board === board ? '' : boardName(r.board), count(r.events))}
								</option>
							))}
						</SelectField>
					)}
					{found?.rooms.length === 1 && <p className="hint">{t.imports.has(count(found.rooms[0]?.events ?? 0))}</p>}
					<div className="buttons">
						<Button type="submit" look="primary" busy={run.busy}>
							{t.imports.act}
						</Button>
						{run.busy && <Button onClick={() => abort.current?.abort()}>{t.imports.stop}</Button>}
					</div>
				</form>
				<Problem error={run.error} />
				{run.error && <p className="hint">{t.imports.again}</p>}
			</Card>
			{sent && (
				<Card title={sent.done ? t.imports.done : t.imports.sent(count(sent.events), count(sent.of))}>
					<progress max={sent.of} value={sent.events} aria-label={t.imports.title} />
					{!sent.done && !run.busy && !run.error && <p>{t.imports.stopped}</p>}
					<div className="stats">
						<Stat label={t.imports.imported} value={count(sent.sum.imported)} />
						<Stat label={t.imports.duplicates} value={count(sent.sum.duplicates)} note={t.imports.duplicatesHint} />
						<Stat label={t.imports.dangling} value={count(sent.sum.dangling)} note={t.imports.danglingHint} />
						<Stat label={t.imports.expiring} value={count(sent.sum.expiring)} note={t.imports.expiringHint} />
					</div>
					{sent.sum.expiring > 0 && <Note tone="warn">{t.imports.expires}</Note>}
					<p>
						<Link to={roomPath(base, board, sent.room)}>{t.imports.open(sent.room)}</Link>
					</p>
				</Card>
			)}
			<Card title={t.imports.others}>
				<p>{t.imports.othersHint}</p>
				<Snippet label={t.imports.command} code={command} />
				<p className="hint">{t.imports.token}</p>
			</Card>
			<Card title={t.imports.what}>
				<ul>
					{t.imports.notes.map((v) => (
						<li key={v}>{v}</li>
					))}
				</ul>
			</Card>
		</>
	);
}
