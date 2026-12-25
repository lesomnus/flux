// What staff decide on: messages that wait, those that were reported, and the
// words that a board does not want.

import { type ReactNode, useEffect, useState } from 'react';
import type { FilterAction, HeldCause, HeldItem, HeldResult, ReportedEvent } from '@lesomnus/flux-admin';
import { uuid } from '../api/ids.ts';
import { useAdmin, useArea } from '../context.tsx';
import { count } from '../format.ts';
import { t } from '../i18n/index.ts';
import { type Paged, useAction, useEvery, useLoad, usePages } from '../load.ts';
import { useSearch } from '../router.tsx';
import { Badge, Button, Card, Choices, Confirm, Empty, Link, Loading, More, Note, Problem, Read, say, SelectField, Table, TextArea, TextField, Time, Title } from '../ui/index.tsx';
import { useStaff } from '../staff.ts';
import { BanDialog, RedactDialog } from './moderate.tsx';
import { EventRow, roomPath } from './rooms.tsx';

const pageSize = 50;

/** Reads a list again now and then, unless somebody is further down in it or busy with one of it. */
function useFresh(list: Paged<unknown>, busy: boolean) {
	const { matters } = useArea();
	const n = list.items?.length;
	useEffect(() => {
		// So that the number beside the page's name is not behind the page.
		if (n !== undefined) matters.reload();
	}, [n, matters.reload]);
	useEvery(20_000, () => {
		if (!busy && !list.loading && (list.items?.length ?? 0) <= pageSize) list.reload();
	});
}

function BoardFilter({ children }: { children?: ReactNode }) {
	const { boards, boardName } = useArea();
	const [q, setQ] = useSearch();
	const board = q.get('board') ?? '';
	const ids = (boards.data?.items ?? []).map((b) => uuid(b.id));
	return (
		<div className="filters">
			<SelectField label={t.common.board} value={board} onChange={(e) => setQ({ board: e.target.value, room: '' })}>
				<option value="">{t.people.allBoards}</option>
				{(board && !ids.includes(board) ? [...ids, board] : ids).map((id) => (
					<option key={id} value={id}>
						{boardName(id)}
					</option>
				))}
			</SelectField>
			{children}
			{q.get('room') && (
				<Button small onClick={() => setQ({ room: '' })}>
					{t.review.leaveRoom(q.get('room') ?? '')}
				</Button>
			)}
		</div>
	);
}

function Place({ board, room }: { board: string; room: string }) {
	const { base, boardName, gone } = useArea();
	if (gone(board)) return <span>{`${boardName(board)} / ${room}`}</span>;
	return <Link to={roomPath(base, board, room)}>{`${boardName(board)} / ${room}`}</Link>;
}

/** The same decision about many, as many at a time as the server takes. */
async function inParts(ids: number[], act: (ids: number[]) => Promise<HeldResult[]>): Promise<HeldResult[]> {
	const all: HeldResult[] = [];
	for (let i = 0; i < ids.length; i += 100) all.push(...(await act(ids.slice(i, i + 100))));
	return all;
}

type Asked = { what: 'reject'; ids: number[] } | { what: 'ban'; item: HeldItem };

