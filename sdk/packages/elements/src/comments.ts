import { type CountList, type Flux, type InitialRoom, isFluxError, type Message, type MessageList, type Order } from '@lesomnus/flux';
import { isOn } from './node.ts';
import { Composer } from './composer.ts';
import { type Child, h, type VNode } from './node.ts';
import { presenceOf } from './base.ts';
import { RoomElement } from './room.ts';

const PAGE = 20;
const ORDERS: Order[] = ['new', 'old', 'top'];

interface Thread {
	list: MessageList;
	stop: () => void;
	form: Composer;
	/** The form is there, and maybe for one of the replies. */
	writing: boolean;
	to: Message | null;
}

/**
 * `<flux-comments url board room>`: the comments of a page, sorted, with replies and
 * reactions. It opens no socket: what others write shows when it is loaded again. With
 * `live` it does, and says how many new comments there are.
 */
export class FluxComments extends RoomElement {
	/** @internal */
	static override readonly sources: readonly string[] = [...RoomElement.sources, 'sort', 'live'];
	/** @internal */
	static override readonly settable: readonly string[] = [...RoomElement.settable, 'live'];

	#order: Order = 'new';
	#list: MessageList | null = null;
	#counts: CountList | null = null;
	#told: number | null = null;
	readonly #threads = new Map<string, Thread>();
	#initial: InitialRoom | null | undefined;

	/** Whether it follows what others write. It is the attribute, a property for frameworks that set one. */
	get live(): boolean {
		return this.hasAttribute('live') && this.getAttribute('live') !== 'false';
	}
	set live(v: boolean) {
		this.toggleAttribute('live', isOn(v));
	}

	/** @internal */
	override get follows(): boolean {
		return this.live;
	}

