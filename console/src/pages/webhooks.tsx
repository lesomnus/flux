import { useState } from 'react';
import type { Delivery, Webhook, WebhookKind } from '@lesomnus/flux-admin';
import { uuid } from '../api/ids.ts';
import { useAdmin, useArea } from '../context.tsx';
import { count } from '../format.ts';
import { t } from '../i18n/index.ts';
import { useAction, useEvery, useLoad, usePages } from '../load.ts';
import { navigate } from '../router.tsx';
import { useStaff } from '../staff.ts';
import { useLacks } from './billing.tsx';
import { Badge, Button, Card, Check, Confirm, Copy, Dialog, Empty, Facts, Link, Loading, More, Note, Problem, Read, say, SelectField, Snippet, Table, TextField, Time, Title } from '../ui/index.tsx';

const webhookKinds: readonly WebhookKind[] = ['message.created', 'message.held', 'report.opened', 'mention.created', 'ban.created', 'room.closed', 'room.deleted', 'notify', 'notify.digest'];

function State({ of }: { of: Webhook }) {
	if (of.disabled) return <Badge tone={of.disabledBy === 'failing' ? 'bad' : 'plain'}>{of.disabledBy === 'failing' ? t.webhooks.offFailing : t.common.off}</Badge>;
	return of.failingSince ? <Badge tone="warn">{t.webhooks.failing}</Badge> : <Badge tone="good">{t.webhooks.on}</Badge>;
}

const scope = (w: Webhook, name: (id: string) => string) => (w.board ? name(w.board) : t.people.allBoards);

export function Webhooks() {
	const admin = useAdmin();
	const { id, base, boardName } = useArea();
	const hooks = useLoad(`webhooks ${id}`, () => admin.tenant(id).webhooks());
	const [adding, setAdding] = useState(false);
	const lacks = useLacks()('webhooks');
	return (
		<>
			<Title
				sub={t.webhooks.sub}
				actions={
					<Button look="primary" disabled={!!lacks} onClick={() => setAdding(true)}>
						{t.webhooks.add}
					</Button>
				}
			>
				{t.webhooks.title}
			</Title>
			{lacks && <Note tone="warn">{lacks} {t.billing.noWebhooks}</Note>}
			<Card flush>
				<Read of={hooks}>
					{(items) =>
						items.length === 0 ? (
							<Empty title={t.webhooks.empty}>{t.webhooks.emptyHint}</Empty>
						) : (
							<Table label={t.webhooks.title} head={['URL', t.common.board, t.webhooks.kinds, t.webhooks.state]}>
								{items.map((w) => (
									<tr key={w.id}>
										<td className="name">
											<Link to={`${base}/webhooks/${w.id}`}>{w.url}</Link>
										</td>
										<td>{scope(w, boardName)}</td>
										<td>{w.kinds.map((k) => t.webhooks.kindNames[k] ?? k).join(', ')}</td>
										<td className="num">
											<State of={w} />
										</td>
									</tr>
								))}
							</Table>
						)
					}
				</Read>
			</Card>
			<p className="hint">{t.webhooks.limits}</p>
			{adding && <AddDialog onClose={() => setAdding(false)} onMade={hooks.reload} />}
		</>
	);
}

