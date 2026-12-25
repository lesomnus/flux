import { useId, useState } from 'react';
import type { Board } from '../../gen/app/board_pb.js';
import { KeyAlg, type OperatorKey } from '../../gen/app/operator_key_pb.js';
import type { OperatorKeyIssueResponse } from '../../gen/app/operator_key_svc_pb.js';
import { byId, dateOf, everything, mostRows } from '../api/control.ts';
import { uuid } from '../api/ids.ts';
import { useApp, useArea } from '../context.tsx';
import { count } from '../format.ts';
import { t } from '../i18n/index.ts';
import { useAction, useLoad } from '../load.ts';
import { Badge, Button, Card, Check, Choices, Confirm, Dialog, Empty, Field, Id, Note, Problem, Read, say, Snippet, Table, TextArea, TextField, Time, Title } from '../ui/index.tsx';

const algs = { [KeyAlg.EDDSA]: 'EdDSA', [KeyAlg.ES256]: 'ES256', [KeyAlg.RS256]: 'RS256', [KeyAlg.HS256]: 'HS256', [KeyAlg.UNSPECIFIED]: '—' };

export function Keys() {
	const { control, can } = useApp();
	const { id, boardName } = useArea();
	const keys = useLoad(`keys ${id}`, () => everything((after) => control.key.list({ filters: [{ tenant: byId(id) }], size: 100, after })));
	const [open, setOpen] = useState<{ what: 'issue' } | { what: 'rename' | 'revoke'; key: OperatorKey }>();
	const close = () => setOpen(undefined);
	return (
		<>
			<Title
				sub={t.keys.sub}
				actions={
					can.issueKey && (
						<Button look="primary" onClick={() => setOpen({ what: 'issue' })}>
							{t.keys.add}
						</Button>
					)
				}
			>
				{t.keys.title}
			</Title>
			<Card flush>
				<Read of={keys}>
					{({ items }) =>
						items.length === 0 ? (
							<Empty title={t.keys.empty}>{t.keys.emptyHint}</Empty>
						) : (
							<Table label={t.keys.title} head={[t.common.name, t.keys.algorithm, t.keys.boards, t.keys.kid, t.common.created, '']}>
								{items.map((k) => (
									<tr key={uuid(k.id)}>
										<td className="name">{k.name || <span className="faint">{t.keys.unnamed}</span>}</td>
										<td>
											<Badge>{algs[k.alg]}</Badge>
										</td>
										<td className="name">{k.boards.length ? k.boards.map(boardName).join(', ') : t.keys.allBoards}</td>
										<td>
											<Id id={uuid(k.id)} />
										</td>
										<td className="num">
											<Time at={dateOf(k.dateCreated)} />
										</td>
										<td className="end">
											{can.renameKey && (
												<Button small look="quiet" onClick={() => setOpen({ what: 'rename', key: k })}>
													{t.keys.rename}
												</Button>
											)}
											{can.eraseKey && (
												<Button small look="quiet" onClick={() => setOpen({ what: 'revoke', key: k })}>
													{t.keys.revoke}
												</Button>
											)}
										</td>
									</tr>
								))}
							</Table>
						)
					}
				</Read>
			</Card>
			<Signing keyed={keys.data?.items.at(-1)} />
			{open?.what === 'issue' && <Issue onClose={close} onIssued={keys.reload} />}
			{open?.what === 'rename' && <Rename of={open.key} onClose={close} onDone={keys.reload} />}
			{open?.what === 'revoke' && (
				<Confirm
					title={t.keys.revokeTitle(open.key.name)}
					act={t.keys.revokeAct}
					onClose={close}
					does={async () => {
						await control.key.erase({ key: { case: 'id', value: open.key.id } });
						keys.reload();
						say(t.keys.revoked);
					}}
				>
					<p>{t.keys.revokeWarn}</p>
					<p className="hint">{t.keys.revokeHint}</p>
				</Confirm>
			)}
		</>
	);
}

export function Issue({ onClose, onIssued }: { onClose: () => void; onIssued: () => void }) {
	const { control } = useApp();
	const { id, boards } = useArea();
	const [name, setName] = useState('');
	const [only, setOnly] = useState<string[]>([]);
	const [alg, setAlg] = useState<KeyAlg>(KeyAlg.EDDSA);
	const [pem, setPem] = useState('');
	const [wrong, setWrong] = useState('');
	const [made, setMade] = useState<OperatorKeyIssueResponse>();
	const shared = alg === KeyAlg.HS256;
	const issue = useAction(async () => {
		setMade(await control.key.issue({ tenant: byId(id), name, alg, boards: only, ...(shared ? {} : { publicKey: pem.trim() }) }));
		onIssued();
	});

	if (made) {
		return (
			<Dialog title={t.keys.ready} onClose={onClose}>
				<div className="prose">
					<Field label={t.keys.kid}>{(p) => <input {...p} readOnly value={made.kid} />}</Field>
					{made.secret && (
						<>
							<Field label={t.keys.secret} hint={t.keys.secretHint}>
								{(p) => <input {...p} readOnly value={made.secret} />}
							</Field>
							<Note tone="warn" title={t.keys.copyNow}>
								{t.keys.copyNowHint}
							</Note>
						</>
					)}
					<Snippet label={t.keys.signWith} code={signing(made.kid, alg)} />
					<div className="buttons">
						<Button onClick={() => navigator.clipboard.writeText(made.secret || made.kid).then(() => say(t.keys.wasCopied), () => say(t.common.copyFailed))}>{made.secret ? t.keys.copySecret : t.keys.copyKid}</Button>
						<Button look="primary" onClick={onClose}>
							{t.common.done}
						</Button>
					</div>
				</div>
			</Dialog>
		);
	}
	return (
		<Dialog title={t.keys.add} onClose={onClose}>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					const bad = /PRIVATE KEY/.test(pem) ? t.keys.isPrivate : !/BEGIN PUBLIC KEY/.test(pem) ? t.keys.notPem : '';
					setWrong(shared ? '' : bad);
					if (shared || !bad) issue.run();
				}}
			>
				<TextField label={t.common.name} hint={t.keys.nameHint} value={name} onChange={(e) => setName(e.target.value)} />
				<Choices
					legend={t.keys.algorithm}
					value={alg}
					onChange={setAlg}
					options={[
						{ value: KeyAlg.EDDSA, label: t.keys.eddsa, hint: t.keys.eddsaHint },
						{ value: KeyAlg.ES256, label: t.keys.es256, hint: t.keys.es256Hint },
						{ value: KeyAlg.RS256, label: t.keys.rs256, hint: t.keys.rs256Hint },
						{ value: KeyAlg.HS256, label: t.keys.hs256, hint: t.keys.hs256Hint },
					]}
				/>
				{!shared && (
					<>
						<TextArea label={t.keys.publicKey} rows={5} placeholder="-----BEGIN PUBLIC KEY-----" value={pem} onChange={(e) => setPem(e.target.value)} error={wrong} />
						<Snippet label={t.keys.makePair} code={makePair[alg] ?? ''} />
					</>
				)}
				<Read of={boards}>{({ items, more }) => <Covered items={items} more={more} only={only} onChange={setOnly} />}</Read>
				<Problem error={issue.error} />
				<div className="buttons">
					<Button onClick={onClose}>{t.common.cancel}</Button>
					<Button type="submit" look="primary" busy={issue.busy} disabled={!boards.data}>
						{shared ? t.keys.makeSecret : t.keys.addKey}
					</Button>
				</div>
			</form>
		</Dialog>
	);
}

