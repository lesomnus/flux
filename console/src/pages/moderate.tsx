// The dialogs of moderation, opened from a room, a participant and the lists.

import { useState } from 'react';
import { Anonymity } from '../../gen/app/board_pb.js';
import type { AdminEvent, Ban, Grant, Subject } from '@lesomnus/flux-admin';
import { uuid } from '../api/ids.ts';
import { useAdmin, useArea } from '../context.tsx';
import { t } from '../i18n/index.ts';
import { useAction } from '../load.ts';
import { Button, Choices, Confirm, Dialog, Note, Problem, say, SelectField, TextField } from '../ui/index.tsx';

/** Where something was seen: what a ban may be narrowed to. */
export interface Place {
	board?: string;
	room?: string;
}

const lasting = () => ({ '': t.moderate.untilLifted, '3600': t.moderate.hour, '86400': t.moderate.day, '604800': t.moderate.week, '2592000': t.moderate.month, custom: t.moderate.custom });
type Lasting = keyof ReturnType<typeof lasting>;

/** When a ban ends: what was chosen, and nothing for never. */
export interface Ending {
	lasts: Lasting;
	until: string;
}
export const noEnd: Ending = { lasts: '', until: '' };
export const endOf = ({ lasts, until }: Ending) => (lasts === 'custom' ? new Date(until) : lasts ? new Date(Date.now() + Number(lasts) * 1000) : undefined);
export const badEnd = ({ lasts, until }: Ending) => (lasts === 'custom' && !(new Date(until).getTime() > Date.now()) ? t.moderate.future : undefined);

export function HowLong({ value, onChange, error }: { value: Ending; onChange: (v: Ending) => void; error?: string }) {
	return (
		<>
			<SelectField label={t.moderate.howLong} value={value.lasts} onChange={(e) => onChange({ ...value, lasts: e.target.value as Lasting })}>
				{(Object.entries(lasting()) as [Lasting, string][])
					.sort(([a], [b]) => (Number(a) || Number.MAX_VALUE) - (Number(b) || Number.MAX_VALUE))
					.map(([v, label]) => (
						<option key={v} value={v}>
							{label}
						</option>
					))}
			</SelectField>
			{value.lasts === 'custom' && <TextField type="datetime-local" label={t.moderate.until} value={value.until} error={error} onChange={(e) => onChange({ ...value, until: e.target.value })} />}
		</>
	);
}

function Who({ value, onChange, error }: { value: { by: 'participant' | 'user'; id: string }; onChange: (v: { by: 'participant' | 'user'; id: string }) => void; error?: string }) {
	return (
		<>
			<Choices
				legend={t.common.who}
				options={[
					{ value: 'user' as const, label: t.moderate.aUser, hint: t.moderate.aUserHint },
					{ value: 'participant' as const, label: t.moderate.aParticipant, hint: t.moderate.aParticipantHint },
				]}
				value={value.by}
				onChange={(by) => onChange({ by, id: '' })}
			/>
			<TextField label={value.by === 'user' ? t.moderate.userId : t.moderate.participantId} placeholder={value.by === 'user' ? undefined : 'p_…'} value={value.id} error={error} onChange={(e) => onChange({ ...value, id: e.target.value })} />
		</>
	);
}

const subject = (v: { by: 'participant' | 'user'; id: string }): Subject => (v.by === 'user' ? { user: v.id } : { participant: v.id.trim() });

/** Who the page of a participant is about: an id, or `user:` and the site's own. */
const whoOf = (of?: string) => (!of || of.startsWith('user:') ? { by: 'user' as const, id: of?.slice(5) ?? '' } : { by: 'participant' as const, id: of });
const unnamed = (v: { by: 'participant' | 'user'; id: string }) => (!v.id.trim() ? t.moderate.sayWho : v.by === 'participant' && !/^p_[a-z0-9]{26}$/i.test(v.id.trim()) ? t.moderate.badParticipant : undefined);

