import type { FileInfo, UploadList } from '@lesomnus/flux';
import { h, picture, type VNode } from './node.ts';
import type { RoomElement } from './room.ts';

const PICTURE_PX = 300;

/** The files that messages carry. */
export class Attachments {
	readonly #host: RoomElement;
	/** Links that did not load: what is there instead. */
	readonly #links = new Map<string, { was: string; url: string | null }>();

	constructor(host: RoomElement) {
		this.#host = host;
	}

	view(f: FileInfo): VNode {
		const kept = this.#links.get(f.id);
		const url = kept && kept.was === f.url ? kept.url : f.url;
		if (!url) return h('span', { key: f.id, class: 'file muted' }, this.#host.t('fileGone', { name: f.name }));
		if (!picture.test(f.type)) {
			return h(
				'a',
				{ key: f.id, class: 'file', part: 'file', href: url, download: f.name, title: this.#host.t('download', { name: f.name }) },
				h('span', { class: 'name' }, f.name),
				h('span', { class: 'muted small' }, this.#size(f.size)),
			);
		}
		// The space is kept, so nothing jumps when it is loaded.
		const [w, hi] = [f.width ?? 0, f.height ?? 0];
		const width = w && hi ? Math.round(Math.min(w, PICTURE_PX, (PICTURE_PX * w) / hi)) : 0;
		return h(
			'a',
			{ key: f.id, href: url, target: '_blank', rel: 'noopener noreferrer' },
			h('img', {
				part: 'image',
				src: url,
				alt: f.name,
				loading: 'lazy',
				width: w || null,
				height: hi || null,
				style: width ? { width: `${width}px` } : { 'max-height': `${PICTURE_PX}px` },
				onerror: () => this.#another(f, kept?.was === f.url),
			}),
		);
	}

	/** The link of a file did not load: it may have expired. One new one is tried. */
	#another(f: FileInfo, tried: boolean): void {
		if (!f.url || f.upload) return;
		const keep = (url: string | null) => {
			this.#links.set(f.id, { was: f.url!, url });
			this.#host.redraw();
		};
		if (tried) return keep(null);
		this.#host.inRoom?.fileUrl(f.id).then(keep, () => keep(null));
	}

	#size(bytes: number): string {
		const mega = bytes >= 1_000_000;
		const n = Math.max(0.1, bytes / (mega ? 1_000_000 : 1_000));
		return this.#host.number(n, { style: 'unit', unit: mega ? 'megabyte' : 'kilobyte', maximumFractionDigits: 1 });
	}
}

/** What is about to be sent with a message. */
export function uploading(host: RoomElement, list: UploadList, id: string): VNode {
	return h(
		'ul',
		{ class: 'uploads', part: 'uploads' },
		list.getSnapshot().uploads.map(({ key, file, status, progress, error }) =>
			h(
				'li',
				{ key },
				file.url && picture.test(file.type) && h('img', { src: file.url, alt: '' }),
				h('span', { class: 'name', title: file.name }, file.name),
				status === 'uploading' && h('progress', { value: progress, 'aria-label': host.t('uploading', { name: file.name }) }),
				status === 'failed' && h('span', { class: 'error small', role: 'alert' }, host.explain(error)),
				status === 'failed' &&
					error?.retryable &&
					h('button', { key: 'again', type: 'button', class: 'link', onclick: () => list.retry(key) }, host.t('tryAgain')),
				h(
					'button',
					{
						key: 'remove',
						type: 'button',
						'aria-label': host.t('remove', { name: file.name }),
						onclick: () => {
							list.remove(key);
							host.focusOn(id);
						},
					},
					'✕',
				),
			),
		),
	);
}
