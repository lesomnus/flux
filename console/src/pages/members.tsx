import type { AdminRoom, History, MemberRole, RoomAccess, RoomMember } from '@lesomnus/flux-admin';
import { useState } from 'react';
import { type Board, DirectFrom } from '../../gen/app/board_pb.js';
import { uuid } from '../api/ids.ts';
import { useAdmin, useApp, useArea } from '../context.tsx';
import { t } from '../i18n/index.ts';
import { useAction, usePages } from '../load.ts';
import { navigate } from '../router.tsx';
import { Badge, Button, Card, Check, Dialog, Empty, Link, More, Note, Problem, say, SelectField, Table, TextArea, TextField, Time } from '../ui/index.tsx';

/** How the names of conversations begin. */
export const directPrefix = '~dm-';

/** The most that one call takes. */
const most = 1000;

/** What was typed, a line each, as the server names people: a participant, or a user of the site. */
export const peopleOf = (typed: string) => [
	...new Set(
		typed
			.split('\n')
			.map((v) => v.trim())
			.filter(Boolean)
			.map((v) => (v.startsWith('user:') || /^p_[a-z0-9]{26}$/.test(v) ? v : `user:${v}`)),
	),
];

/** Who gets to know anything of a room, and how it is called. */
export function Access({ room, onSaved }: { room: AdminRoom; onSaved: (r: AdminRoom) => void }) {
	const admin = useAdmin();
	const [access, setAccess] = useState<RoomAccess | ''>(room.access ?? '');
	const [history, setHistory] = useState<History>(room.history);
	const [title, setTitle] = useState(room.title);
	const [wrong, setWrong] = useState<string>();
	const save = useAction(async () => {
		onSaved(await admin.board(room.board).room(room.room).set({ access: access || null, history, title: title.trim() }));
		say(t.common.saved);
	});
	const same = access === (room.access ?? '') && history === room.history && title.trim() === room.title;
	return (
		<Card title={t.members.access}>
			<form
				noValidate
				onSubmit={(e) => {
					e.preventDefault();
					const bad = new TextEncoder().encode(title.trim()).length > 200 ? t.members.longTitle : undefined;
					setWrong(bad);
					if (!bad) save.run();
				}}
			>
				<TextField label={t.members.title} hint={t.members.titleHint} value={title} error={wrong} onChange={(e) => setTitle(e.target.value)} />
				<div className="filters">
					<SelectField label={t.members.readers} value={access} onChange={(e) => setAccess(e.target.value as RoomAccess | '')}>
						<option value="">{t.who.asBoard}</option>
						<option value="open">{t.members.open}</option>
						<option value="members">{t.members.only}</option>
					</SelectField>
					<SelectField label={t.members.history} value={history} onChange={(e) => setHistory(e.target.value as History)}>
						<option value="all">{t.members.historyAll}</option>
						<option value="since_join">{t.members.historyJoined}</option>
					</SelectField>
					<Button type="submit" busy={save.busy} disabled={same}>
						{t.members.save}
					</Button>
				</div>
				<Problem error={save.error} />
				<p className="hint">{t.members.accessHint}</p>
			</form>
		</Card>
	);
}

/** Who is in a room, and for a conversation between whom it is. */
export function Members({ room }: { room: AdminRoom }) {
	const admin = useAdmin();
	const { can } = useApp();
	const { base } = useArea();
	const at = admin.board(room.board).room(room.room);
	const list = usePages(`members ${room.board} ${room.room}`, (cursor) => at.members({ cursor }).page());
	const [adding, setAdding] = useState(false);
	const direct = room.direct !== null;
	const mayChange = can.administer && !direct;
	const remove = useAction(async (m: RoomMember) => {
		await at.setMembers({ remove: [m.id] });
		say(t.members.removed);
		list.replace((v) => v.id === m.id, undefined);
	});
	return (
		<Card
			flush
			title={direct ? t.members.people : t.members.list}
			actions={
				mayChange && (
					<Button small onClick={() => setAdding(true)}>
						{t.members.add}
					</Button>
				)
			}
		>
			<Problem error={list.error} retry={list.reload} />
			<Problem error={remove.error} />
			{!list.items && !list.error && <p className="loading">{t.common.loading}</p>}
			{list.items?.length === 0 && <Empty title={t.members.nobody}>{direct ? t.members.nobodyLeft : t.members.nobodyHint}</Empty>}
			{list.items && list.items.length > 0 && (
				<Table label={direct ? t.members.people : t.members.list} head={[t.common.name, t.common.kind, t.members.role, t.members.joined, '']}>
					{list.items.map((m) => (
						<tr key={m.id}>
							<td className="name">
								<Link to={`${base}/participants/${m.id}`}>{m.name || m.id}</Link>
							</td>
							<td>{m.kind === null ? t.members.neverHere : m.kind === 'anon' ? t.people.anonymous : t.people.signedIn}</td>
							<td>{m.role === 'owner' ? <Badge tone="info">{t.members.owner}</Badge> : t.members.member}</td>
							<td className="num">
								<Time at={m.joinedAt} />
							</td>
							<td className="end">
								{mayChange && (
									<Button small look="quiet" busy={remove.busy} onClick={() => remove.run(m)}>
										{t.members.remove}
									</Button>
								)}
							</td>
						</tr>
					))}
				</Table>
			)}
			<More of={list} />
			{!direct && <p className="hint">{room.effective.access === 'open' ? t.members.openNote : t.members.tokenNote}</p>}
			{adding && <AddMembers room={room} onClose={() => setAdding(false)} onDone={list.reload} />}
		</Card>
	);
}

