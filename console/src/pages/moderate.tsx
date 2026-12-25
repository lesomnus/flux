// The dialogs of moderation, opened from a room, a participant and the lists.

import { useState } from 'react';
import type { Ban, Event, Grant, Subject } from '../api/admin.ts';
import { uuid } from '../api/ids.ts';
import { useAdmin, useArea } from '../context.tsx';
import { text } from '../limits.ts';
import { useAction } from '../load.ts';
import { Button, Choices, Confirm, Dialog, Note, Problem, say, SelectField, TextField } from '../ui/index.tsx';

/** Where something was seen: what a ban may be narrowed to. */
export interface Place {
	board?: string;
	room?: string;
}

const lasting = { '': 'Until it is lifted', '3600': '1 hour', '86400': '1 day', '604800': '7 days', '2592000': '30 days', custom: 'Until a time…' };

function Who({ value, onChange, error }: { value: { by: 'participant' | 'user'; id: string }; onChange: (v: { by: 'participant' | 'user'; id: string }) => void; error?: string }) {
	return (
		<>
			<Choices
				legend="Who"
				options={[
					{ value: 'user' as const, label: 'A user of your site', hint: 'By your own id of them, the sub of their user tokens. They need not have been here yet.' },
					{ value: 'participant' as const, label: 'A participant', hint: 'By the id shown beside what they wrote.' },
				]}
				value={value.by}
				onChange={(by) => onChange({ by, id: '' })}
			/>
			<TextField label={value.by === 'user' ? 'User id' : 'Participant id'} placeholder={value.by === 'user' ? undefined : 'p_…'} value={value.id} error={error} onChange={(e) => onChange({ ...value, id: e.target.value })} />
		</>
	);
}

const subject = (v: { by: 'participant' | 'user'; id: string }): Subject => (v.by === 'user' ? { user: v.id } : { participant: v.id.trim() });
const unnamed = (v: { by: 'participant' | 'user'; id: string }) => (!v.id.trim() ? 'Say who.' : v.by === 'participant' && !/^p_[a-z0-9]{26}$/i.test(v.id.trim()) ? 'A participant id is p_ and 26 characters.' : undefined);

export function BanDialog({ of, name, kind: first = 'ban', at = {}, onClose, onDone }: { of?: string; name?: string; kind?: Ban['kind']; at?: Place; onClose: () => void; onDone?: (b: Ban) => void }) {
	const admin = useAdmin();
	const { id, boards, boardName } = useArea();
	const [who, setWho] = useState<{ by: 'participant' | 'user'; id: string }>(of ? { by: 'participant', id: of } : { by: 'user', id: '' });
	const [kind, setKind] = useState<Ban['kind']>(first);
	const [scope, setScope] = useState<'room' | 'board' | 'tenant'>(at.room ? 'room' : at.board ? 'board' : 'tenant');
	const [board, setBoard] = useState(at.board ?? '');
	const [lasts, setLasts] = useState<keyof typeof lasting>('');
	const [until, setUntil] = useState('');
	const [reason, setReason] = useState('');
	const [wrong, setWrong] = useState<{ who?: string; board?: string; until?: string }>({});
	const act = useAction(async () => {
		const expires = lasts === 'custom' ? new Date(until) : lasts ? new Date(Date.now() + Number(lasts) * 1000) : undefined;
		const b = await admin.ban(id, {
			...subject(who),
			kind,
			...(scope === 'tenant' ? {} : { board }),
			...(scope === 'room' ? { room: at.room } : {}),
			...(reason ? { reason } : {}),
			...(expires ? { expires_at: expires.toISOString() } : {}),
		});
		say(kind === 'ban' ? 'Banned.' : 'Muted.');
		onDone?.(b);
		onClose();
	});
	return (
		<Dialog title={of ? `Ban or mute ${name ?? of}` : 'Ban or mute somebody'} onClose={onClose}>
			<form
				noValidate
				onSubmit={(e) => {
					e.preventDefault();
					const w = {
						who: unnamed(who),
						board: scope !== 'tenant' && !board ? 'Choose a board.' : undefined,
						until: lasts === 'custom' && !(new Date(until).getTime() > Date.now()) ? 'A time that is yet to come.' : undefined,
					};
					setWrong(w);
					if (!w.who && !w.board && !w.until) act.run();
				}}
			>
				{!of && <Who value={who} onChange={setWho} error={wrong.who} />}
				<Choices
					legend="What"
					options={[
						{ value: 'mute' as const, label: 'Mute', hint: text.mute },
						{ value: 'ban' as const, label: 'Ban', hint: text.ban },
					]}
					value={kind}
					onChange={setKind}
				/>
				<Choices
					legend="Where"
					options={[
						...(at.room ? [{ value: 'room' as const, label: `This room, ${at.room}` }] : []),
						{ value: 'board' as const, label: at.board ? `This whole board, ${boardName(at.board)}` : 'One board' },
						{ value: 'tenant' as const, label: 'All your boards' },
					]}
					value={scope}
					onChange={setScope}
				/>
				{scope === 'board' && !at.board && (
					<SelectField label="Board" value={board} error={wrong.board} onChange={(e) => setBoard(e.target.value)}>
						<option value="">Choose…</option>
						{boards.data?.items.map((b) => (
							<option key={uuid(b.id)} value={uuid(b.id)}>
								{b.name || b.alias}
							</option>
						))}
					</SelectField>
				)}
				<SelectField label="For how long" value={lasts} onChange={(e) => setLasts(e.target.value as keyof typeof lasting)}>
					{(Object.keys(lasting) as (keyof typeof lasting)[])
						.sort((a, b) => Number(a || Number.MAX_VALUE) - Number(b || Number.MAX_VALUE))
						.map((v) => (
							<option key={v} value={v}>
								{lasting[v]}
							</option>
						))}
				</SelectField>
				{lasts === 'custom' && <TextField type="datetime-local" label="Until" value={until} error={wrong.until} onChange={(e) => setUntil(e.target.value)} />}
				<TextField label="Reason" hint="For your staff. The participant is not shown it." maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
				<Note>
					<p>{text.banLimit}</p>
					<p>{text.banAnon}</p>
				</Note>
				<Problem error={act.error} />
				<div className="buttons">
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" look="danger" busy={act.busy}>
						{kind === 'ban' ? 'Ban' : 'Mute'}
					</Button>
				</div>
			</form>
		</Dialog>
	);
}