export function Held() {
	const admin = useAdmin();
	const { id, matters } = useArea();
	const [q, setQ] = useSearch();
	const board = q.get('board') ?? '';
	const room = q.get('room') ?? '';
	const cause = (q.get('cause') ?? '') as HeldCause | '';
	const participant = q.get('participant') ?? '';
	const shadow = cause === 'shadow';
	const [chosen, setChosen] = useState<ReadonlySet<number>>(new Set());
	const [asked, setAsked] = useState<Asked>();
	const [failed, setFailed] = useState<HeldResult[]>([]);
	const list = usePages(`held ${id} ${board} ${room} ${cause} ${participant}`, (cursor) => admin.tenant(id).held({ board: board || undefined, room: room || undefined, cause: cause || undefined, participant: participant || undefined, cursor, limit: pageSize }).page());
	const items = list.items ?? [];
	const ids = items.map((h) => h.id).filter((h) => chosen.has(h));

	const decide = async (of: number[], how: (ids: number[]) => Promise<HeldResult[]>, done: (n: number) => string) => {
		setFailed([]);
		try {
			const results = await inParts(of, how);
			const bad = results.filter((r) => r.error);
			setFailed(bad);
			if (results.length > bad.length) say(done(results.length - bad.length));
		} finally {
			// Some may be decided when a later part was not.
			setChosen(new Set());
			list.reload();
			matters.reload();
		}
	};
	const approve = useAction((of: number[]) => decide(of, (v) => admin.tenant(id).approve(v), t.review.approved));
	useFresh(list, !!asked || approve.busy);

	const toggle = (h: number) => {
		const next = new Set(chosen);
		if (!next.delete(h)) next.add(h);
		setChosen(next);
	};
	const choose = (v: Record<string, string>) => {
		setChosen(new Set());
		setQ(v);
	};
	const all = items.length > 0 && ids.length === items.length;
	return (
		<>
			<Title sub={shadow ? t.review.shadowSub : t.review.sub}>{t.review.title}</Title>
			<Problem error={approve.error} />
			{failed.length > 0 && (
				<Note tone="warn" title={t.review.failed(failed.length, count(failed.length))}>
					<ul>
						{[...new Set(failed.map((f) => t.errors.titles[f.error?.code ?? ''] ?? f.error?.message))].map((v) => (
							<li key={v}>{v}</li>
						))}
					</ul>
				</Note>
			)}
			<Card
				flush
				tools={
					<BoardFilter>
						<SelectField label={t.review.cause} value={cause} onChange={(e) => choose({ cause: e.target.value })}>
							<option value="">{t.review.anyCause}</option>
							{Object.entries(t.review.causes).map(([v, label]) => (
								<option key={v} value={v}>
									{label}
								</option>
							))}
						</SelectField>
						{participant && (
							<Button small onClick={() => choose({ participant: '' })}>
								{t.review.everybody}
							</Button>
						)}
					</BoardFilter>
				}
				actions={
					<Button small onClick={list.reload} busy={list.loading}>
						{t.common.refresh}
					</Button>
				}
			>
				<Problem error={list.error} retry={list.reload} />
				{!list.items && !list.error && <Loading />}
				{list.items?.length === 0 && <Empty title={shadow ? t.review.shadowEmpty : cause || participant ? t.review.noneSuch : t.review.empty}>{shadow ? '' : t.review.emptyHint}</Empty>}
				{items.length > 0 && (
					<>
						<div className="bulk">
							<label>
								<input type="checkbox" checked={all} onChange={() => setChosen(new Set(all ? [] : items.map((h) => h.id)))} /> {t.review.all(count(items.length))}
							</label>
							<span className="actions">
								{ids.length > 0 && <span className="hint">{t.review.chosen(count(ids.length))}</span>}
								<Button small disabled={!ids.length} busy={approve.busy} onClick={() => approve.run(ids)}>
									{t.review.approveChosen}
								</Button>
								<Button small disabled={!ids.length} onClick={() => setAsked({ what: 'reject', ids })}>
									{t.review.rejectChosen}
								</Button>
							</span>
						</div>
						<ol className="events">
							{items.map((h) => (
								<li className="pick" key={h.id}>
									<input type="checkbox" aria-label={t.review.choose(h.event.sender.name)} checked={chosen.has(h.id)} onChange={() => toggle(h.id)} />
									<EventRow
										as="div"
										event={h.event}
										place={<Place board={h.board} room={h.room} />}
										badges={
											<>
												{h.event.type === 'm.edit' && <Badge tone="info">{t.review.edit}</Badge>}
												<Badge tone="warn">{t.review.causes[h.cause] ?? h.cause}</Badge>
											</>
										}
										actions={
											<>
												<Button small busy={approve.busy} onClick={() => approve.run([h.id])}>
													{t.review.approve}
												</Button>
												<Button small onClick={() => setAsked({ what: 'reject', ids: [h.id] })}>
													{t.review.reject}
												</Button>
												<Button small look="quiet" onClick={() => setAsked({ what: 'ban', item: h })}>
													{t.rooms.ban}
												</Button>
											</>
										}
									/>
								</li>
							))}
						</ol>
					</>
				)}
				<More of={list} />
			</Card>
			<p className="hint">{shadow ? t.review.shadowLimits : t.review.limits}</p>
			{asked?.what === 'reject' && (
				<ReasonDialog title={t.review.rejectTitle(asked.ids.length, count(asked.ids.length))} act={t.review.reject} onClose={() => setAsked(undefined)} does={(reason) => decide(asked.ids, (v) => admin.tenant(id).reject(v, { reason }), t.review.rejected)}>
					{t.review.rejectWarn}
				</ReasonDialog>
			)}
			{asked?.what === 'ban' && <BanDialog of={asked.item.event.sender.id} name={asked.item.event.sender.name} kind="ban" at={asked.item} onClose={() => setAsked(undefined)} />}
		</>
	);
}

