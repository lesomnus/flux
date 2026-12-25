import { type Flux, type FluxEvent, highlight, type Message, type SearchList, type SearchResult } from '@lesomnus/flux';
import { Composer, icon } from './composer.ts';
import { type Child, h, type VNode } from './dom.ts';
import { RoomElement } from './room.ts';

/** This near to the end counts as there, in px. */
const NEAR = 60;
/** What one writes in a row is one block for so long. */
const BLOCK_MS = 5 * 60_000;
/** How many pages back a message that was found is looked for. */
const JUMP_PAGES = 20;

/**
 * `<flux-chat url board room>`: a live chat with typing, presence, pins, mentions and
 * files. It is as high as `--flux-height`, 30rem without it.
 */
export class FluxChat extends RoomElement {
	#replyTo: Message | null = null;
	#log: HTMLElement | null = null;
	/** Whether the end is in view, and is to stay so. */
	#stuck = true;
	/** Where the log was scrolled to last. */
	#place = 0;
	#visible = true;
	/** The newest seq the visitor has seen. */
	#seen = 0;
	/** What came after it is new: where the line is drawn. */
	#line = 0;
	/** What was drawn last, to keep the place when older messages come in above. */
	#top: { first: string | undefined; height: number; at: number } = { first: undefined, height: 0, at: 0 };
	readonly #rows = new Map<string, { deps: unknown[]; node: VNode }>();
	#search: { list: SearchList; text: string; stop: () => void } | null = null;
	#flash: string | null = null;
	#jumping = 0;

	/** @internal */
	protected override get live(): boolean {
		return true;
	}