export function BanDialog({ of, name, kind: first = 'ban', at = {}, onClose, onDone }: { of?: string; name?: string; kind?: Ban['kind']; at?: Place; onClose: () => void; onDone?: (b: Ban) => void }) {
	const admin = useAdmin();
	const { id, boards, boardName } = useArea();
	const [who, setWho] = useState<{ by: 'participant' | 'user'; id: string }>(whoOf(of));
	const [kind, setKind] = useState<Ban['kind']>(first);
	const [scope, setScope] = useState<'room' | 'board' | 'tenant'>(at.room ? 'room' : at.board ? 'board' : 'tenant');
	const [board, setBoard] = useState(at.board ?? '');
	const [ending, setEnding] = useState(noEnd);
	const [reason, setReason] = useState('');
	const [wrong, setWrong] = useState<{ who?: string; board?: string; until?: string }>({});
	const sessions = (boards.data?.items ?? []).filter((b) => b.anonymity === Anonymity.SESSION).map((b) => uuid(b.id));
	const eachSession = scope === 'tenant' ? sessions.length > 0 : sessions.includes(board);
	const act = useAction(async () => {
		const expires = endOf(ending);
		const input = {
			...subject(who),
			...(scope === 'tenant' ? {} : { board }),
			...(reason ? { reason } : {}),
			...(expires ? { expiresAt: expires } : {}),
		};
		const b = await (kind === 'shadow' ? admin.tenant(id).shadowBan(input) : admin.tenant(id)[kind]({ ...input, ...(scope === 'room' ? { room: at.room } : {}) }));
		say(t.moderate.did[kind]);
		onDone?.(b);
		onClose();
	});
	return (
		<Dialog title={of ? t.moderate.titleOf(name ?? of) : t.moderate.title} onClose={onClose}>
			<form
				noValidate
				onSubmit={(e) => {
					e.preventDefault();
					const w = {
						who: unnamed(who),
						board: scope !== 'tenant' && !board ? t.moderate.chooseBoard : undefined,
						until: badEnd(ending),
					};
					setWrong(w);
					if (!w.who && !w.board && !w.until) act.run();
				}}
			>
				{!of && <Who value={who} onChange={setWho} error={wrong.who} />}
				<Choices
					legend={t.common.kind}
					options={[
						{ value: 'mute' as const, label: t.moderate.mute, hint: t.moderate.muteHint },
						{ value: 'ban' as const, label: t.moderate.ban, hint: t.moderate.banHint },
						{ value: 'shadow' as const, label: t.moderate.shadow, hint: t.moderate.shadowHint },
					]}
					value={kind}
					onChange={(v) => {
						setKind(v);
						if (v === 'shadow' && scope === 'room') setScope('board'); // there is none of a room
					}}
				/>
				<Choices
					legend={t.common.where}
					options={[
						...(at.room && kind !== 'shadow' ? [{ value: 'room' as const, label: t.moderate.thisRoom(at.room) }] : []),
						{ value: 'board' as const, label: at.board ? t.moderate.thisBoard(boardName(at.board)) : t.moderate.oneBoard },
						{ value: 'tenant' as const, label: t.moderate.allBoards },
					]}
					value={scope}
					onChange={setScope}
				/>
				{scope === 'board' && !at.board && (
					<SelectField label={t.common.board} value={board} error={wrong.board} onChange={(e) => setBoard(e.target.value)}>
						<option value="">{t.common.choose}</option>
						{boards.data?.items.map((b) => (
							<option key={uuid(b.id)} value={uuid(b.id)}>
								{b.name || b.alias}
							</option>
						))}
					</SelectField>
				)}
				<HowLong value={ending} onChange={setEnding} error={wrong.until} />
				<TextField label={t.common.reason} hint={t.moderate.reasonHint} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
				{eachSession && (
					<Note tone="warn" title={scope === 'tenant' ? t.moderate.sessionSome : t.moderate.sessionTitle}>
						{t.moderate.sessionHint}
					</Note>
				)}
				{kind === 'shadow' && (
					<Note tone="warn" title={t.moderate.shadowTitle}>
						<ul>
							{t.moderate.shadowLimits.map((v) => (
								<li key={v}>{v}</li>
							))}
						</ul>
					</Note>
				)}
				<Note>
					{kind !== 'shadow' && <p>{t.moderate.reading}</p>}
					{(!eachSession || scope === 'tenant') && <p>{t.moderate.anonymous}</p>}
				</Note>
				<Problem error={act.error} />
				<div className="buttons">
					<Button onClick={onClose}>{t.common.cancel}</Button>
					<Button type="submit" look="danger" busy={act.busy}>
						{t.moderate[kind]}
					</Button>
				</div>
			</form>
		</Dialog>
	);
}