function ReasonDialog({ title, act, danger, does, onClose, children }: { title: string; act: string; danger?: boolean; does: (reason?: string) => Promise<unknown>; onClose: () => void; children: string }) {
	const [reason, setReason] = useState('');
	return (
		<Confirm title={title} act={act} danger={danger} onClose={onClose} does={() => does(reason.trim() || undefined)}>
			<p>{children}</p>
			<TextField label={t.common.reason} hint={t.moderate.removeReasonHint} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
		</Confirm>
	);
}

export function Reports() {
	const admin = useAdmin();
	const { id, base, matters } = useArea();
	const [q] = useSearch();
	const board = q.get('board') ?? '';
	const room = q.get('room') ?? '';
	const [open, setOpen] = useState<{ what: 'dismiss' | 'remove' | 'ban'; of: ReportedEvent }>();
	const list = usePages(`reports ${id} ${board} ${room}`, (cursor) => admin.tenant(id).reports({ board: board || undefined, room: room || undefined, cursor, limit: pageSize }).page());
	useFresh(list, !!open);
	const close = () => setOpen(undefined);
	const settled = () => {
		list.reload();
		matters.reload();
	};
	return (
		<>
			<Title sub={t.reports.sub}>{t.reports.title}</Title>
			<Card
				flush
				tools={<BoardFilter />}
				actions={
					<Button small onClick={list.reload} busy={list.loading}>
						{t.common.refresh}
					</Button>
				}
			>
				<Problem error={list.error} retry={list.reload} />
				{!list.items && !list.error && <Loading />}
				{list.items?.length === 0 && <Empty title={t.reports.empty}>{t.reports.emptyHint}</Empty>}
				{list.items && list.items.length > 0 && (
					<ol className="events">
						{list.items.map((r) => (
							<EventRow
								key={r.event.id}
								event={r.event}
								place={<Place board={r.board} room={r.room} />}
								badges={
									<>
										<Badge tone="bad">{t.reports.count(r.count, count(r.count))}</Badge>
										{r.event.held && <Badge tone="warn">{t.reports.hidden}</Badge>}
									</>
								}
								actions={
									<>
										<Button small onClick={() => setOpen({ what: 'dismiss', of: r })}>
											{t.reports.dismiss}
										</Button>
										<Button small onClick={() => setOpen({ what: 'remove', of: r })}>
											{t.rooms.remove}
										</Button>
										{r.event.sender.kind !== 'staff' && (
											<Button small look="quiet" onClick={() => setOpen({ what: 'ban', of: r })}>
												{t.rooms.ban}
											</Button>
										)}
									</>
								}
							>
								<ul className="reasons" aria-label={t.reports.reasons}>
									{r.reports.map((v) => (
										<li key={v.participant}>
											<Link to={`${base}/participants/${v.participant}`}>{v.name || v.participant}</Link> <span className="hint"><Time at={v.at} /></span>
											<div>{v.reason || <span className="faint">{t.reports.noReason}</span>}</div>
										</li>
									))}
									{r.count > r.reports.length && <li className="hint">{t.reports.latest(count(r.reports.length))}</li>}
								</ul>
							</EventRow>
						))}
					</ol>
				)}
				<More of={list} />
			</Card>
			{open?.what === 'dismiss' && (
				<ReasonDialog
					title={t.reports.dismissTitle}
					act={t.reports.dismissAct}
					danger={false}
					onClose={close}
					does={async (reason) => {
						await admin.board(open.of.board).room(open.of.room).dismiss(open.of.event, { reason });
						say(t.reports.dismissed);
						settled();
					}}
				>
					{open.of.event.held ? t.reports.dismissHidden : t.reports.dismissHint}
				</ReasonDialog>
			)}
			{open?.what === 'remove' && <RedactDialog board={open.of.board} room={open.of.room} event={open.of.event} onClose={close} onDone={settled} />}
			{open?.what === 'ban' && <BanDialog of={open.of.event.sender.id} name={open.of.event.sender.name} kind="ban" at={open.of} onClose={close} />}
		</>
	);
}