/** Which boards a key is for. None is all of them, and it says so. */
function Covered({ items, more, only, onChange }: { items: Board[]; more: boolean; only: string[]; onChange: (ids: string[]) => void }) {
	const hint = useId();
	return (
		<fieldset className="choices" aria-describedby={hint}>
			<legend>{t.keys.boards}</legend>
			<p className="hint" id={hint}>
				{only.length ? t.keys.someBoards(only.length) : t.keys.everyBoard} {t.keys.boardsStay}
			</p>
			{items.map((b) => {
				const id = uuid(b.id);
				return <Check key={id} label={b.name || b.alias} hint={b.name ? b.alias : undefined} checked={only.includes(id)} onChange={(e) => onChange(e.target.checked ? [...only, id] : only.filter((v) => v !== id))} />;
			})}
			{more && <p className="hint">{t.common.onlyFirst(count(mostRows))}</p>}
		</fieldset>
	);
}

const makePair: Partial<Record<KeyAlg, string>> = {
	[KeyAlg.EDDSA]: 'openssl genpkey -algorithm ed25519 -out flux.key\nopenssl pkey -in flux.key -pubout',
	[KeyAlg.ES256]: 'openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out flux.key\nopenssl pkey -in flux.key -pubout',
	[KeyAlg.RS256]: 'openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out flux.key\nopenssl pkey -in flux.key -pubout',
};

function Rename({ of, onClose, onDone }: { of: OperatorKey; onClose: () => void; onDone: () => void }) {
	const { control } = useApp();
	const [name, setName] = useState(of.name);
	const save = useAction(async () => {
		await control.key.rename({ ref: { key: { case: 'id', value: of.id } }, name });
		onDone();
		onClose();
		say(t.keys.renamed);
	});
	return (
		<Dialog title={t.keys.renameTitle} onClose={onClose}>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					save.run();
				}}
			>
				<TextField label={t.common.name} value={name} onChange={(e) => setName(e.target.value)} />
				<Problem error={save.error} />
				<div className="buttons">
					<Button onClick={onClose}>{t.common.cancel}</Button>
					<Button type="submit" look="primary" busy={save.busy}>
						{t.keys.rename}
					</Button>
				</div>
			</form>
		</Dialog>
	);
}

export function signing(kid: string, alg: KeyAlg): string {
	const shared = alg === KeyAlg.HS256;
	return `import { signUserToken } from '@lesomnus/flux-server';

// Answered to the page of somebody who is signed in, as GET /api/flux-token.
export const fluxToken = (user) =>
  signUserToken({
    key: process.env.${shared ? 'FLUX_SECRET' : 'FLUX_PRIVATE_KEY'}${shared ? '' : ', // PEM'}${shared ? ',' : ''}
    kid: '${kid}',
    alg: '${alg === KeyAlg.UNSPECIFIED ? 'EdDSA' : algs[alg]}',
    sub: String(user.id),
    name: user.name,
    roles: user.isEditor ? ['writer'] : [],
  });
`;
}

function Signing({ keyed }: { keyed?: OperatorKey }) {
	return (
		<Card title={t.keys.signing}>
			<p>{t.keys.signingHint}</p>
			<Snippet label={t.keys.node} code={signing(keyed ? uuid(keyed.id) : t.keys.keyId, keyed?.alg ?? KeyAlg.EDDSA)} />
			<p>{t.keys.otherLanguages}</p>
			<Table label={t.keys.claims} head={[t.keys.claim, t.keys.meaning]}>
				{claims().map(([c, v]) => (
					<tr key={c}>
						<td>
							<code>{c}</code>
						</td>
						<td>{v}</td>
					</tr>
				))}
			</Table>
			<p className="hint">{t.keys.late}</p>
		</Card>
	);
}

const claims = (): [string, string][] => [
	['sub', t.keys.sub_],
	['exp', t.keys.exp],
	['name', t.keys.name],
	['roles', t.keys.roles],
	['board', t.keys.board],
];
