import { type FluxError, isFluxError, type MessageDraft, type Participant, type UploadList } from '@lesomnus/flux';
import { type Child, h, type VNode } from './dom.ts';
import { PollForm } from './poll.ts';
import type { RoomElement } from './room.ts';

export interface ComposerOptions {
	/** The id of its text field. */
	id: string;
	label: () => string;
	button: () => string;
	/** One line for all: the chat. */
	compact?: boolean;
	/** Enter sends, and Shift+Enter makes a line. Otherwise Ctrl+Enter does. */
	enter?: boolean;
	text?: string;
	/** Whom `@` offers. */
	people?: () => Participant[];
	above?: () => Child;
	submit: (draft: MessageDraft & { body: string }) => Promise<unknown>;
	/** Whether a poll may go with it, where the board has them. */
	polls?: boolean;
	cancel?: () => void;
	/** It is no new message, which slow mode is about. */
	free?: boolean;
	typing?: (on: boolean) => void;
}

const CLIP = 'M20 11.5 12 19.5a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7L9.8 17a1.7 1.7 0 0 1-2.4-2.4L15 7';

const BARS = 'M5 20V11M12 20V4M19 20v-6';
const SMILE = 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5v.01M15 9.5v.01';

export function icon(path: string): VNode {
	const look = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
	return h('svg', { ...look, 'aria-hidden': 'true' }, h('path', { d: path }));
}

/** A form for a message: text, files, whom it mentions. Its text outlives a redraw and a new client. */
export class Composer {
	readonly options: ComposerOptions;
	text: string;
	error: FluxError | null = null;
	readonly #host: RoomElement;
	#uploads: UploadList | null = null;
	#stop: (() => void) | undefined;
	/** Whose name was put in, by the name. */
	readonly #named = new Map<string, string>();
	#offer: { people: Participant[]; at: number; from: number } | null = null;
	#over = false;
	#poll: PollForm | null = null;
	/** The question or an option is missing. */
	#lacks = false;
	#picking = false;

	constructor(host: RoomElement, options: ComposerOptions) {
		this.#host = host;
		this.options = options;
		this.text = options.text ?? '';
	}

	/** Null, as for an edit, takes no files. What was there is cancelled. */
	set uploads(list: UploadList | null) {
		this.#stop?.();
		this.#uploads?.clear();
		this.#uploads = list;
		this.#stop = list?.subscribe(() => this.#host.update());
	}

