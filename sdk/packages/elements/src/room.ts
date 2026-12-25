import {
	type FileInfo,
	type FileLimits,
	type Flux,
	type FluxError,
	type InitialRoom,
	isErased,
	isFluxError,
	type Message,
	type Participant,
	type Restriction,
	type Room,
	type RoomSnapshot,
	type SessionSnapshot,
} from '@lesomnus/flux';
import { FluxElement } from './base.ts';
import { Bell } from './bell.ts';
import { Composer, picture } from './composer.ts';
import { type Child, h, type VNode } from './dom.ts';
import type { Strings } from './strings.ts';

const REASONS: Record<string, keyof Strings> = {
	blocked_word: 'errBlockedWord',
	too_many_links: 'errTooManyLinks',
	repeated: 'errRepeated',
	file_type: 'errFileType',
	file_size: 'errFileSize',
	file_count: 'errFileCount',
	file_empty: 'errFileEmpty',
	rate_limited: 'errRateLimited',
	network: 'errNetwork',
	unavailable: 'errNetwork',
	too_large: 'errTooLarge',
	forbidden: 'errForbidden',
	restricted: 'restricted',
};
const LINK = /https?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]}]/g;
const PICTURE_PX = 300;
/** A screen reader is told no more often what came in, and of so many at once each by itself. */
const SPEAK_MS = 5_000;
const SPEAK = 3;

/** A room on a page: what comments and chat have in common. */
export abstract class RoomElement extends FluxElement {
	/** @internal Not `room`: React sets what an element has a property for in place of the attribute. */
	protected inRoom: Room | null = null;
	/** @internal */
	protected state!: RoomSnapshot;
	/** @internal */
	protected session!: SessionSnapshot;
	/** @internal The form for new messages. */
	protected main!: Composer;
	/** @internal The message whose text is being changed. */
	protected editing: { id: string; form: Composer } | null = null;
	/** @internal The message whose further actions are shown. */
	protected opened: string | null = null;
	/** @internal Counts what a drawn message shows besides itself. */
	protected version = 0;
	/** @internal */
	protected readonly bell = new Bell(this);
	/** The one that is asked about before it is deleted. */
	#sure: string | null = null;
	#problem: FluxError | null = null;
	#said = { n: 0, text: '' };
	#had: { row: HTMLElement | null } | null = null;
	#came: string[] = [];
	#hush: ReturnType<typeof setTimeout> | undefined;
	#in = '';
	readonly #reported = new Set<string>();
	/** Files whose links did not load: what is there instead. */
	readonly #links = new Map<string, { was: string; url: string | null }>();

	/** @internal */
	protected abstract makeMain(): Composer;
	/** @internal Every message that is shown. */
	protected abstract shown(): Iterable<Message>;

	/** @internal What a server read already. */
	protected get initial(): InitialRoom | null {
		return null;
	}
	/** @internal And whether nothing of it needs to be read again. */
	protected fresh = false;