	/** Reads the comments again. */
	async refresh(): Promise<void> {
		await Promise.all([this.#list?.refresh(), this.#counts?.refresh(), ...[...this.#threads.values()].map((t) => t.list.refresh())]);
	}

	/** @internal `renderComments` of flux-server puts it into the tag. */
	override get initial(): InitialRoom | null {
		if (this.#initial !== undefined) return this.#initial;
		try {
			return (this.#initial = JSON.parse(this.querySelector(':scope > script[data-flux]')?.textContent ?? 'null') as InitialRoom | null);
		} catch {
			return (this.#initial = null);
		}
	}

	/** @internal */
	override start(flux: Flux): void {
		super.start(flux);
		// Somebody may have been faster than the script.
		const typed = this.served && (this.byId(this.main.options.id) as HTMLTextAreaElement | null)?.value;
		if (typed) this.main.text = typed;
		const sort = this.getAttribute('sort') as Order;
		this.#order = ORDERS.includes(sort) ? sort : 'new';
		this.#counts = this.watch(flux.countList([this.inRoom!.name]));
		this.#told = null;
		if (!this.fresh) void this.#counts.refresh();
		this.#read(this.initial);
		if (this.live) this.#follow();
		const tick = setInterval(() => this.update(), 60_000); // "5 minutes ago"
		this.onStop(() => {
			clearInterval(tick);
			this.#stopList?.();
			for (const id of [...this.#threads.keys()]) this.#close(id);
		});
	}

	#follow(): void {
		const room = this.inRoom!;
		const sub = room.subscribe({ typing: false, presence: { show: presenceOf(null, 'show'), receive: false } }); // neither is shown
		sub.ready.catch((error) => isFluxError(error, 'closed') || this.failed(error));
		this.onStop(() => sub.close());
		this.onStop(
			room.onEvent((event) => {
				if (event.type !== 'm.message' || event.sender?.id === this.session.participant?.id) return;
				this.tell('flux-message', { event, mine: false });
				this.arrived(`${this.called(event.sender)}: ${this.plain(event.body ?? '')}`, 'newComments');
			}),
		);
	}

	/** Puts what others wrote in, and goes to the first of it. */
	#showNew(list: MessageList): void {
		const [first] = list.showNew();
		if (first) this.focusOn(`m-${first.id}`);
	}

	#stopList: (() => void) | undefined;
	#read(initial: InitialRoom | null = null): void {
		this.#stopList?.();
		this.#list = this.inRoom!.list({ order: this.#order, limit: PAGE, hold: true, ...(initial ? { initial } : {}) });
		const list = this.#list;
		this.#stopList = list.subscribe(() => {
			// Where there is nothing to read, nothing can move.
			if (list.getSnapshot().waiting > 0 && list.getSnapshot().messages.length === 0) list.showNew();
			this.update();
		});
		void list.load().then(() => {
			const { error } = list.getSnapshot();
			if (error) this.failed(error);
		});
		if (initial?.room === this.inRoom!.name) for (const root of Object.keys(initial.threads)) this.#open(root, initial);
		this.update();
	}

	/** @internal */
	makeMain(): Composer {
		return new Composer(this, {
			id: 'write',
			label: () => this.t('writeComment'),
			button: () => this.t('post'),
			people: () => this.people(),
			polls: true,
			submit: (draft) => this.#send(draft),
		});
	}

	async #send(draft: Parameters<Composer['options']['submit']>[0]): Promise<void> {
		const event = await this.inRoom!.send(draft);
		this.#initial = null; // it lacks this
		this.say(this.t(event.held ? 'postedHeld' : 'posted'));
		this.tell('flux-message', { event, mine: true });
		this.bell?.wrote();
	}

	/** @internal */
	*shown(): Iterable<Message> {
		yield* this.#list?.getSnapshot().messages ?? [];
		for (const { list } of this.#threads.values()) yield* list.getSnapshot().messages;
	}

	#open(root: string, initial?: InitialRoom): Thread {
		let thread = this.#threads.get(root);
		if (!thread) {
			const list = this.inRoom!.list({ order: 'old', thread: root, limit: PAGE, hold: true, initial });
			const made: Thread = {
				list,
				stop: list.subscribe(() => this.update()),
				writing: false,
				to: null,
				form: new Composer(this, {
					id: `reply-${root}`,
					label: () => this.t('writeReply'),
					button: () => this.t('reply'),
					people: () => this.people(),
					polls: true,
					above: () => made.to && h('p', { class: 'muted small' }, this.t('replyingTo', { name: this.called(made.to.sender) })),
					cancel: () => {
						made.writing = false;
						made.to = null;
						this.focusOn(`replies-${root}`);
					},
					submit: (draft) => {
						const { to } = made;
						made.to = null;
						return this.#send({ ...draft, thread: root, ...(to ? { replyTo: to.id } : {}) });
					},
				}),
			};
			made.form.uploads = this.inRoom!.uploadList();
			void list.load();
			this.#threads.set(root, (thread = made));
		}
		return thread;
	}

	#close(root: string): void {
		const thread = this.#threads.get(root);
		if (!thread) return;
		thread.stop();
		thread.form.uploads = null;
		this.#threads.delete(root);
	}