	/** @internal */
	protected override start(flux: Flux): void {
		super.start(flux);
		const room = this.inRoom!;
		this.#replyTo = null;
		this.#stuck = true;
		this.#seen = this.#line = 0;
		this.#rows.clear();
		for (const store of [room.timeline, room.typing, room.presence, flux.connection]) this.watch(store);
		const sub = room.subscribe();
		sub.ready.catch((error) => this.failed(error));
		this.onStop(() => sub.close());
		this.onStop(() => this.#endSearch());
		this.onStop(room.onEvent((e) => this.#heard(e)));

		const look = () => this.update();
		document.addEventListener('visibilitychange', look);
		this.onStop(() => document.removeEventListener('visibilitychange', look));
		if (typeof IntersectionObserver !== 'undefined') {
			const o = new IntersectionObserver(([e]) => {
				this.#visible = e!.isIntersecting;
				look();
			});
			o.observe(this);
			this.onStop(() => o.disconnect());
		}
		void room.info().then(
			({ readSeq }) => {
				// The first page may have been drawn, and read, before this came.
				if (this.inRoom === room && this.#line === 0) this.#line = readSeq;
				look();
			},
			() => {},
		);
	}

	#heard(event: FluxEvent): void {
		if (event.type !== 'm.message') return;
		const mine = event.sender?.id === this.session.participant?.id;
		this.tell('flux-message', { event, mine });
		if (mine) {
			this.#stuck = true;
			this.#line = 0;
		} else if (event.body) {
			this.say(`${this.nameOf(event.sender)}: ${event.body}`);
		}
	}

	/** @internal */
	protected makeMain(): Composer {
		return new Composer(this, {
			id: 'write',
			label: () => this.t('writeMessage'),
			button: () => this.t('send'),
			compact: true,
			enter: true,
			people: () => this.people(),
			typing: (on) => this.inRoom?.setTyping(on),
			above: () =>
				this.#replyTo &&
				h(
					'div',
					{ class: 'answer' },
					h('span', { class: 'quote', dir: 'auto' }, `${this.t('replyingTo', { name: this.nameOf(this.#replyTo.sender) })}: ${this.#replyTo.body}`),
					h('button', { type: 'button', 'aria-label': this.t('cancel'), onclick: () => this.#answer(null) }, '✕'),
				),
			submit: (draft) => {
				const to = this.#replyTo;
				this.#replyTo = null;
				this.#stuck = true;
				return this.inRoom!.send({ ...draft, ...(to ? { replyTo: to.id, ...(to.thread ? { thread: to.thread } : {}) } : {}) });
			},
		});
	}

	#answer(m: Message | null): void {
		this.#replyTo = m;
		this.opened = null;
		this.focusOn('write');
	}

	/** @internal */
	protected shown(): Iterable<Message> {
		return this.inRoom?.timeline.getSnapshot().messages ?? [];
	}

	// Where the visitor is.

	/** @internal */
	protected override beforeDraw(): void {
		super.beforeDraw();
		if (this.#log) this.#top = { ...this.#top, height: this.#log.scrollHeight, at: this.#log.scrollTop };
	}

	/** @internal */
	protected override drawn(): void {
		super.drawn();
		const log = this.#log;
		const first = this.inRoom?.timeline.getSnapshot().messages[0]?.id;
		if (log?.isConnected) {
			if (this.#stuck) log.scrollTop = log.scrollHeight;
			else if (first !== this.#top.first) log.scrollTop = this.#top.at + (log.scrollHeight - this.#top.height);
			this.#place = log.scrollTop;
		}
		this.#top.first = first;
		this.#read();
	}

	#read(): void {
		const { status, headSeq } = this.inRoom!.timeline.getSnapshot();
		if (status !== 'live' || !this.state.info || headSeq <= this.#seen) return;
		const looks = this.#stuck && this.#visible && !this.#search && document.visibilityState !== 'hidden';
		if (!looks) {
			// The line goes to where the visitor stopped to look, once.
			if (this.#line < this.#seen) {
				this.#line = this.#seen;
				this.update();
			}
			return;
		}
		this.#seen = headSeq;
		if (this.session.participant) this.inRoom!.markRead(headSeq).catch(() => {});
	}

	readonly #scrolled = (): void => {
		const log = this.#log!;
		const was = this.#stuck;
		// What grows below, such as a picture, moves the end away too; only going up lets go of it.
		if (log.scrollHeight - log.scrollTop - log.clientHeight < NEAR) this.#stuck = true;
		else if (log.scrollTop < this.#place) this.#stuck = false;
		this.#place = log.scrollTop;
		const { hasMore, loadingMore, error } = this.inRoom!.timeline.getSnapshot();
		if (log.scrollTop < NEAR && hasMore && !loadingMore && !error && !this.#stuck) void this.inRoom!.timeline.loadMore();
		if (was !== this.#stuck) this.update();
	};

	#toEnd(): void {
		this.#stuck = true;
		this.update();
	}

	/** Shows a message, which may have to be read first. */
	async #jump(id: string): Promise<void> {
		const { timeline } = this.inRoom!;
		const turn = ++this.#jumping;
		const there = () => timeline.getSnapshot().messages.some((m) => m.id === id);
		for (let n = 0; n < JUMP_PAGES && !there() && timeline.getSnapshot().hasMore; n++) {
			await timeline.loadMore();
			if (turn !== this.#jumping || timeline.getSnapshot().error) return;
		}
		if (!there()) return this.say(this.t('tooFar'));
		this.#endSearch();
		this.#stuck = false;
		this.#flash = id;
		this.focusOn(`m-${id}`);
		setTimeout(() => {
			if (this.#flash !== id) return;
			this.#flash = null;
			this.update();
		}, 2_000);
	}

	// Drawing.

	/** @internal */
	protected view(): Child[] {
		const room = this.inRoom!;
		const here = room.presence.getSnapshot();
		const away = room.timeline.getSnapshot().status === 'reconnecting';
		const typing = room.typing.getSnapshot();
		const line = typing.length === 1 ? this.t('typingOne', { name: this.nameOf(typing[0]!) }) : this.t('typingMany', { n: this.number(typing.length) });
		const finds = this.session.board?.features.search;
		return [
			h(
				'section',
				{ class: 'chat', part: 'chat', 'aria-label': this.#title(), ...this.main.drop },
				h(
					'div',
					{ key: 'head', class: 'head row', part: 'header' },
					h('span', { class: 'grow', part: 'title' }, this.#title()),
					h('span', { class: 'muted small', role: 'status' }, away ? this.t('reconnecting') : here !== null && this.t('here', { n: this.number(here) })),
					finds &&
						h(
							'button',
							{
								key: 'search',
								id: 'find',
								type: 'button',
								class: 'icon',
								part: 'button',
								'aria-label': this.t(this.#search ? 'closeSearch' : 'search'),
								'aria-expanded': String(this.#search !== null),
								onclick: () => (this.#search ? this.#endSearch() : this.#beginSearch()),
							},
							icon(this.#search ? 'M6 6l12 12M18 6 6 18' : 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M16.2 16.2 20.5 20.5'),
						),
				),
				this.#search ? this.#found(this.#search) : [this.#pins(), this.#stage()],
				h('div', { key: 'typing', class: 'typing', part: 'typing' }, typing.length > 0 && line),
				h('div', { key: 'foot', class: 'foot' }, this.notes(), this.form()),
			),
		];
	}

	#title(): string {
		return this.getAttribute('label') ?? this.t('chat');
	}

	#pins(): Child {
		const { pins } = this.state;
		return (
			pins.length > 0 &&
			h(
				'details',
				{ key: 'pins', class: 'pins', part: 'pins' },
				h('summary', null, `📌 ${this.t('pinned')} (${this.number(pins.length)})`),
				h(
					'ul',
					null,
					pins.map((m) =>
						h(
							'li',
							{ key: m.id },
							h('button', { type: 'button', class: 'quote', dir: 'auto', onclick: () => void this.#jump(m.id) }, `${this.nameOf(m.sender)}: ${this.#gist(m)}`),
							this.state.canPin && this.button('unpin', () => this.act(this.inRoom?.unpin(m))),
						),
					),
				),
			)
		);
	}

	#gist(m: { body: string | null; files: Message['files'] }): string {
		return m.body || m.files.map((f) => f.name).join(', ');
	}

	#stage(): VNode {
		const { messages, status, error, hasMore, loadingMore, headSeq } = this.inRoom!.timeline.getSnapshot();
		const byId = new Map(messages.map((m) => [m.id, m]));
		const rows: Child[] = [];
		let last: Message | undefined;
		let drawn = false;
		for (const m of messages) {
			const day = new Date(m.ts).toDateString();
			const newDay = !last || new Date(last.ts).toDateString() !== day;
			if (newDay) rows.push(h('li', { key: `day ${day}`, class: 'rule' }, this.when(m.ts, { dateStyle: 'long' })));
			const isNew: boolean = !drawn && this.#line > 0 && m.seq !== null && m.seq > this.#line && !m.mine;
			if (isNew) rows.push(h('li', { key: 'new', class: 'rule new', part: 'divider' }, this.t('newMessages')));
			drawn ||= isNew;
			const block =
				!newDay && !isNew && last!.sender?.id === m.sender?.id && !m.replyTo && Date.parse(m.ts) - Date.parse(last!.ts) < BLOCK_MS;
			rows.push(this.#row(m, block, m.replyTo ? (byId.get(m.replyTo) ?? null) : undefined));
			last = m;
		}
		for (const id of this.#rows.keys()) if (!byId.has(id)) this.#rows.delete(id);
		return h(
			'div',
			{ key: 'stage', class: 'stage' },
			h(
				'div',
				{
					class: 'log',
					part: 'log',
					role: 'log',
					// It would read out older messages too. What is new is said by notes().
					'aria-live': 'off',
					'aria-label': this.#title(),
					'aria-busy': String(status === 'loading'),
					tabindex: 0,
					onscroll: this.#scrolled,
					ref: (el: HTMLElement) => {
						this.#log = el;
						if (typeof ResizeObserver === 'undefined') return;
						const o = new ResizeObserver(() => this.#stuck && (el.scrollTop = el.scrollHeight));
						o.observe(el);
						o.observe(el.querySelector('ol')!);
					},
				},
				hasMore && h('p', { key: 'older', class: 'center' }, this.button('older', () => void this.inRoom!.timeline.loadMore(), { disabled: loadingMore })),
				error && h('p', { key: 'error', class: 'notice', role: 'alert' }, error.code === 'banned' ? this.explain(error) : this.t('loadFailed')),
				messages.length === 0 && status === 'loading' && h('p', { key: 'loading', class: 'muted center' }, this.t('loading')),
				messages.length === 0 && status === 'live' && h('p', { key: 'none', class: 'muted center' }, this.t('noMessages')),
				h('ol', { key: 'list', part: 'list' }, rows),
			),
			!this.#stuck &&
				headSeq > this.#seen &&
				h('button', { key: 'jump', type: 'button', class: 'jump', part: 'jump', onclick: () => this.#toEnd() }, `↓ ${this.t('newMessages')}`),
		);
	}

	/** A message that did not change is the same object, and so is its row, which is not looked at again then. */
	#row(m: Message, block: boolean, answers: Message | null | undefined): VNode {
		const { canWrite, canReact, canPin, pins } = this.state;
		const me = this.session.participant;
		const special = this.opened === m.id || this.editing?.id === m.id;
		const deps = [
			m, block, answers, canWrite, canReact, canPin, pins, me, this.version, this.#flash === m.id, this.language,
			this.strings, this.getAttribute('reactions'),
		];
		const kept = this.#rows.get(m.id);
		if (!special && kept && kept.deps.every((d, i) => d === deps[i])) return kept.node;
		const node = this.#message(m, block, answers, me !== null && m.mentions.includes(me.id));
		if (special) this.#rows.delete(m.id);
		else this.#rows.set(m.id, { deps, node });
		return node;
	}

	#message(m: Message, block: boolean, answers: Message | null | undefined, named: boolean): VNode {
		const open = this.opened === m.id;
		const acts = m.status === 'sent' && !m.redacted && this.editing?.id !== m.id;
		const chips = this.chips(m, open && this.state.canReact);
		const cls = ['message', block && 'more', named && 'named', m.status === 'pending' && 'pending', this.#flash === m.id && 'flash'];
		return h(
			'li',
			{
				key: m.id,
				id: `m-${m.id}`,
				tabindex: -1,
				class: cls.filter(Boolean).join(' '),
				part: `message${m.mine ? ' mine' : ''}${named ? ' mentioned' : ''}`,
				onkeydown: (e: KeyboardEvent) => {
					if (e.key === 'Escape' && open) this.#menu(m, false);
				},
			},
			block ? h('span', { class: 'gutter' }) : this.avatar(m),
			h(
				'div',
				{ class: 'text' },
				block ? h('span', { class: 'sr' }, `${this.nameOf(m.sender)}:`) : this.head(m, this.when(m.ts, { timeStyle: 'short' })),
				named && h('span', { key: 'named', class: 'sr' }, this.t('mentionsYou')),
				answers !== undefined && h('p', { key: 'answers', class: 'quote', dir: 'auto' }, answers ? `${this.nameOf(answers.sender)}: ${this.#gist(answers)}` : '…'),
				this.body(m),
				block && m.edited && !m.redacted && h('span', { key: 'edited', class: 'muted small' }, `(${this.t('edited')})`),
				(chips.length > 0 || open) && h('div', { key: 'acts', class: 'acts' }, chips, open && this.actions(m, () => this.#answer(m))),
			),
			acts &&
				h(
					'button',
					{
						key: 'dots',
						id: `dots-${m.id}`,
						type: 'button',
						class: 'dots',
						part: 'button',
						'aria-label': this.t('actions'),
						'aria-expanded': String(open),
						onclick: () => this.#menu(m, !open),
					},
					'⋯',
				),
		);
	}

	#menu(m: Message, open: boolean): void {
		this.opened = open ? m.id : null;
		if (open && this.shadowRoot!.activeElement?.id === `dots-${m.id}`) this.update();
		else this.focusOn(`dots-${m.id}`);
	}

	// Search.

	#beginSearch(): void {
		const list = this.flux!.searchList({ room: this.inRoom!.name });
		this.#search = { list, text: '', stop: list.subscribe(() => this.update()) };
		this.focusOn('query');
	}

	#endSearch(): void {
		if (!this.#search) return;
		this.#search.stop();
		this.#search.list.clear();
		this.#search = null;
		this.#stuck = true;
		this.focusOn('find');
	}

	#found(search: { list: SearchList; text: string }): Child {
		const { results, status, error, hasMore, loadingMore, complete, query } = search.list.getSnapshot();
		return [
			h(
				'div',
				{ key: 'query', class: 'search', role: 'search' },
				h('input', {
					id: 'query',
					type: 'search',
					part: 'input',
					'aria-label': this.t('search'),
					placeholder: this.t('search'),
					value: search.text,
					oninput: (e: Event) => {
						search.text = (e.target as HTMLInputElement).value;
						search.list.search(search.text);
					},
					onkeydown: (e: KeyboardEvent) => {
						if (e.key === 'Escape' && !e.isComposing) this.#endSearch();
					},
				}),
			),
			h(
				'div',
				{ key: 'found', class: 'found', part: 'found', 'aria-busy': String(status === 'loading') },
				error && h('p', { key: 'error', class: 'error center', role: 'alert' }, this.explain(error)),
				h('ul', { key: 'list', 'aria-label': this.t('found') }, results.map((r) => this.#result(r))),
				status === 'ready' && results.length === 0 && h('p', { key: 'none', class: 'muted center', role: 'status' }, this.t(hasMore ? 'nothingYet' : 'nothingFound')),
				hasMore && h('p', { key: 'more', class: 'center' }, this.button('searchOn', () => void search.list.loadMore(), { disabled: loadingMore })),
				query && status === 'ready' && !complete && h('p', { key: 'partly', class: 'muted small center' }, this.t('searchPartly')),
			),
		];
	}

	#result({ event: e, matches }: SearchResult): VNode {
		return h(
			'li',
			{ key: e.id },
			h(
				'button',
				{ type: 'button', onclick: () => void this.#jump(e.id) },
				h('span', { class: 'who' }, this.nameOf(e.sender)),
				' ',
				h('time', { datetime: e.ts }, this.when(e.ts, { dateStyle: 'medium', timeStyle: 'short' })),
				h(
					'div',
					{ class: 'body', dir: 'auto' },
					matches.length > 0 ? highlight(e.body, matches).map((s) => (s.match ? h('mark', null, s.text) : s.text)) : this.#gist(e),
				),
			),
		);
	}
}