	get #field(): HTMLTextAreaElement | null {
		return this.#host.byId(this.options.id) as HTMLTextAreaElement | null;
	}

	get #attaches(): boolean {
		return this.#uploads !== null && this.#host.limits !== null;
	}

	get #polls(): boolean {
		return (this.options.polls ?? false) && this.#host.asks;
	}

	/** Puts an emoji where the caret is. */
	#insert(key: string): void {
		const field = this.#field;
		if (!field) return;
		const at = field.selectionStart;
		const word = key.startsWith(':') && /\S$/.test(this.text.slice(0, at)) ? ` ${key}` : key;
		field.value = this.text = this.text.slice(0, at) + word + this.text.slice(field.selectionEnd);
		this.#picking = false;
		this.#host.focusOn(this.options.id);
		field.setSelectionRange(at + word.length, at + word.length);
	}

	#attach(files: FileList | null | undefined): boolean {
		if (!files?.length || !this.#attaches) return false;
		this.#uploads!.add(files);
		this.#host.focusOn(this.options.id);
		return true;
	}

	/** Handlers for whatever files may be dropped on. */
	readonly drop = {
		ondragover: (e: DragEvent) => {
			if (!this.#attaches || !e.dataTransfer?.types.includes('Files')) return;
			e.preventDefault();
			if (!this.#over) this.#host.update();
			this.#over = true;
		},
		ondragleave: (e: DragEvent) => {
			if ((e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) return;
			this.#over = false;
			this.#host.update();
		},
		ondrop: (e: DragEvent) => {
			this.#over = false;
			this.#host.update();
			if (this.#attach(e.dataTransfer?.files)) e.preventDefault();
		},
	};

	async #send(): Promise<void> {
		// What they wrote stays there until it can go.
		const waits = this.options.free ? null : this.#host.waits;
		if (waits) return this.#host.say(waits);
		const body = this.text.trim();
		const form = this.#polls ? this.#poll : null;
		const poll = form?.draft;
		this.#lacks = form !== null && !(body && poll);
		if (this.#lacks) return this.#host.update();
		const files = this.#uploads?.take() ?? [];
		if (!body && files.length === 0) return;
		this.#host.interested(this);
		this.#poll = null;
		this.#picking = false;
		const mentions = [...this.#named].filter(([name]) => body.includes(`@${name}`)).map(([, id]) => id);
		this.#named.clear();
		this.text = '';
		this.error = null;
		this.#offer = null;
		this.options.typing?.(false);
		this.#host.focusOn(this.options.id);
		try {
			await this.options.submit({ body, ...(files.length ? { files } : {}), ...(mentions.length ? { mentions } : {}), ...(poll ? { poll } : {}) });
		} catch (e) {
			if (isFluxError(e, 'aborted') || isFluxError(e, 'closed')) return;
			this.error = e as FluxError;
			// The countdown says it.
			const paced = this.#host.waits !== null && this.error.code === 'rate_limited';
			this.#host.failed(this.error);
			// What will be refused again is given back, to be written in other words. The
			// rest stays where it is, with a button to try again.
			if ((!this.error.retryable || paced) && files.length === 0 && this.text === '') {
				this.text = body;
				this.#poll = form;
				this.#host.drop(this.error);
			}
			if (paced) this.error = null;
		}
		this.#host.update();
	}

	#typed(field: HTMLTextAreaElement): void {
		if (!this.text && field.value) this.#host.begun();
		this.text = field.value;
		this.options.typing?.(this.text !== '');
		grow(field);
		const word = /(?:^|\s)@([^\s@]*)$/.exec(field.value.slice(0, field.selectionStart));
		const like = word?.[1]?.toLowerCase();
		const people = like === undefined ? [] : (this.options.people?.() ?? []);
		const found = people.filter((p) => p.name.toLowerCase().includes(like!)).slice(0, 6);
		const had = this.#offer;
		this.#offer = found.length > 0 ? { people: found, at: 0, from: field.selectionStart - like!.length } : null;
		if (had || this.#offer || this.error) this.#host.update();
		this.error = null;
	}

	#name(p: Participant): void {
		const field = this.#field;
		if (!field || !this.#offer) return;
		const { from } = this.#offer;
		this.text = `${this.text.slice(0, from)}${p.name} ${this.text.slice(field.selectionStart)}`;
		this.#named.set(p.name, p.id);
		this.#offer = null;
		field.value = this.text;
		field.focus();
		field.setSelectionRange(from + p.name.length + 1, from + p.name.length + 1);
		this.#host.update();
	}

	#key(e: KeyboardEvent): void {
		// An input method is still putting a syllable together, and Enter is its own.
		if (e.isComposing || e.keyCode === 229) return;
		const offer = this.#offer;
		if (offer && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
			e.preventDefault();
			e.stopPropagation();
			const n = offer.people.length;
			if (e.key === 'Escape') this.#offer = null;
			else if (e.key.startsWith('Arrow')) offer.at = (offer.at + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
			else return this.#name(offer.people[offer.at]!);
			return this.#host.update();
		}
		if (e.key === 'Escape' && this.options.cancel) {
			e.stopPropagation();
			return this.options.cancel();
		}
		if (e.key === 'Enter' && !e.shiftKey && (this.options.enter || e.ctrlKey || e.metaKey)) {
			e.preventDefault();
			void this.#send();
		}
	}

	view(): VNode {
		const host = this.#host;
		const { id, label, button, cancel, above, compact } = this.options;
		const { limits } = host;
		const offer = this.#offer;
		const state = this.#uploads?.getSnapshot();
		const problem = this.error ?? state?.error;
		const wide = (key: string, child: Child): Child => child && h('div', { key, class: `wide ${key}` }, child);
		const attaches = this.#attaches;
		const field = h('textarea', {
			id,
			part: 'input',
			rows: 1,
			'aria-label': label(),
			placeholder: label(),
			dir: 'auto',
			value: this.text,
			'aria-autocomplete': this.options.people && 'list',
			'aria-controls': offer && `${id}-people`,
			'aria-activedescendant': offer && `${id}-person-${offer.at}`,
			oninput: (e: Event) => this.#typed(e.target as HTMLTextAreaElement),
			onkeydown: (e: KeyboardEvent) => this.#key(e),
			onfocus: () => host.interested(this),
			onblur: () => {
				if (!this.#offer) return;
				this.#offer = null;
				host.update();
			},
			onpaste: (e: ClipboardEvent) => {
				if (this.#attach(e.clipboardData?.files)) e.preventDefault();
			},
		});
		const tool = (text: 'addPoll' | 'removePoll' | 'emoji', path: string, on: boolean, press: () => void) =>
			h(
				'button',
				{ key: path, id: `${id}-${path === BARS ? 'poll' : 'emoji'}`, type: 'button', class: 'icon', part: 'button', 'aria-label': host.t(text), title: host.t(text), 'aria-expanded': String(on), onclick: press },
				icon(path),
			);
		const tools = [
			this.#polls &&
				tool(this.#poll ? 'removePoll' : 'addPoll', BARS, this.#poll !== null, () => {
					this.#poll = this.#poll ? null : new PollForm(host, id);
					this.#lacks = false;
					host.focusOn(this.#poll ? `${id}-option-0` : `${id}-poll`);
				}),
			tool('emoji', SMILE, this.#picking, () => {
				this.#picking = !this.#picking;
				host.focusOn(this.#picking ? `${id}-pick` : `${id}-emoji`);
			}),
		];
		const poll = this.#polls && this.#poll && wide('asking', this.#poll.view());
		const pick = this.#picking && wide('picking', host.inserts(`${id}-pick`, (key) => this.#insert(key)));
		const attach = attaches && [
			h(
				'button',
				{
					key: 'attach',
					type: 'button',
					class: 'icon',
					part: 'button',
					'aria-label': host.t('attach'),
					title: host.t('attach'),
					onclick: () => host.byId(`${id}-file`)?.click(),
				},
				icon(CLIP),
			),
			h('input', {
				key: 'file',
				type: 'file',
				id: `${id}-file`,
				hidden: true,
				multiple: true,
				accept: limits!.types.includes('*/*') ? null : limits!.types.join(','),
				onchange: (e: Event) => {
					const input = e.target as HTMLInputElement;
					this.#attach(input.files);
					input.value = '';
				},
			}),
		];
		const submit = h('button', { key: 'send', class: 'primary', part: 'button submit', 'aria-disabled': !this.options.free && host.waits !== null ? 'true' : null }, button());
		const people = offer && this.#people(offer);
		const uploads = state && state.uploads.length > 0 && wide('uploading', this.#list(state.uploads));
		const lacks = this.#lacks && wide('lacks', h('p', { class: 'error small', role: 'alert', part: 'error' }, host.t('pollNeeds')));
		const wrong = problem && wide('wrong', h('p', { class: 'error small', role: 'alert', part: 'error' }, host.explain(problem)));
		const said = [host.checks(this), !this.options.free && host.paces()];
		return h(
			'form',
			{
				key: id,
				class: `composer${compact ? ' compact' : ''}${this.#over ? ' over' : ''}`,
				part: 'composer',
				onsubmit: (e: Event) => {
					e.preventDefault();
					void this.#send();
				},
				...(compact ? {} : this.drop),
			},
			wide('above', above?.()),
			people,
			compact ? [h('div', { key: 'tools', class: 'tools' }, attach, tools), field, submit, poll, pick, uploads, lacks, wrong, said] : [field, poll, pick, uploads, lacks, wrong, said],
			!compact &&
				h(
					'div',
					{ key: 'row', class: 'row' },
					attach,
					tools,
					h('span', { class: 'grow' }),
					cancel && h('button', { key: 'cancel', type: 'button', part: 'button', onclick: cancel }, host.t('cancel')),
					submit,
				),
		);
	}

	#people(offer: { people: Participant[]; at: number }): VNode {
		const { id } = this.options;
		return h(
			'ul',
			{ key: 'people', class: 'people', part: 'people', id: `${id}-people`, role: 'listbox', 'aria-label': this.#host.t('people') },
			offer.people.map((p, i) =>
				h(
					'li',
					{
						key: p.id,
						id: `${id}-person-${i}`,
						role: 'option',
						'aria-selected': String(i === offer.at),
						// The field keeps the focus.
						onmousedown: (e: Event) => {
							e.preventDefault();
							this.#name(p);
						},
					},
					p.name,
				),
			),
		);
	}

	#list(uploads: ReturnType<UploadList['getSnapshot']>['uploads']): VNode {
		const host = this.#host;
		return h(
			'ul',
			{ class: 'uploads', part: 'uploads' },
			uploads.map(({ key, file, status, progress, error }) =>
				h(
					'li',
					{ key },
					file.url && picture.test(file.type) && h('img', { src: file.url, alt: '' }),
					h('span', { class: 'name', title: file.name }, file.name),
					status === 'uploading' && h('progress', { value: progress, 'aria-label': host.t('uploading', { name: file.name }) }),
					status === 'failed' && h('span', { class: 'error small', role: 'alert' }, host.explain(error)),
					status === 'failed' &&
						error?.retryable &&
						h('button', { key: 'again', type: 'button', class: 'link', onclick: () => this.#uploads?.retry(key) }, host.t('tryAgain')),
					h(
						'button',
						{
							key: 'remove',
							type: 'button',
							'aria-label': host.t('remove', { name: file.name }),
							onclick: () => {
								this.#uploads?.remove(key);
								host.focusOn(this.options.id);
							},
						},
						'✕',
					),
				),
			),
		);
	}

	/** After a draw: the field is as high as its text. */
	fit(): void {
		const field = this.#field;
		if (field) grow(field);
	}
}

/** What a browser shows of what the server serves; the rest is a download. */
export const picture = /^image\/(png|jpeg|gif|webp|avif)$/;

function grow(field: HTMLTextAreaElement): void {
	field.style.blockSize = 'auto';
	if (field.scrollHeight > 0) field.style.blockSize = `${field.scrollHeight}px`;
}
