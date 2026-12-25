import { useState } from 'react';
import type { AdminFile } from '@lesomnus/flux-admin';
import { size } from '../format.ts';
import { t } from '../i18n/index.ts';
import { Button } from './index.tsx';

/** What the message server lets a browser show; everything else is a download. */
const shown = /^image\/(png|jpeg|gif|webp|avif)$/;

/** The files of a message. A picture is loaded when somebody asks to see it, as nobody has looked at it before. */
export function Files({ files }: { files?: readonly AdminFile[] }) {
	if (!files?.length) return null;
	return (
		<ul className="files" aria-label={t.files.title}>
			{files.map((f) => (
				<File key={f.id} file={f} />
			))}
		</ul>
	);
}

function File({ file: f }: { file: AdminFile }) {
	const [state, setState] = useState<'' | 'shown' | 'failed'>('');
	return (
		<li>
			<div>
				{f.url ? (
					<a href={f.url} target="_blank" rel="noreferrer">
						{f.name}
					</a>
				) : (
					<span>{f.name}</span>
				)}
				<span className="hint">
					{[f.type, size(f.size), f.width && f.height ? `${f.width}×${f.height}` : ''].filter(Boolean).join(', ')}
				</span>
				{f.url && shown.test(f.type) && (
					<Button small look="quiet" aria-label={state === 'shown' ? t.files.hideOf(f.name) : t.files.showOf(f.name)} onClick={() => setState(state === 'shown' ? '' : 'shown')}>
						{state === 'shown' ? t.files.hide : t.files.show}
					</Button>
				)}
			</div>
			{state === 'shown' && <img src={f.url} alt={f.name} onError={() => setState('failed')} />}
			{state === 'failed' && <p className="hint">{t.files.failed}</p>}
			{!f.url && <p className="hint">{t.files.gone}</p>}
		</li>
	);
}
