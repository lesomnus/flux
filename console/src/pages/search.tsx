// What staff look for in the messages of the boards that have search. How it finds,
// and what it does not, is docs/search.md.

import { useState } from 'react';
import type { FoundEvent } from '@lesomnus/flux-admin';
import { uuid } from '../api/ids.ts';
import { useAdmin, useArea } from '../context.tsx';
import { t } from '../i18n/index.ts';
import { usePages } from '../load.ts';
import { useSearch } from '../router.tsx';
import { Button, Card, Empty, Link, Loading, More, Note, Problem, SelectField, TextField, Title } from '../ui/index.tsx';
import { EventRow, roomPath } from './rooms.tsx';

type By = '' | 'user' | 'participant';

export function Search() {
	const { base, boards, boardName } = useArea();
	const [q, setQ] = useSearch();
	const at = (k: string) => q.get(k) ?? '';
	const asked: By = at('user') ? 'user' : at('participant') ? 'participant' : '';
	const [text, setText] = useState(at('q'));
	const [board, setBoard] = useState(at('board'));
	const [room, setRoom] = useState(at('room'));
	const [by, setBy] = useState<By>(asked);
	const [who, setWho] = useState(asked && at(asked));
	const having = (boards.data?.items ?? []).filter((b) => b.features?.search).map((b) => uuid(b.id));
	const none = boards.data && !having.length;
	return (
		<>
			<Title sub={t.search.sub}>{t.search.title}</Title>
			{none && (
				<Note title={t.search.none}>
					{t.search.noneHint} <Link to={`${base}/boards`}>{t.nav.boards}</Link>
				</Note>
			)}
			<Card
				flush
				tools={
					<form
						className="filters"
						role="search"
						onSubmit={(e) => {
							e.preventDefault();
							setQ({ q: text.trim(), board, room: board ? room.trim() : '', user: by === 'user' ? who.trim() : '', participant: by === 'participant' ? who.trim() : '' });
						}}
					>
						<div className="field wide">
							<TextField label={t.search.words} type="search" maxLength={100} value={text} onChange={(e) => setText(e.target.value)} />
						</div>
						<SelectField label={t.common.board} value={board} onChange={(e) => setBoard(e.target.value)}>
							<option value="">{t.search.allBoards}</option>
							{(board && !having.includes(board) ? [...having, board] : having).map((id) => (
								<option key={id} value={id}>
									{boardName(id)}
								</option>
							))}
						</SelectField>
						{board && <TextField label={t.common.room} value={room} onChange={(e) => setRoom(e.target.value)} />}
						<SelectField label={t.search.writer} value={by} onChange={(e) => setBy(e.target.value as By)}>
							<option value="">{t.search.anybody}</option>
							<option value="user">{t.people.byUser}</option>
							<option value="participant">{t.people.byId}</option>
						</SelectField>
						{by && <TextField label={t.people.value} value={who} onChange={(e) => setWho(e.target.value)} />}
						<Button type="submit" look="primary" disabled={!text.trim()}>
							{t.common.search}
						</Button>
					</form>
				}
			>
				{at('q') ? <Results key={q.toString()} q={at('q')} board={at('board')} room={at('room')} user={at('user')} participant={at('participant')} /> : <Empty title={t.search.start}>{t.search.how}</Empty>}
			</Card>
			<Note title={t.search.notFound}>
				<p>{t.search.notFoundHint}</p>
				<p>
					<Link to={`${base}/held`}>{t.nav.held}</Link>, <Link to={`${base}/reports`}>{t.nav.reports}</Link>
				</p>
			</Note>
		</>
	);
}

function Results(q: { q: string; board: string; room: string; user: string; participant: string }) {
	const admin = useAdmin();
	const { id, base, boardName, gone } = useArea();
	const [complete, setComplete] = useState(true);
	const list = usePages<FoundEvent>(`search ${id} ${JSON.stringify(q)}`, async (cursor) => {
		const v = await admin.tenant(id).search({ q: q.q, board: q.board || undefined, room: q.room || undefined, user: q.user || undefined, participant: q.participant || undefined, cursor }).page();
		setComplete(v.complete);
		return v;
	});
	return (
		<>
			{!complete && <Note title={t.search.filling}>{t.search.fillingHint}</Note>}
			<Problem error={list.error} retry={list.reload} />
			{list.error?.code === 'unavailable' && <Note>{q.board ? t.search.slowBoard : t.search.slow}</Note>}
			{!list.items && !list.error && <Loading />}
			{list.items?.length === 0 && (list.more ? <Empty title={t.search.notYet}>{t.search.notYetHint}</Empty> : <Empty title={t.search.nothing}>{t.search.how}</Empty>)}
			{!!list.items?.length && (
				<ol className="events" aria-label={t.search.title}>
					{list.items.map((f) => (
						<EventRow
							key={`${f.board} ${f.room} ${f.event.id}`}
							event={f.event}
							marks={f.matches}
							place={gone(f.board) ? <span>{`${boardName(f.board)} / ${f.room}`}</span> : <Link to={roomPath(base, f.board, f.room)}>{`${boardName(f.board)} / ${f.room}`}</Link>}
						/>
					))}
				</ol>
			)}
			<More of={list} />
		</>
	);
}