	#reply(root: string, to: Message | null): void {
		const thread = this.#open(root);
		thread.writing = true;
		thread.to = to;
		this.focusOn(thread.form.options.id);
	}

	/** @internal */
	view(): Child[] {
		if (this.isShut) return [this.shut()];
		const list = this.#list!.getSnapshot();
		const n = this.#counts?.getSnapshot().counts[0]?.messages;
		if (n !== undefined && n !== this.#told) this.tell('flux-count', { count: (this.#told = n) });
		const first = list.messages.length === 0;
		return [
			h(
				'section',
				{ class: 'comments', part: 'comments', 'aria-labelledby': 'title' },
				h(
					'div',
					{ key: 'head', class: 'row', part: 'header' },
					h(
						'h2',
						{ id: 'title', class: 'grow', part: 'title' },
						this.getAttribute('label') ?? (n === undefined ? this.t('comments', { n: '' }).trim() : this.many('commentsOne', 'comments', n)),
					),
					this.bell?.button(),
					h(
						'select',
						{
							part: 'sort',
							'aria-label': this.t('sort'),
							value: this.#order,
							onchange: (e: Event) => {
								this.#order = (e.target as HTMLSelectElement).value as Order;
								this.#read();
							},
						},
						ORDERS.map((o) => h('option', { key: o, value: o }, this.t(o === 'new' ? 'sortNew' : o === 'old' ? 'sortOld' : 'sortTop'))),
					),
				),
				this.bell?.line(),
				this.form(),
				h('div', { key: 'notes' }, this.notes()),
				list.error && this.#failure(() => void this.refresh()),
				first && list.status === 'loading' && h('p', { key: 'loading', class: 'muted center', role: 'status' }, this.t('loading')),
				first && list.status === 'ready' && list.waiting === 0 && h('p', { key: 'none', class: 'muted center' }, this.t('noComments')),
				h(
					'div',
					{ key: 'stream' },
					h(
						'div',
						{ key: 'fresh', class: 'fresh' },
						list.waiting > 0 &&
							h(
								'button',
								{ key: 'fresh', type: 'button', part: 'fresh', onclick: () => this.#showNew(this.#list!) },
								this.many('newCommentsOne', 'newComments', list.waiting),
							),
					),
					h(
						'ol',
						{ key: 'list', part: 'list', 'aria-busy': String(list.status === 'loading') },
						list.messages.map((m) => this.#comment(m, m.id)),
					),
				),
				list.hasMore && this.#more(this.#list!, list.loadingMore),
			),
		];
	}

	#failure(again: () => void): VNode {
		return h('p', { key: 'failure', class: 'notice', part: 'notice', role: 'alert' }, `${this.t('loadFailed')} `, this.button('tryAgain', again));
	}

	#more(list: MessageList, busy: boolean): VNode {
		return this.button('more', () => void list.loadMore(), { disabled: busy });
	}

	#comment(m: Message, root: string): VNode {
		const top = m.id === root;
		const thread = top ? this.#threads.get(root) : undefined;
		const open = this.opened === m.id;
		const sent = m.status === 'sent' && !m.redacted;
		const editing = this.editing?.id === m.id;
		const waiting = thread?.list.getSnapshot().waiting ?? 0;
		return h(
			'li',
			{ key: m.id, id: `m-${m.id}`, tabindex: -1, class: `message${m.status === 'pending' ? ' pending' : ''}`, part: m.mine ? 'message mine' : 'message' },
			this.avatar(m),
			h(
				'div',
				null,
				this.head(m, this.ago(m.ts)),
				this.body(m),
				!editing &&
					m.status === 'sent' &&
					h(
						'div',
						{ key: 'foot', id: `acts-${m.id}`, class: 'row foot' },
						this.chips(m, open),
						sent &&
							this.state.canReact &&
							!open &&
							h(
								'button',
								{
									key: 'react',
									type: 'button',
									class: 'link',
									part: 'button',
									'aria-expanded': 'false',
									onclick: () => {
										this.opened = m.id;
										this.focusOn(`acts-${m.id}`);
									},
								},
								this.t('react'),
							),
						this.actions(m, () => this.#reply(root, top ? null : m)),
						top &&
							m.replyCount > 0 &&
							h(
								'button',
								{
									key: 'replies',
									id: `replies-${m.id}`,
									type: 'button',
									class: 'link',
									part: 'button',
									'aria-expanded': String(thread !== undefined),
									onclick: () => {
										if (thread) this.#close(root);
										else this.#open(root);
										this.update();
									},
								},
								thread ? this.t('hideReplies') : this.many('repliesOne', 'replies', m.replyCount),
							),
						waiting > 0 &&
							h(
								'button',
								{ key: 'fresh', type: 'button', class: 'link more', part: 'button', onclick: () => this.#showNew(thread!.list) },
								this.many('newRepliesOne', 'newReplies', waiting),
							),
					),
				thread && this.#replies(root, thread),
			),
		);
	}

	#replies(root: string, { list, form, writing }: Thread): VNode {
		const { messages, status, error, hasMore, loadingMore } = list.getSnapshot();
		return h(
			'div',
			{ key: 'replies', class: 'replies', part: 'replies' },
			error && this.#failure(() => void list.refresh()),
			messages.length === 0 && status === 'loading' && !writing && h('p', { class: 'muted small' }, this.t('loading')),
			messages.length > 0 &&
				h(
					'ol',
					{ key: 'list' },
					messages.map((m) => this.#comment(m, root)),
				),
			hasMore && this.#more(list, loadingMore),
			writing && this.state.canWrite && form.view(),
		);
	}

	/** @internal */
	override drawn(): void {
		super.drawn();
		for (const { form } of this.#threads.values()) form.fit();
	}
}
