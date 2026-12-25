import { useState } from 'react';
import { KeyAlg, type OperatorKey } from '../../gen/app/operator_key_pb.js';
import type { OperatorKeyIssueResponse } from '../../gen/app/operator_key_svc_pb.js';
import { byId, dateOf, everything } from '../api/control.ts';
import { uuid } from '../api/ids.ts';
import { useApp, useArea } from '../context.tsx';
import { text } from '../limits.ts';
import { useAction, useLoad } from '../load.ts';
import { Badge, Button, Card, Choices, Confirm, Dialog, Empty, Field, Id, Note, Problem, Read, say, Snippet, Table, TextArea, TextField, Time, Title } from '../ui/index.tsx';

const algs = { [KeyAlg.EDDSA]: 'EdDSA', [KeyAlg.ES256]: 'ES256', [KeyAlg.RS256]: 'RS256', [KeyAlg.HS256]: 'HS256', [KeyAlg.UNSPECIFIED]: '—' };

export function Keys() {
	const { control, can } = useApp();
	const { id } = useArea();
	const keys = useLoad(`keys ${id}`, () => everything((after) => control.key.list({ filters: [{ tenant: byId(id) }], size: 100, after })));
	const [open, setOpen] = useState<{ what: 'issue' } | { what: 'rename' | 'revoke'; key: OperatorKey }>();
	const close = () => setOpen(undefined);
	return (
		<>
			<Title
				sub="Your site’s backend signs a token for each user who is signed in there, and flux checks it with one of these keys. That is how a user is the same person on all your boards."
				actions={
					can.issueKey && (
						<Button look="primary" onClick={() => setOpen({ what: 'issue' })}>
							New key
						</Button>
					)
				}
			>
				Keys
			</Title>
			<Card flush>
				<Read of={keys}>
					{({ items }) =>
						items.length === 0 ? (
							<Empty title="No keys yet">Without one, every visitor is anonymous.</Empty>
						) : (
							<Table label="Keys" head={['Name', 'Kind', 'Key id (kid)', 'Made', '']}>
								{items.map((k) => (
									<tr key={uuid(k.id)}>
										<td className="name">{k.name || <span className="faint">Unnamed</span>}</td>
										<td>
											<Badge>{algs[k.alg]}</Badge>
										</td>
										<td>
											<Id id={uuid(k.id)} />
										</td>
										<td className="num">
											<Time at={dateOf(k.dateCreated)} />
										</td>
										<td className="end">
											{can.renameKey && (
												<Button small look="quiet" onClick={() => setOpen({ what: 'rename', key: k })}>
													Rename
												</Button>
											)}
											{can.eraseKey && (
												<Button small look="quiet" onClick={() => setOpen({ what: 'revoke', key: k })}>
													Revoke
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
					title={`Revoke ${open.key.name || 'this key'}?`}
					act="Revoke the key"
					onClose={close}
					does={async () => {
						await control.key.erase({ key: { case: 'id', value: open.key.id } });
						keys.reload();
						say('The key is revoked.');
					}}
				>
					<p>User tokens signed with it are refused from then on. Put another key to use in your backend first.</p>
					<p className="hint">Sessions that are open already go on until they renew, an hour at most.</p>
				</Confirm>
			)}
		</>
	);
}

function Issue({ onClose, onIssued }: { onClose: () => void; onIssued: () => void }) {
	const { control } = useApp();
	const { id } = useArea();
	const [name, setName] = useState('');
	const [alg, setAlg] = useState<KeyAlg>(KeyAlg.EDDSA);
	const [pem, setPem] = useState('');
	const [wrong, setWrong] = useState('');
	const [made, setMade] = useState<OperatorKeyIssueResponse>();
	const shared = alg === KeyAlg.HS256;
	const issue = useAction(async () => {
		setMade(await control.key.issue({ tenant: byId(id), name, alg, ...(shared ? {} : { publicKey: pem.trim() }) }));
		onIssued();
	});

	if (made) {
		return (
			<Dialog title="The key is ready" onClose={onClose}>
				<div className="prose">
					<Field label="Key id (kid)">{(p) => <input {...p} readOnly value={made.kid} />}</Field>
					{made.secret && (
						<>
							<Field label="Secret" hint="Your library takes this text as it is, the fxs_ with it.">
								{(p) => <input {...p} readOnly value={made.secret} />}
							</Field>
							<Note tone="warn" title="Copy the secret now">
								It is shown this once. Keep it in your backend and never in a page: whoever has it can sign in as any of your users.
							</Note>
						</>
					)}
					<Snippet label="Sign with it" code={signing(made.kid, alg)} />
					<div className="buttons">
						<Button onClick={() => navigator.clipboard.writeText(made.secret || made.kid).then(() => say('Copied.'), () => say('The browser did not let the page copy.'))}>{made.secret ? 'Copy the secret' : 'Copy the key id'}</Button>
						<Button look="primary" onClick={onClose}>
							Done
						</Button>
					</div>
				</div>
			</Dialog>
		);
	}
	return (
		<Dialog title="New key" onClose={onClose}>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					const bad = /PRIVATE KEY/.test(pem) ? 'That is the private half. Keep it to yourself, and paste the public one.' : !/BEGIN PUBLIC KEY/.test(pem) ? 'The public key as PEM, beginning with -----BEGIN PUBLIC KEY-----.' : '';
					setWrong(shared ? '' : bad);
					if (shared || !bad) issue.run();
				}}
			>
				<TextField label="Name" hint="What it is for, such as the backend that has it." value={name} onChange={(e) => setName(e.target.value)} />
				<Choices
					legend="Kind"
					value={alg}
					onChange={setAlg}
					options={[
						{ value: KeyAlg.EDDSA, label: 'EdDSA, with your public key', hint: 'Ed25519. The one to choose when your library has it.' },
						{ value: KeyAlg.ES256, label: 'ES256, with your public key', hint: 'P-256.' },
						{ value: KeyAlg.RS256, label: 'RS256, with your public key', hint: 'RSA, 2048 to 8192 bits.' },
						{ value: KeyAlg.HS256, label: 'HS256, a secret that flux makes', hint: text.hs256 },
					]}
				/>
				{!shared && (
					<>
						<TextArea label="Public key" rows={5} placeholder="-----BEGIN PUBLIC KEY-----" value={pem} onChange={(e) => setPem(e.target.value)} error={wrong} />
						<Snippet label="Make a pair" code={makePair[alg] ?? ''} />
					</>
				)}
				<Problem error={issue.error} />
				<div className="buttons">
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" look="primary" busy={issue.busy}>
						{shared ? 'Make the secret' : 'Add the key'}
					</Button>
				</div>
			</form>
		</Dialog>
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
		say('Renamed.');
	});
	return (
		<Dialog title="Rename the key" onClose={onClose}>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					save.run();
				}}
			>
				<TextField label="Name" value={name} onChange={(e) => setName(e.target.value)} />
				<Problem error={save.error} />
				<div className="buttons">
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" look="primary" busy={save.busy}>
						Rename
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
		<Card title="Sign a user token">
			<p>In your backend, for a user who is signed in at your site. The SDK asks your page for it about once an hour, by the function given to it as userToken.</p>
			<Snippet label="Node, with @lesomnus/flux-server" code={signing(keyed ? uuid(keyed.id) : '<key id>', keyed?.alg ?? KeyAlg.EDDSA)} />
			<p>In another language, any JWT library does: the header has alg and kid as above, and these are the claims.</p>
			<Table label="Claims" head={['Claim', 'What it says']}>
				{claims.map(([c, v]) => (
					<tr key={c}>
						<td>
							<code>{c}</code>
						</td>
						<td>{v}</td>
					</tr>
				))}
			</Table>
			<p className="hint">Roles, names and the end of a token are noticed when a session renews, up to an hour later. A token is good for 30 seconds after its exp, for clocks that differ.</p>
		</Card>
	);
}

const claims: [string, string][] = [
	['sub', 'Required. Your own id of the user. The same sub is the same participant on every board.'],
	['exp', 'Required. When the token ends.'],
	['name', 'The name to show. Without it, one is made from the id.'],
	['roles', 'Any of writer and moderator. A moderator may remove anybody’s message.'],
	['board', 'A board id. With it, the token is good on that board only.'],
];
