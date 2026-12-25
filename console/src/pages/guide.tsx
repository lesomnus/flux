// The first steps: a board, its snippet, a key if there are users to sign in, and
// a message that a visitor sends and staff see.

import type { FluxElementEvents } from '@lesomnus/flux-elements';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Anonymity, type Board, Preset, Who } from '../../gen/app/board_pb.js';
import { byId } from '../api/control.ts';
import { Failure } from '../api/failure.ts';
import { uuid } from '../api/ids.ts';
import { useAdmin, useApp, useArea } from '../context.tsx';
import { newDraft, toAdd } from '../draft.ts';
import { t, useLanguage } from '../i18n/index.ts';
import { useAction, useLoad } from '../load.ts';
import { presets } from '../options.ts';
import { navigate, useSearch } from '../router.tsx';
import { Badge, Button, Check, Choices, Empty, Link, LinkButton, Note, Problem, Read, SelectField, TextField, Title } from '../ui/index.tsx';
import { Embed, elementsFile, tagOf } from './boards.tsx';
import { Issue } from './keys.tsx';
import { EventRow, roomPath } from './rooms.tsx';

const key = (tenant: string) => `flux.console.guided.${tenant}`;

/** Whether this browser was shown the first steps of the tenant, or had no need of them. */
export function wasGuided(tenant: string): boolean {
	try {
		return localStorage.getItem(key(tenant)) !== null;
	} catch {
		return true; // Or it would be shown again and again.
	}
}

export function setGuided(tenant: string) {
	try {
		localStorage.setItem(key(tenant), '1');
	} catch {
		// As above.
	}
}

export function Guide() {
	const area = useArea();
	const { can, control, info } = useApp();
	const [q, setQ] = useSearch();
	const [issuing, setIssuing] = useState(false);
	useEffect(() => setGuided(area.id), [area.id]);
	const keys = useLoad(`guide keys ${area.id}`, async () => (can.seeKeys ? (await control.key.list({ filters: [{ tenant: byId(area.id) }], size: 1 })).items.length : 0));
	return (
		<>
			<Title sub={t.guide.sub} actions={<LinkButton to={`${area.base}/boards`}>{q.get('board') ? t.common.done : t.guide.skip}</LinkButton>}>
				{t.guide.title}
			</Title>
			<Read of={area.boards}>
				{({ items }) => {
					const board = items.find((b) => uuid(b.id) === q.get('board')) ?? items[0];
					return (
						<ol className="steps">
							<Step n={1} title={t.guide.board} done={!!board}>
								{board ? (
									<div className="narrow">
										<SelectField label={t.common.board} value={uuid(board.id)} onChange={(e) => setQ({ board: e.target.value })}>
											{items.map((b) => (
												<option key={uuid(b.id)} value={uuid(b.id)}>
													{b.name || b.alias}
												</option>
											))}
										</SelectField>
										<p>
											<Link to={`${area.base}/boards/${uuid(board.id)}/settings`}>{t.guide.settings}</Link>
										</p>
									</div>
								) : (
									<FirstBoard onMade={(id) => setQ({ board: id })} />
								)}
							</Step>
							<Step n={2} title={t.boards.embed} later={!board}>
								{board && <Embed board={board} />}
							</Step>
							<Step n={3} title={t.guide.users} optional done={!!keys.data} later={!board}>
								{board && (
									<>
										<p>{t.guide.usersHint}</p>
										<div className="actions">
											{can.issueKey && <Button onClick={() => setIssuing(true)}>{t.keys.add}</Button>}
											{can.seeKeys && <Link to={`${area.base}/keys`}>{t.guide.signing}</Link>}
										</div>
									</>
								)}
							</Step>
							<Step n={4} title={t.guide.try} later={!board}>
								{board && (info.messageServer && can.moderate ? <TryIt key={uuid(board.id)} board={board} /> : <Note tone="warn" title={t.start.noServer}>{t.start.noServerHint}</Note>)}
							</Step>
						</ol>
					);
				}}
			</Read>
			{issuing && <Issue onClose={() => setIssuing(false)} onIssued={keys.reload} />}
		</>
	);
}

function Step({ n, title, done, optional, later, children }: { n: number; title: string; done?: boolean; optional?: boolean; later?: boolean; children: ReactNode }) {
	return (
		<li>
			<section className={`card ${later ? 'later' : ''}`}>
				<div className="head">
					<h2>
						{n}. {title} {done ? <Badge tone="good">{t.common.done}</Badge> : optional && <Badge>{t.guide.optional}</Badge>}
					</h2>
				</div>
				{later ? <p>{t.guide.later}</p> : children}
			</section>
		</li>
	);
}

/** An alias of a name, where it has letters for one. */
export function aliasOf(name: string, preset: Preset): string {
	const v = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '');
	return v || (preset === Preset.CHAT ? 'chat' : 'comments');
}