export function GrantDialog({ of, name, at = {}, onClose, onDone }: { of?: string; name?: string; at?: Place; onClose: () => void; onDone?: (g: Grant) => void }) {
	const admin = useAdmin();
	const { id, boards } = useArea();
	const [who, setWho] = useState<{ by: 'participant' | 'user'; id: string }>(of ? { by: 'participant', id: of } : { by: 'user', id: '' });
	const [role, setRole] = useState<Grant['role']>('writer');
	const [board, setBoard] = useState(at.board ?? '');
	const [room, setRoom] = useState(at.room ?? '');
	const [wrong, setWrong] = useState<{ who?: string; board?: string }>({});
	const act = useAction(async () => {
		const g = await admin.grant(id, { ...subject(who), role, board, ...(room ? { room } : {}) });
		say('The role is granted.');
		onDone?.(g);
		onClose();
	});
	return (
		<Dialog title={of ? `Give ${name ?? of} a role` : 'Give somebody a role'} onClose={onClose}>
			<form
				noValidate
				onSubmit={(e) => {
					e.preventDefault();
					const w = { who: unnamed(who), board: board ? undefined : 'Choose a board.' };
					setWrong(w);
					if (!w.who && !w.board) act.run();
				}}
			>
				{!of && <Who value={who} onChange={setWho} error={wrong.who} />}
				<Choices
					legend="Role"
					options={[
						{ value: 'writer' as const, label: 'Writer', hint: 'May write where only writers may, such as an announcement room.' },
						{ value: 'moderator' as const, label: 'Moderator', hint: 'That, and may remove anybody’s message, on your site. It is not a role of this console.' },
					]}
					value={role}
					onChange={setRole}
				/>
				<SelectField label="Board" value={board} error={wrong.board} onChange={(e) => setBoard(e.target.value)}>
					<option value="">Choose…</option>
					{boards.data?.items.map((b) => (
						<option key={uuid(b.id)} value={uuid(b.id)}>
							{b.name || b.alias}
						</option>
					))}
				</SelectField>
				<TextField label="Room" hint="Its exact name. Empty is every room of the board." value={room} onChange={(e) => setRoom(e.target.value)} />
				<p className="hint">{text.grant}</p>
				<Problem error={act.error} />
				<div className="buttons">
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" look="primary" busy={act.busy}>
						Give the role
					</Button>
				</div>
			</form>
		</Dialog>
	);
}

export function RedactDialog({ board, room, event, onClose, onDone }: { board: string; room: string; event: Event; onClose: () => void; onDone: () => void }) {
	const admin = useAdmin();
	const [reason, setReason] = useState('');
	return (
		<Confirm
			title="Remove this message?"
			act="Remove"
			onClose={onClose}
			does={async () => {
				await admin.redact(board, room, event.id, reason || undefined);
				say('Removed.');
				onDone();
			}}
		>
			{event.body && <blockquote className="hint">{event.body.length > 200 ? `${event.body.slice(0, 200)}…` : event.body}</blockquote>}
			<p>{text.redact}</p>
			<TextField label="Reason" hint="For the staff log alone." maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
		</Confirm>
	);
}

export function LiftDialog({ ban, onClose, onDone }: { ban: Ban; onClose: () => void; onDone: () => void }) {
	const admin = useAdmin();
	const { id } = useArea();
	return (
		<Confirm
			title={`Lift the ${ban.kind}?`}
			act={`Lift the ${ban.kind}`}
			danger={false}
			onClose={onClose}
			does={async () => {
				await admin.lift(id, ban.id);
				say('Lifted.');
				onDone();
			}}
		>
			<p>{ban.name ?? ban.participant} can write again wherever nothing else keeps them from it.</p>
		</Confirm>
	);
}

export function RevokeDialog({ grant, onClose, onDone }: { grant: Grant; onClose: () => void; onDone: () => void }) {
	const admin = useAdmin();
	const { id } = useArea();
	return (
		<Confirm
			title={`Take the role ${grant.role} away?`}
			act="Take it away"
			onClose={onClose}
			does={async () => {
				await admin.revoke(id, grant.id);
				say('The role is taken away.');
				onDone();
			}}
		>
			<p>{grant.name ?? grant.participant} loses what was granted here. A role in their user token is your site’s to take away.</p>
		</Confirm>
	);
}