const mostPatterns = 500;

/** What is wrong with a pattern, as the server will find. */
export function patternMistake(p: string): string | undefined {
	if ([...p].length > 100) return t.blocklist.tooLong(p.slice(0, 20));
	if (p.split('*').length > 5) return t.blocklist.tooManyStars(p);
	if (!p.replaceAll('*', '').trim()) return t.blocklist.nothing(p);
	return undefined;
}

export function Blocklist({ board }: { board: string }) {
	const admin = useAdmin();
	const staff = useStaff();
	const filters = useLoad(`filters ${board}`, () => admin.board(board).filters());
	const [typed, setTyped] = useState('');
	const [action, setAction] = useState<FilterAction>('hold');
	const [wrong, setWrong] = useState<string>();
	const change = useAction(async (act: () => Promise<unknown>, done: string) => {
		await act();
		filters.reload();
		say(done);
	});
	const actions = t.blocklist.actions;
	const add = () => {
		const patterns = [...new Set(typed.split('\n').map((v) => v.trim()).filter(Boolean))];
		const had = new Set(filters.data?.map((f) => f.pattern));
		const bad = !patterns.length ? t.blocklist.sayWhat : (patterns.map(patternMistake).find(Boolean) ?? (had.size + patterns.filter((p) => !had.has(p)).length > mostPatterns ? t.blocklist.full : undefined));
		setWrong(bad);
		if (!bad) change.run(() => admin.board(board).addFilters(patterns, action), t.blocklist.added).then((ok) => ok && setTyped(''));
	};
	return (
		<>
			<Card title={t.blocklist.add}>
				<form
					className="narrow"
					onSubmit={(e) => {
						e.preventDefault();
						add();
					}}
				>
					<TextArea label={t.blocklist.patterns} hint={t.blocklist.syntax} error={wrong} value={typed} onChange={(e) => setTyped(e.target.value)} />
					<Choices
						legend={t.blocklist.action}
						options={(['hold', 'reject', 'mask'] as const).map((value) => ({ value, label: actions[value], hint: t.blocklist.actionHints[value] }))}
						value={action}
						onChange={setAction}
					/>
					<Problem error={change.error} />
					<div className="buttons">
						<Button type="submit" look="primary" busy={change.busy}>
							{t.blocklist.addAct}
						</Button>
					</div>
				</form>
			</Card>
			<Card flush title={filters.data ? t.blocklist.titleOf(count(filters.data.length), count(mostPatterns)) : t.blocklist.title}>
				<Read of={filters}>
					{(items) =>
						items.length === 0 ? (
							<Empty title={t.blocklist.empty} />
						) : (
							<Table label={t.blocklist.title} head={[t.blocklist.pattern, t.blocklist.action, t.common.by, t.common.created, '']}>
								{items.map((f) => (
									<tr key={f.id}>
										<td className="name">
											<code>{f.pattern}</code>
										</td>
										<td>
											<select aria-label={t.blocklist.actionOf(f.pattern)} value={f.action} disabled={change.busy} onChange={(e) => change.run(() => admin.board(board).addFilters([f.pattern], e.target.value as FilterAction), t.common.saved)}>
												{(['hold', 'reject', 'mask'] as const).map((a) => (
													<option key={a} value={a}>
														{actions[a]}
													</option>
												))}
											</select>
										</td>
										<td>{staff(f.createdBy)}</td>
										<td className="num">
											<Time at={f.createdAt} />
										</td>
										<td className="end">
											<Button small look="quiet" aria-label={t.blocklist.deleteOf(f.pattern)} disabled={change.busy} onClick={() => change.run(() => admin.board(board).deleteFilter(f), t.blocklist.deleted)}>
												{t.common.delete}
											</Button>
										</td>
									</tr>
								))}
							</Table>
						)
					}
				</Read>
			</Card>
			<p className="hint">{t.blocklist.limits}</p>
		</>
	);
}