function FirstBoard({ onMade }: { onMade: (id: string) => void }) {
	const { control } = useApp();
	const area = useArea();
	const [name, setName] = useState('');
	const [preset, setPreset] = useState<Preset>(Preset.COMMENTS);
	const [publicRead, setPublicRead] = useState(true);
	const add = useAction(async () => {
		const chat = preset === Preset.CHAT;
		const b = await control.board.add({ ...toAdd({ ...newDraft(), alias: aliasOf(name, preset), name: name.trim(), preset, publicRead, typing: chat, presence: chat }), retention: undefined, tenant: byId(area.id) });
		area.boards.reload();
		onMade(uuid(b.id));
	});
	return (
		<form
			className="narrow"
			onSubmit={(e) => {
				e.preventDefault();
				add.run();
			}}
		>
			<p>{t.boards.sub}</p>
			<TextField label={t.common.name} hint={t.form.nameHint} maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
			<Choices legend={t.common.kind} options={presets()} value={preset} onChange={setPreset} />
			<Check label={t.form.publicRead} hint={t.form.publicReadHint} checked={publicRead} onChange={(e) => setPublicRead(e.target.checked)} />
			<Problem error={add.error} />
			<p className="hint">{t.guide.boardHint}</p>
			<div>
				<Button type="submit" look="primary" busy={add.busy}>
					{t.boards.create}
				</Button>
			</div>
		</form>
	);
}

const room = 'try-it';

let script: Promise<void> | undefined;
/** Has the browser run the file that sites load, once for the page. */
function loadElements(): Promise<void> {
	if (customElements.get('flux-comments')) return Promise.resolve();
	script ??= new Promise<void>((done, failed) => {
		const s = document.createElement('script');
		s.src = elementsFile;
		s.onload = () => done();
		s.onerror = () => {
			script = undefined;
			s.remove();
			failed(new Failure('not_found', t.guide.noElements(elementsFile)));
		};
		document.head.append(s);
	});
	return script;
}

/** Why a visitor from this page could not write on the board, if so. */
function hindered(b: Board): string | undefined {
	const at = b.origins?.items ?? [];
	if (at.length && !at.includes(window.location.origin)) return t.guide.otherSites(window.location.origin);
	if (b.anonymity === Anonymity.OFF || b.write !== Who.ANYONE) return t.guide.notAnonymous;
	return undefined;
}

/** The board as it is on a site, and what is written there as staff see it. */
export function TryIt({ board }: { board: Board }) {
	const { info } = useApp();
	const { base } = useArea();
	const id = uuid(board.id);
	const tag = tagOf(board);
	const at = useRef<HTMLDivElement>(null);
	const language = useLanguage();
	const [sent, setSent] = useState<{ id: string; held: boolean }>();
	const why = hindered(board);
	const elements = useLoad('elements', async () => {
		if (!why) await loadElements();
		return true;
	});
	const ready = !why && !!elements.data;
	const [trouble, setTrouble] = useState<Failure>();
	useEffect(() => {
		setTrouble(undefined);
		const place = at.current;
		if (!ready || !place) return;
		const el = document.createElement(tag);
		for (const [k, v] of Object.entries({ url: info.messageServer, board: id, room, name: t.guide.visitor, lang: language, theme: document.documentElement.dataset.theme ?? '' })) if (v) el.setAttribute(k, v);
		const hear = (e: FluxElementEvents['flux-message']) => {
			if (!e.detail.mine) return;
			setTrouble(undefined);
			setSent({ id: e.detail.event.id, held: e.detail.event.held });
		};
		const failed = (e: FluxElementEvents['flux-error']) => {
			const { code, message, reason } = e.detail.error;
			// The tags know `restricted` as the `forbidden` that it is as well.
			setTrouble(reason === 'quota' ? new Failure('restricted', t.guide.restricted) : new Failure(code, message, true));
		};
		el.addEventListener('flux-message', hear);
		el.addEventListener('flux-error', failed);
		place.replaceChildren(el);
		// A socket that does not open is only "Reconnecting…" to a visitor, but staff can do something about it.
		let stop: (() => void) | undefined;
		queueMicrotask(() => {
			const connection = el.flux?.connection;
			stop = connection?.subscribe(() => {
				const { status, error } = connection.getSnapshot();
				if (status === 'open') setTrouble(undefined);
				else if (error) setTrouble(new Failure('network', t.guide.noSocket(info.messageServer)));
			});
		});
		return () => {
			stop?.();
			el.remove();
		};
	}, [ready, tag, id, info.messageServer, language]);
	if (why) return <Note>{why}</Note>;
	return (
		<>
			<p>{t.guide.tryHint(<code>{`<${tag}>`}</code>, <code>{room}</code>)}</p>
			<Problem error={elements.error} retry={elements.reload} />
			<div ref={at} className="tried" />
			<Problem error={trouble} />
			{sent?.held && (
				<Note title={t.guide.held}>
					<Link to={`${base}/held`}>{t.guide.heldHint}</Link>
				</Note>
			)}
			{sent && !sent.held && <Arrived key={sent.id} board={id} />}
		</>
	);
}

function Arrived({ board }: { board: string }) {
	const admin = useAdmin();
	const { base } = useArea();
	const events = useLoad(`tried ${board}`, () => admin.board(board).room(room).messages({ limit: 3 }).page());
	return (
		<>
			<Note title={t.guide.arrived}>{t.guide.arrivedHint}</Note>
			<Read of={events}>{({ items }) => (items.length ? <ol className="events" aria-label={t.guide.arrived}>{items.map((e) => <EventRow key={e.id} event={e} />)}</ol> : <Empty title={t.rooms.nothing} />)}</Read>
			<div>
				<Button onClick={() => navigate(roomPath(base, board, room))}>{t.guide.openRoom}</Button>
			</div>
		</>
	);
}