	/** @internal */
	protected start(flux: Flux): void {
		const name = this.getAttribute('room')!;
		const room = flux.room(name);
		this.main ??= this.makeMain();
		const place = JSON.stringify([this.getAttribute('url'), this.getAttribute('board'), name]);
		if (this.#in !== place) this.main.text = '';
		this.#in = place;
		this.inRoom = room;
		this.editing = this.opened = this.#sure = this.#problem = null;
		this.#reported.clear();
		this.#links.clear();
		this.main.uploads = room.uploadList();
		this.onStop(() => (this.main.uploads = null));
		this.onStop(() => {
			clearTimeout(this.#hush);
			this.#hush = undefined;
			this.#came = [];
		});
		this.bell.start(flux, room);
		this.onStop(() => this.bell.stop());
		void this.push; // so that a browser that was turned on before stays so
		this.watch(room.state);
		this.watch(flux.session);
		this.fresh = this.initial !== null && room.prime(this.initial);
		if (!this.fresh) room.info().catch(() => {}); // the state has the error
	}

	/** @internal */
	protected override beforeDraw(): void {
		const had = this.shadowRoot?.activeElement ?? null;
		this.#had = had && { row: had.closest<HTMLElement>('.message') };
		if (!this.inRoom) return;
		this.state = this.inRoom.state.getSnapshot();
		this.session = this.flux?.session.getSnapshot() ?? this.session;
		this.bell.look();
	}

	/** @internal */
	protected override drawn(): void {
		// What had the focus is gone, such as a button that was pressed: the keyboard goes on near it.
		if (this.#had && !this.shadowRoot!.activeElement) (this.#had.row?.isConnected ? this.#had.row : this.resting())?.focus({ preventScroll: true });
		this.main?.fit();
		this.editing?.form.fit();
	}

	/** @internal Where the focus goes when what had it is gone, and its message too. */
	protected resting(): HTMLElement | null {
		return null;
	}

	/** @internal What may be attached here. */
	get limits(): FileLimits | null {
		return this.flux?.session.getSnapshot().board?.files ?? null;
	}

	/** @internal The visitor is about to write: who they are is needed then, and what they may attach. */
	interested(): void {
		if (this.flux?.session.getSnapshot().status === 'idle') this.flux.open().catch(() => {});
	}

	/** @internal Tells the page of an error. */
	failed(error: FluxError): void {
		this.tell('flux-error', { error });
	}

	/** @internal Takes away the message that failed for this. */
	drop(error: FluxError): void {
		for (const m of this.shown()) if (m.error === error) this.inRoom?.discard(m.id);
	}

	/** @internal Does something, and shows the error when it fails. */
	act(work: Promise<unknown> | undefined): void {
		this.#problem = null;
		this.version++;
		work?.then(
			() => {},
			(e: unknown) => {
				if (isFluxError(e, 'aborted') || isFluxError(e, 'closed')) return;
				this.#problem = e as FluxError;
				this.failed(e as FluxError);
				this.update();
			},
		);
		this.update();
	}

	/** @internal Has a screen reader say it. */
	say(text: string): void {
		this.#said = { n: this.#said.n + 1, text };
		this.update();
	}

	/** @internal Has a screen reader say what others wrote, or in a busy room how much it was: `many` with `{n}`. */
	protected arrived(text: string, many: keyof Strings): void {
		this.#came.push(text.slice(0, 300));
		if (this.#hush !== undefined) return;
		const speak = () => {
			this.#hush = undefined;
			const came = this.#came.splice(0);
			if (came.length === 0) return;
			this.say(came.length <= SPEAK ? came.join('\n') : this.t(many, { n: this.number(came.length) }));
			this.#hush = setTimeout(speak, SPEAK_MS);
		};
		speak();
	}

	/** @internal In words for the visitor. */
	explain(error: FluxError | null): string {
		if (!error) return this.t('errOther');
		if (error.code === 'muted' || error.code === 'banned') return this.#refusal(error.code, error.until ?? null);
		return this.t(REASONS[error.reason ?? ''] ?? REASONS[error.code] ?? 'errOther');
	}

	#refusal(code: Restriction['code'], until: string | null): string {
		if (code === 'restricted') return this.t(code);
		const time = until && this.when(until, { dateStyle: 'medium', timeStyle: 'short' });
		return time ? this.t(`${code}Until`, { time }) : this.t(code);
	}

	/** @internal The form, or why there is none. */
	protected form(): Child {
		const { info, canWrite, closed, restriction } = this.state;
		if (canWrite) return this.main.view();
		if (!info) return null;
		const { participant } = this.session;
		if (!closed && !restriction && info.write === 'users' && participant?.kind !== 'user') {
			// The site may put its own link in the slot.
			return h('div', { key: 'notice', class: 'notice', part: 'notice' }, h('slot', { name: 'sign-in' }, this.t('signIn')));
		}
		const why = closed ? this.t('closed') : restriction ? this.#refusal(restriction.code, restriction.until) : this.t('readOnly');
		return h('p', { key: 'notice', class: 'notice', part: 'notice', role: 'status' }, why);
	}

	/** @internal What went wrong last, and what a screen reader is told. */
	protected notes(): Child {
		return [
			this.#problem && h('p', { key: 'problem', class: 'error small', part: 'error', role: 'alert' }, this.explain(this.#problem)),
			h('div', { key: 'said', class: 'sr', 'aria-live': 'polite' }, h('span', { key: String(this.#said.n) }, this.#said.text)),
		];
	}

	/** @internal Whoever wrote something that is shown, to be mentioned. */
	protected people(): Participant[] {
		const me = this.session.participant?.id;
		const found = new Map<string, Participant>();
		for (const { sender } of this.shown()) if (sender?.name && sender.id !== me && !isErased(sender)) found.set(sender.id, sender);
		return [...found.values()];
	}

	// Pieces of a message.

	/** @internal */
	protected nameOf(p: Participant | null): string {
		return isErased(p) ? this.t('erased') : p?.name || this.t('someone');
	}

	/** @internal */
	protected avatar(m: Message): VNode {
		const name = this.nameOf(m.sender);
		let hue = 0;
		for (const c of m.sender?.id ?? '') hue = (hue * 31 + c.charCodeAt(0)) % 360;
		const letter = isErased(m.sender) ? '–' : ([...name][0] ?? '?').toUpperCase();
		return h('span', { class: 'avatar', part: 'avatar', 'aria-hidden': 'true', style: { '--hue': String(hue) } }, letter);
	}

	/** @internal Who, and when as `time` says it. */
	protected head(m: Message, time: string): VNode {
		return h(
			'div',
			{ class: 'row' },
			h('span', { class: 'who', part: 'author', dir: 'auto' }, this.nameOf(m.sender)),
			m.mine && h('span', { class: 'badge', part: 'badge' }, this.t('you')),
			m.sender?.kind === 'staff' && h('span', { class: 'badge', part: 'badge' }, this.t('staff')),
			h('time', { datetime: m.ts, title: this.when(m.ts, { dateStyle: 'full', timeStyle: 'short' }) }, time),
			m.edited && !m.redacted && h('span', { class: 'muted small' }, `(${this.t('edited')})`),
		);
	}

	/** @internal The text, or what is there in its place. */
	protected body(m: Message): Child {
		if (this.editing?.id === m.id) return this.editing.form.view();
		const state = (text: string) => h('p', { key: 'state', class: 'state' }, text);
		// It has no text any more, and counts as redacted.
		if (m.status === 'rejected') return [state(this.t('rejected')), this.button('dismiss', () => this.inRoom?.discard(m.id))];
		if (m.redacted) return state(this.t('deleted'));
		if (m.hidden && !m.mine) return state(this.t('hidden'));
		return [
			m.body && h('div', { key: 'body', class: 'body', part: 'body', dir: 'auto' }, linked(m.body)),
			m.files.length > 0 &&
				h(
					'div',
					{ key: 'files', class: 'files', part: 'files' },
					m.files.map((f) => this.#file(f)),
				),
			m.hidden && state(this.t('hiddenMine')),
			m.status === 'held' && [state(this.t('held')), this.button('withdraw', () => this.act(this.inRoom?.redact(m)))],
			m.status === 'pending' && [
				h('p', { key: 'sending', class: 'sr' }, this.t('sending')),
				m.files.some((f) => f.upload) && this.button('cancel', () => this.inRoom?.discard(m.id)),
			],
			m.status === 'failed' &&
				h(
					'div',
					{ key: 'failed', class: 'row' },
					h('span', { class: 'error small' }, `${this.t('failed')} ${this.explain(m.error)}`),
					this.button('tryAgain', () => this.act(this.inRoom?.retry(m.id))),
					this.button('dismiss', () => this.inRoom?.discard(m.id)),
				),
		];
	}

	#file(f: FileInfo): VNode {
		const kept = this.#links.get(f.id);
		const url = kept && kept.was === f.url ? kept.url : f.url;
		if (!url) return h('span', { key: f.id, class: 'file muted' }, this.t('fileGone', { name: f.name }));
		if (!picture.test(f.type)) {
			return h(
				'a',
				{ key: f.id, class: 'file', part: 'file', href: url, download: f.name, title: this.t('download', { name: f.name }) },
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
			this.version++;
			this.update();
		};
		if (tried) return keep(null);
		this.inRoom?.fileUrl(f.id).then(keep, () => keep(null));
	}

	#size(bytes: number): string {
		const mega = bytes >= 1_000_000;
		const n = Math.max(0.1, bytes / (mega ? 1_000_000 : 1_000));
		return this.number(n, { style: 'unit', unit: mega ? 'megabyte' : 'kilobyte', maximumFractionDigits: 1 });
	}

	/** @internal */
	protected button(text: keyof Strings, onclick: () => void, more: Record<string, unknown> = {}): VNode {
		return h('button', { key: text, type: 'button', class: 'link', part: 'button', onclick, ...more }, this.t(text));
	}

	/** @internal The reactions that a message has, and with `all` those one can add. */
	protected chips(m: Message, all: boolean): VNode[] {
		if (m.redacted || m.status !== 'sent') return [];
		const offered = (this.getAttribute('reactions') ?? '👍 ❤️ 😂 🎉').split(/\s+/).filter(Boolean);
		const has = Object.keys(m.reactions).filter((k) => m.reactions[k]! > 0);
		const keys = all ? [...new Set([...offered, ...has])] : [...offered.filter((k) => has.includes(k)), ...has.filter((k) => !offered.includes(k))];
		return keys.map((key) => {
			const n = m.reactions[key] ?? 0;
			return h(
				'button',
				{
					key: `chip ${key}`,
					type: 'button',
					class: 'chip',
					part: 'reaction',
					'aria-pressed': String(m.myReactions.includes(key)),
					'aria-label': n > 0 ? this.t('reacted', { key, n: this.number(n) }) : this.t('reactWith', { key }),
					disabled: !this.state.canReact,
					onclick: () => this.act(this.inRoom?.toggleReaction(m, key)),
				},
				n > 0 ? `${key} ${this.number(n)}` : key,
			);
		});
	}

	/** @internal What can be done with a message that is there. */
	protected actions(m: Message, reply?: () => void): Child[] {
		if (m.redacted || m.status !== 'sent') return [];
		const { canWrite, canPin, pins } = this.state;
		const moderates = this.session.participant?.roles?.includes('moderator');
		const pinned = pins.some((p) => p.id === m.id);
		const erase = () => {
			this.#sure = null;
			this.act(this.inRoom?.redact(m));
		};
		if (this.#sure === m.id) {
			return [
				h('span', { key: 'sure', class: 'small' }, this.t('deleteSure')),
				this.button('delete', erase, { key: 'yes', id: `yes-${m.id}`, class: 'link danger' }),
				this.button('cancel', () => {
					this.#sure = null;
					this.version++;
					this.focusOn(`delete-${m.id}`);
				}),
			];
		}
		return [
			reply && canWrite && this.button('reply', reply),
			canPin && !m.hidden && this.button(pinned ? 'unpin' : 'pin', () => this.act(pinned ? this.inRoom?.unpin(m) : this.inRoom?.pin(m))),
			m.mine && canWrite && this.button('edit', () => this.#edit(m)),
			(m.mine || moderates) &&
				this.button(
					'delete',
					() => {
						this.#sure = m.id;
						this.version++;
						this.focusOn(`yes-${m.id}`);
					},
					{ id: `delete-${m.id}` },
				),
			!m.mine &&
				!m.hidden &&
				(this.#reported.has(m.id)
					? h('span', { key: 'reported', class: 'muted small' }, this.t('reported'))
					: this.button('report', () => this.#report(m))),
		];
	}

	#report(m: Message): void {
		const asked = this.inRoom?.report(m).then(() => {
			this.#reported.add(m.id);
			this.version++;
			this.say(this.t('reported'));
		});
		this.act(asked);
	}

	#edit(m: Message): void {
		const over = () => {
			this.editing = null;
			this.version++;
			this.update();
		};
		const { inRoom: room } = this;
		const form = new Composer(this, {
			id: `edit-${m.id}`,
			label: () => this.t('edit'),
			button: () => this.t('save'),
			enter: this.main.options.enter ?? false,
			text: m.body,
			cancel: over,
			// What the site keeps in `content` would be lost with a new text.
			submit: async ({ body }) => {
				const e = await room!.edit(m, { body, ...(m.content === null ? {} : { content: m.content }) });
				over();
				if (e.held) this.say(this.t('editHeld'));
			},
		});
		this.editing = { id: m.id, form };
		this.opened = null;
		this.focusOn(form.options.id);
	}
}

/** Links that are written out become links. */
function linked(text: string): Child[] {
	const out: Child[] = [];
	let at = 0;
	for (const m of text.matchAll(LINK)) {
		out.push(text.slice(at, m.index), h('a', { href: m[0], target: '_blank', rel: 'noopener noreferrer nofollow ugc' }, m[0]));
		at = m.index + m[0].length;
	}
	out.push(text.slice(at));
	return out;
}