export function GrantDialog({ of, name, at = {}, onClose, onDone }: { of?: string; name?: string; at?: Place; onClose: () => void; onDone?: (g: Grant) => void }) {
	const admin = useAdmin();
	const { id, boards } = useArea();
	const [who, setWho] = useState<{ by: 'participant' | 'user'; id: string }>(whoOf(of));
	const [role, setRole] = useState<Grant['role']>('writer');
	const [board, setBoard] = useState(at.board ?? '');
	const [room, setRoom] = useState(at.room ?? '');
	const [wrong, setWrong] = useState<{ who?: string; board?: string }>({});
	const act = useAction(async () => {
		const g = await admin.tenant(id).grant({ ...subject(who), role, board, ...(room ? { room } : {}) });
		say(t.moderate.granted);
		onDone?.(g);
		onClose();
	});
	return (
		<Dialog title={of ? t.moderate.grantTitleOf(name ?? of) : t.moderate.grantTitle} onClose={onClose}>
			<form
				noValidate
				onSubmit={(e) => {
					e.preventDefault();
					const w = { who: unnamed(who), board: board ? undefined : t.moderate.chooseBoard };
					setWrong(w);
					if (!w.who && !w.board) act.run();
				}}
			>
				{!of && <Who value={who} onChange={setWho} error={wrong.who} />}
				<Choices
					legend={t.moderate.role}
					options={[
						{ value: 'writer' as const, label: t.moderate.writer, hint: t.moderate.writerHint },
						{ value: 'moderator' as const, label: t.moderate.moderator, hint: t.moderate.moderatorHint },
					]}
					value={role}
					onChange={setRole}
				/>
				<SelectField label={t.common.board} value={board} error={wrong.board} onChange={(e) => setBoard(e.target.value)}>
					<option value="">{t.common.choose}</option>
					{boards.data?.items.map((b) => (
						<option key={uuid(b.id)} value={uuid(b.id)}>
							{b.name || b.alias}
						</option>
					))}
				</SelectField>
				<TextField label={t.common.room} hint={t.moderate.roomHint} value={room} onChange={(e) => setRoom(e.target.value)} />
				<p className="hint">{t.moderate.grantHint}</p>
				<Problem error={act.error} />
				<div className="buttons">
					<Button onClick={onClose}>{t.common.cancel}</Button>
					<Button type="submit" look="primary" busy={act.busy}>
						{t.moderate.grantAct}
					</Button>
				</div>
			</form>
		</Dialog>
	);
}

export function RedactDialog({ board, room, event, onClose, onDone }: { board: string; room: string; event: AdminEvent; onClose: () => void; onDone: () => void }) {
	const admin = useAdmin();
	const [reason, setReason] = useState('');
	return (
		<Confirm
			title={t.moderate.removeTitle}
			act={t.rooms.remove}
			onClose={onClose}
			does={async () => {
				await admin.board(board).room(room).redact(event, { reason: reason || undefined });
				say(t.moderate.removed);
				onDone();
			}}
		>
			{event.body && <blockquote className="hint">{event.body.length > 200 ? `${event.body.slice(0, 200)}…` : event.body}</blockquote>}
			<p>{t.moderate.removeWarn}</p>
			<TextField label={t.common.reason} hint={t.moderate.removeReasonHint} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
		</Confirm>
	);
}

export function LiftDialog({ ban, onClose, onDone }: { ban: Ban; onClose: () => void; onDone: () => void }) {
	const admin = useAdmin();
	const { id } = useArea();
	return (
		<Confirm
			title={t.moderate.liftTitle[ban.kind]}
			act={t.moderate.liftAct[ban.kind]}
			danger={false}
			onClose={onClose}
			does={async () => {
				await admin.tenant(id).unban(ban);
				say(t.moderate.lifted);
				onDone();
			}}
		>
			<p>{t.moderate.liftHint(ban.name ?? ban.participant)}</p>
			{ban.kind === 'shadow' && <p>{t.moderate.liftShadow}</p>}
		</Confirm>
	);
}

export function RevokeDialog({ grant, onClose, onDone }: { grant: Grant; onClose: () => void; onDone: () => void }) {
	const admin = useAdmin();
	const { id } = useArea();
	return (
		<Confirm
			title={t.moderate.revokeTitle(grant.role)}
			act={t.moderate.revokeAct}
			onClose={onClose}
			does={async () => {
				await admin.tenant(id).revoke(grant);
				say(t.moderate.revoked);
				onDone();
			}}
		>
			<p>{t.moderate.revokeHint(grant.name ?? grant.participant)}</p>
		</Confirm>
	);
}