function AddDialog({ onClose, onMade }: { onClose: () => void; onMade: () => void }) {
	const admin = useAdmin();
	const { id, boards } = useArea();
	const [url, setUrl] = useState('');
	const [board, setBoard] = useState('');
	const [kinds, setKinds] = useState<WebhookKind[]>(['message.held', 'report.opened']);
	const [wrong, setWrong] = useState<{ url?: string; kinds?: string }>({});
	const [made, setMade] = useState<string>();
	const add = useAction(async () => {
		const w = await admin.tenant(id).addWebhook({ url: url.trim(), kinds, ...(board ? { board } : {}) });
		setMade(w.secret);
		onMade();
	});
	if (made)
		return (
			<Dialog title={t.webhooks.ready} onClose={onClose}>
				<div className="prose">
					<TextField label={t.keys.secret} readOnly value={made} />
					<div>
						<Copy text={made} />
					</div>
					<Note tone="warn" title={t.keys.copyNow}>
						{t.webhooks.secretHint}
					</Note>
					<div className="buttons">
						<Button look="primary" onClick={onClose}>
							{t.common.done}
						</Button>
					</div>
				</div>
			</Dialog>
		);
	return (
		<Dialog title={t.webhooks.add} onClose={onClose}>
			<form
				noValidate
				onSubmit={(e) => {
					e.preventDefault();
					const w = { url: /^https?:\/\/\S+$/.test(url.trim()) ? undefined : t.webhooks.badUrl, kinds: kinds.length ? undefined : t.webhooks.noKinds };
					setWrong(w);
					if (!w.url && !w.kinds) add.run();
				}}
			>
				<TextField label="URL" type="url" placeholder="https://www.example.com/flux" hint={t.webhooks.urlHint} error={wrong.url} value={url} onChange={(e) => setUrl(e.target.value)} />
				<SelectField label={t.common.board} value={board} onChange={(e) => setBoard(e.target.value)}>
					<option value="">{t.people.allBoards}</option>
					{boards.data?.items.map((b) => (
						<option key={uuid(b.id)} value={uuid(b.id)}>
							{b.name || b.alias}
						</option>
					))}
				</SelectField>
				<fieldset className="choices">
					<legend>{t.webhooks.kinds}</legend>
					{webhookKinds.map((k) => (
						<Check key={k} label={t.webhooks.kindNames[k]} hint={<code>{k}</code>} checked={kinds.includes(k)} onChange={(e) => setKinds(e.target.checked ? [...kinds, k] : kinds.filter((v) => v !== k))} />
					))}
					<p className="hint">{t.webhooks.notifyHint}</p>
					{wrong.kinds && <p className="wrong">{wrong.kinds}</p>}
				</fieldset>
				<Problem error={add.error} />
				<div className="buttons">
					<Button onClick={onClose}>{t.common.cancel}</Button>
					<Button type="submit" look="primary" busy={add.busy}>
						{t.webhooks.addAct}
					</Button>
				</div>
			</form>
		</Dialog>
	);
}

const tones = { delivered: 'good', failed: 'bad', dropped: 'bad', pending: 'plain' } as const;

function Outcome({ of }: { of: Delivery }) {
	return (
		<>
			<Badge tone={tones[of.state] ?? 'plain'}>{t.webhooks.states[of.state] ?? of.state}</Badge>
			{of.status !== null && <div className="hint">HTTP {of.status}</div>}
			{of.error && <div className="hint">{of.error}</div>}
			{of.state === 'pending' && of.nextAt && of.attempts > 0 && <div className="hint">{t.webhooks.nextTry(<Time at={of.nextAt} />)}</div>}
		</>
	);
}