export const hasTalks = (b: Board) => (b.direct?.from || DirectFrom.OFF) !== DirectFrom.OFF;

/** Begins a conversation of participants, or finds the one they have, on a board that has such. */
export function TalkDialog({ people = [], board: at, onClose }: { people?: readonly string[]; board?: string; onClose: () => void }) {
	const admin = useAdmin();
	const { base, boards } = useArea();
	const able = (boards.data?.items ?? []).filter(hasTalks);
	const [board, setBoard] = useState(at ?? (able.length === 1 && able[0] ? uuid(able[0].id) : ''));
	const [typed, setTyped] = useState('');
	const [wrong, setWrong] = useState<{ board?: string; who?: string }>({});
	const all = [...new Set([...people, ...peopleOf(typed)])];
	const act = useAction(async () => {
		const { room, created } = await admin.board(board).openDirect(all);
		say(created ? t.talk.started : t.talk.found);
		navigate(`${base}/boards/${board}/room?name=${encodeURIComponent(room)}`);
	});
	return (
		<Dialog title={t.talk.title} onClose={onClose}>
			<form
				noValidate
				onSubmit={(e) => {
					e.preventDefault();
					const w = { board: board ? undefined : t.moderate.chooseBoard, who: all.length < 2 ? t.talk.two : undefined };
					setWrong(w);
					if (!w.board && !w.who) act.run();
				}}
			>
				<p>{t.talk.hint}</p>
				{!at && (
					<SelectField label={t.common.board} hint={t.talk.boardHint} value={board} error={wrong.board} onChange={(e) => setBoard(e.target.value)}>
						<option value="">{t.common.choose}</option>
						{able.map((b) => (
							<option key={uuid(b.id)} value={uuid(b.id)}>
								{b.name || b.alias}
							</option>
						))}
					</SelectField>
				)}
				<TextArea label={people.length ? t.talk.withWhom : t.members.who} hint={t.members.whoHint} error={wrong.who} value={typed} onChange={(e) => setTyped(e.target.value)} />
				<Note>{t.talk.after}</Note>
				<Problem error={act.error} />
				<div className="buttons">
					<Button onClick={onClose}>{t.common.cancel}</Button>
					<Button type="submit" look="primary" busy={act.busy}>
						{t.talk.act}
					</Button>
				</div>
			</form>
		</Dialog>
	);
}

function AddMembers({ room, onClose, onDone }: { room: AdminRoom; onClose: () => void; onDone: () => void }) {
	const admin = useAdmin();
	const [typed, setTyped] = useState('');
	const [owner, setOwner] = useState(false);
	const [wrong, setWrong] = useState<string>();
	const act = useAction(async () => {
		const role: MemberRole | undefined = owner ? 'owner' : undefined;
		const { added } = await admin.board(room.board).room(room.room).setMembers({ add: peopleOf(typed), ...(role ? { role } : {}) });
		say(t.members.added(added.length));
		onDone();
		onClose();
	});
	return (
		<Dialog title={t.members.addTitle} onClose={onClose}>
			<form
				noValidate
				onSubmit={(e) => {
					e.preventDefault();
					const n = peopleOf(typed).length;
					const bad = !n ? t.moderate.sayWho : n > most ? t.members.tooMany : undefined;
					setWrong(bad);
					if (!bad) act.run();
				}}
			>
				<TextArea label={t.members.who} hint={t.members.whoHint} error={wrong} value={typed} onChange={(e) => setTyped(e.target.value)} />
				<Check label={t.members.asOwner} hint={t.members.asOwnerHint} checked={owner} onChange={(e) => setOwner(e.target.checked)} />
				{room.effective.access === 'open' && <Note>{t.members.openNote}</Note>}
				<Problem error={act.error} />
				<div className="buttons">
					<Button onClick={onClose}>{t.common.cancel}</Button>
					<Button type="submit" look="primary" busy={act.busy}>
						{t.members.addAct}
					</Button>
				</div>
			</form>
		</Dialog>
	);
}
