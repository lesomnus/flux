// Images with a name, for reactions and texts, of a board or of all of a tenant.

import { useState } from 'react';
import type { Emoji } from '@lesomnus/flux-admin';
import { Failure, failure } from '../api/failure.ts';
import { uuid } from '../api/ids.ts';
import { useAdmin, useArea } from '../context.tsx';
import { count, size } from '../format.ts';
import { t } from '../i18n/index.ts';
import { useAction, useLoad } from '../load.ts';
import { useStaff } from '../staff.ts';
import { Badge, Button, Card, Confirm, Empty, Field, Link, Problem, Read, say, Table, TextField, Time, Title } from '../ui/index.tsx';

const most = 200;
const mostBytes = 256 * 1024;
const types = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** A name that a file may have been meant to give. */
const nameOf = (file: string) =>
	file
		.replace(/\.[^.]*$/, '')
		.toLowerCase()
		.replace(/[^a-z0-9_]+/g, '_')
		.replace(/^_+|_+$/g, '')
		.slice(0, 32);

interface Source {
	setEmoji(name: string, image: Blob): Promise<Emoji>;
	deleteEmoji(name: string): Promise<void>;
}

/** Whether the server takes the image; how many pixels it has only the server looks at. */
const mistakeOf = (file?: File) => (!file ? t.emoji.noFile : !types.includes(file.type) ? t.emoji.badType : file.size > mostBytes ? t.emoji.tooBig : undefined);

function Add({ to, had, onDone }: { to: Source; had: readonly Emoji[]; onDone: () => void }) {
	const [name, setName] = useState('');
	const [file, setFile] = useState<File>();
	const [wrong, setWrong] = useState<{ name?: string; file?: string }>({});
	const [round, setRound] = useState(0);
	const there = had.some((e) => e.name === name);
	const add = useAction(async () => {
		if (!file) return;
		await to.setEmoji(name, file).catch((e) => {
			const { code } = failure(e);
			throw code === 'forbidden' ? new Failure(code, t.emoji.noStore) : e;
		});
		say(t.emoji.added(name));
		setName('');
		setFile(undefined);
		setRound(round + 1); // which empties the field of the file
		onDone();
	});
	return (
		<Card title={t.emoji.add}>
			<form
				className="narrow"
				noValidate
				onSubmit={(e) => {
					e.preventDefault();
					const w = { name: /^[a-z0-9_]{2,32}$/.test(name) ? undefined : t.emoji.badName, file: mistakeOf(file) ?? (!there && had.length >= most ? t.emoji.full : undefined) };
					setWrong(w);
					if (!w.name && !w.file) add.run();
				}}
			>
				<Field key={round} label={t.emoji.image} hint={t.emoji.imageHint} error={wrong.file}>
					{(p) => (
						<input
							type="file"
							accept={types.join(',')}
							{...p}
							onChange={(e) => {
								const f = e.target.files?.[0];
								setFile(f);
								setWrong({ ...wrong, file: f && mistakeOf(f) });
								if (f && !name) setName(nameOf(f.name));
							}}
						/>
					)}
				</Field>
				<TextField label={t.common.name} hint={there ? t.emoji.replaces : t.emoji.nameHint} error={wrong.name} spellCheck={false} value={name} onChange={(e) => setName(e.target.value)} />
				<Problem error={add.error} />
				<div className="buttons">
					<Button type="submit" look="primary" busy={add.busy}>
						{there ? t.emoji.replaceAct : t.emoji.addAct}
					</Button>
				</div>
			</form>
		</Card>
	);
}

function Listed({ items, from, onDone }: { items: readonly Emoji[]; from?: Source; onDone?: () => void }) {
	const staff = useStaff();
	const [gone, setGone] = useState<Emoji>();
	return (
		<>
			<Table label={t.emoji.title} head={[t.emoji.image, t.common.name, t.emoji.size, t.common.by, t.common.created, ...(from ? [''] : [])]}>
				{items.map((e) => (
					<tr key={e.name}>
						<td>{e.url ? <img className="emoji" src={e.url} alt="" /> : null}</td>
						<td className="name">
							<code>:{e.name}:</code>
						</td>
						<td className="num">
							{e.width}×{e.height}, {size(e.size)}
						</td>
						<td>{staff(e.createdBy ?? '')}</td>
						<td className="num">
							<Time at={e.createdAt} />
						</td>
						{from && (
							<td className="end">
								<Button small look="quiet" aria-label={t.emoji.deleteOf(e.name)} onClick={() => setGone(e)}>
									{t.common.delete}
								</Button>
							</td>
						)}
					</tr>
				))}
			</Table>
			{gone && from && (
				<Confirm
					title={t.emoji.deleteTitle(gone.name)}
					act={t.common.delete}
					onClose={() => setGone(undefined)}
					does={async () => {
						await from.deleteEmoji(gone.name);
						say(t.emoji.deleted);
						onDone?.();
					}}
				>
					<p>{t.emoji.deleteHint}</p>
				</Confirm>
			)}
		</>
	);
}

export function BoardEmoji({ board }: { board: string }) {
	const admin = useAdmin();
	const { base } = useArea();
	const at = admin.board(board);
	const list = useLoad(`emoji ${board}`, () => at.emoji());
	return (
		<Read of={list}>
			{(all) => {
				const own = all.filter((e) => !e.shared);
				const shared = all.filter((e) => e.shared);
				return (
					<>
						<Add to={at} had={own} onDone={list.reload} />
						<Card flush title={t.emoji.ofBoard(count(own.length), count(most))}>
							{own.length ? <Listed items={own} from={at} onDone={list.reload} /> : <Empty title={t.emoji.empty}>{t.emoji.emptyHint}</Empty>}
						</Card>
						<Card flush title={<>{t.emoji.shared} <Badge>{count(shared.length)}</Badge></>} actions={<Link to={`${base}/emoji`}>{t.emoji.manage}</Link>}>
							{shared.length ? <Listed items={shared} /> : <Empty title={t.emoji.empty} />}
						</Card>
					</>
				);
			}}
		</Read>
	);
}

export function TenantEmoji() {
	const admin = useAdmin();
	const { id, boards, base } = useArea();
	const at = admin.tenant(id);
	// The list of a tenant has no pictures: a URL is of a board, and any of them has those of all.
	const first = boards.data?.items[0];
	const list = useLoad(`emoji of ${id} ${first ? uuid(first.id) : ''}`, async () => {
		const [all, seen] = await Promise.all([at.emoji(), first ? admin.board(uuid(first.id)).emoji().catch(() => []) : []]);
		const urls = new Map(seen.filter((e) => e.shared).map((e) => [e.name, e.url]));
		return all.map((e) => ({ ...e, url: e.url ?? urls.get(e.name) }));
	});
	return (
		<>
			<Title above={<Link to={`${base}/boards`}>{t.boards.title}</Link>} sub={t.emoji.sub}>
				{t.emoji.shared}
			</Title>
			<Read of={list}>
				{(all) => (
					<>
						<Add to={at} had={all} onDone={list.reload} />
						<Card flush title={t.emoji.ofTenant(count(all.length), count(most))}>
							{all.length ? <Listed items={all} from={at} onDone={list.reload} /> : <Empty title={t.emoji.empty}>{t.emoji.emptyHint}</Empty>}
						</Card>
					</>
				)}
			</Read>
		</>
	);
}