export function WebhookPage({ id: hook }: { id: number }) {
	const admin = useAdmin();
	const { id, base, boardName } = useArea();
	const staff = useStaff();
	// There is no call for one; a tenant has 20 at most.
	const hooks = useLoad(`webhooks ${id}`, () => admin.tenant(id).webhooks());
	const list = usePages(`deliveries ${id} ${hook}`, (cursor) => admin.tenant(id).deliveries(hook, { cursor, limit: 50 }).page());
	useEvery(20_000, () => (list.items?.length ?? 0) <= 50 && !list.loading && list.reload());
	const [deleting, setDeleting] = useState(false);
	const w = hooks.data?.find((v) => v.id === hook);
	const test = useAction(async () => {
		const d = await admin.tenant(id).testWebhook(hook);
		say(d.state === 'delivered' ? t.webhooks.testWorked : t.webhooks.testFailed(d.error ?? ''));
		list.reload();
	});
	const turn = useAction(async (disabled: boolean) => {
		await admin.tenant(id).setWebhook(hook, { disabled });
		hooks.reload();
		say(t.common.saved);
	});
	if (!w)
		return (
			<>
				<Title above={<Link to={`${base}/webhooks`}>{t.webhooks.title}</Link>}>{t.webhooks.one}</Title>
				<Problem error={hooks.error} retry={hooks.reload} />
				{hooks.data ? <Empty title={t.webhooks.gone} /> : !hooks.error && <Loading />}
			</>
		);
	return (
		<>
			<Title
				above={<Link to={`${base}/webhooks`}>{t.webhooks.title}</Link>}
				badges={<State of={w} />}
				actions={
					<>
						<Button busy={test.busy} onClick={() => test.run()}>
							{t.webhooks.test}
						</Button>
						<Button busy={turn.busy} onClick={() => turn.run(!w.disabled)}>
							{w.disabled ? t.webhooks.turnOn : t.webhooks.turnOff}
						</Button>
						<Button onClick={() => setDeleting(true)}>{t.webhooks.deleteAsk}</Button>
					</>
				}
			>
				{w.url}
			</Title>
			<Problem error={test.error ?? turn.error} />
			{w.disabled && <Note tone="warn">{w.disabledBy === 'failing' ? t.webhooks.offFailingHint : t.webhooks.offHint}</Note>}
			<Card>
				<Facts
					items={[
						[t.common.board, scope(w, boardName)],
						[t.webhooks.kinds, w.kinds.map((k) => t.webhooks.kindNames[k] ?? k).join(', ')],
						[t.webhooks.failingSince, w.failingSince ? <Time at={w.failingSince} /> : t.webhooks.notFailing],
						[t.webhooks.dropped, count(w.dropped)],
						[t.common.by, staff(w.createdBy)],
						[t.common.created, <Time at={w.createdAt} />],
					]}
				/>
				<p className="hint">{t.webhooks.droppedHint}</p>
			</Card>
			<Card
				flush
				title={t.webhooks.deliveries}
				actions={
					<Button small onClick={list.reload} busy={list.loading}>
						{t.common.refresh}
					</Button>
				}
			>
				<Problem error={list.error} retry={list.reload} />
				{!list.items && !list.error && <Loading />}
				{list.items?.length === 0 && <Empty title={t.webhooks.noDeliveries}>{t.webhooks.noDeliveriesHint}</Empty>}
				{list.items && list.items.length > 0 && (
					<Table label={t.webhooks.deliveries} head={[t.common.when, t.common.kind, t.log.where, t.webhooks.attempts, t.webhooks.outcome]}>
						{list.items.map((d) => (
							<tr key={d.id}>
								<td className="num">
									<Time at={d.createdAt} />
								</td>
								<td title={d.kind}>{t.webhooks.kindNames[d.kind] ?? d.kind}</td>
								<td className="name">{d.board ? `${boardName(d.board)}${d.room ? ` / ${d.room}` : ''}` : <span className="faint">{t.people.allBoards}</span>}</td>
								<td className="num">{count(d.attempts)}</td>
								<td className="name">
									<Outcome of={d} />
								</td>
							</tr>
						))}
					</Table>
				)}
				<More of={list} />
			</Card>
			<Card title={t.webhooks.verify}>
				<p>{t.webhooks.verifyHint}</p>
				<Snippet label="Node.js" code={verifySnippet} />
				<p className="hint">{t.webhooks.promise}</p>
			</Card>
			{deleting && (
				<Confirm
					title={t.webhooks.deleteTitle}
					act={t.webhooks.deleteAct}
					onClose={() => setDeleting(false)}
					does={async () => {
						await admin.tenant(id).deleteWebhook(hook);
						say(t.webhooks.deleted);
						navigate(`${base}/webhooks`);
					}}
				>
					<p>{t.webhooks.deleteWarn}</p>
				</Confirm>
			)}
		</>
	);
}

/** That of docs/protocol.md, section 9. */
export const verifySnippet = `import { createHmac, timingSafeEqual } from 'node:crypto';

// rawBody is the bytes as they came, before any JSON.parse.
export function verify(secret, headers, rawBody) {
  const at = headers['flux-timestamp'];
  if (!(Math.abs(Date.now() / 1000 - at) <= 300)) return false; // an old one, replayed
  const want = Buffer.from('v1=' + createHmac('sha256', secret).update(at + '.').update(rawBody).digest('hex'));
  const got = Buffer.from(headers['flux-signature'] ?? '');
  return got.length === want.length && timingSafeEqual(got, want);
}
`;
