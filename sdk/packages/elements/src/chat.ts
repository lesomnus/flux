import {
	type Flux,
	type FluxEvent,
	highlight,
	isErased,
	type Member,
	type MemberList,
	type Message,
	type Restriction,
	type SearchList,
	type SearchResult,
} from '@lesomnus/flux';
import { Composer, icon } from './composer.ts';
import { type Child, h, type VNode } from './dom.ts';
import { asPeople, letter } from './people.ts';
import { RoomElement } from './room.ts';

/** This near to the end counts as there, in px. */
const NEAR = 60;
/** What one writes in a row is one block for so long. */
const BLOCK_MS = 5 * 60_000;
/** How many messages are drawn at most, and by how many that moves on; the others stay in memory. */
const DRAWN = 300;
const STEP = 50;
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
	/** The first message that is drawn; while the end is in view the last ones are. */
	#from: string | null = null;
	/** How many there are before the drawn ones, and after them. */
	#before = 0;
	#after = 0;
	/** The first message in view, and how far it is below the edge: it stays there whatever changes above. */
	#anchor: { el: Element; top: number } | null = null;
	readonly #rows = new Map<string, { deps: unknown[]; node: VNode }>();
	#search: { list: SearchList; text: string; stop: () => void } | null = null;
	/** Who is in the room, while that is shown. */
	#members: { list: MemberList; stop: () => void } | null = null;
	/** What is asked about before it is done: to leave, or whom to remove. */
	#asked: string | null = null;
	#flash: string | null = null;
	#jumping = 0;

	/** @internal */
	protected override get follows(): boolean {
		return true;
	}

	/** @internal */
	protected override start(flux: Flux): void {
		super.start(flux);
		const room = this.inRoom!;
		this.#replyTo = null;
		this.#stuck = true;
		this.#seen = this.#line = this.#before = this.#after = 0;
		this.#from = this.#anchor = null;
		this.#rows.clear();
		for (const store of [room.timeline, room.typing, room.presence, flux.connection]) this.watch(store);
		this.onStop(flux.blocks.subscribe(() => this.redraw()));
		this.onStop(() => this.#endMembers());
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
			this.bell.wrote();
		} else if (event.body && !this.flux?.blocks.has(event.sender?.id)) {
			this.arrived(`${this.called(event.sender)}: ${this.plain(event.body)}`, 'arrived');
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
			polls: true,
			typing: (on) => this.inRoom?.setTyping(on),
			above: () =>
				this.#replyTo &&
				h(
					'div',
					{ class: 'answer' },
					h('span', { class: 'quote', dir: 'auto' }, `${this.t('replyingTo', { name: this.called(this.#replyTo.sender) })}: ${this.#gist(this.#replyTo)}`),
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
		// The visitor may have scrolled just now, and the event of it is yet to come.
		if (this.#log?.isConnected && this.#log.scrollTop !== this.#place) this.#scrolled();
	}

	/** @internal */
	protected override drawn(): void {
		super.drawn();
		const log = this.#log;
		if (log?.isConnected) {
			this.#keep();
			if (!this.#stuck) this.#reachUp();
		}
		this.#read();
	}

	/** @internal The keys that scroll go to what has the focus. */
	protected override resting(): HTMLElement | null {
		return this.#log?.isConnected ? this.#log : this.byId('shut');
	}

	/** Keeps the end in view, or else what is being read where it is. */
	#keep(): void {
		const log = this.#log!;
		if (this.#stuck) {
			log.scrollTop = log.scrollHeight;
		} else if (this.#anchor?.el.isConnected) {
			const by = this.#anchor.el.getBoundingClientRect().top - log.getBoundingClientRect().top - this.#anchor.top;
			if (Math.abs(by) > 0.5) log.scrollTop += by;
		}
		this.#place = log.scrollTop;
		this.#look();
	}

	/** Notes what is being read: the first message that is in view as a whole, or else what is there of one. */
	#look(): void {
		const log = this.#log!;
		const { top, bottom } = log.getBoundingClientRect();
		const rows = log.querySelector('ol')!.children;
		let [a, b] = [0, rows.length];
		while (a < b) {
			const mid = (a + b) >> 1;
			if (rows[mid]!.getBoundingClientRect().top >= top) b = mid;
			else a = mid + 1;
		}
		// The lines between messages come and go, and the first message has another look once there are some above it.
		a = Math.min(Math.max(a, 2), rows.length);
		while (rows[a] && !rows[a]!.id) a++;
		if (!rows[a] || rows[a]!.getBoundingClientRect().top >= bottom) while (a > 0 && !rows[--a]!.id);
		const el = rows[a];
		this.#anchor = el ? { el, top: el.getBoundingClientRect().top - top } : null;
	}

	/** This near to an edge there should be more: a screen, or less where the log is short. */
	get #reach(): number {
		return Math.max(NEAR, Math.min(this.#log!.clientHeight, this.#log!.scrollHeight / 4));
	}

	/** Has older messages above what is in view: those in memory, or else the next page. */
	#reachUp(): boolean {
		if (this.#log!.scrollTop >= this.#reach) return false;
		const { hasMore, loadingMore, error } = this.inRoom!.timeline.getSnapshot();
		if (this.#before > 0) this.#move(-STEP);
		else if (hasMore && !loadingMore && !error) void this.inRoom!.timeline.loadMore();
		return true;
	}

	/** Draws other messages. */
	#move(by: number): void {
		const { messages } = this.inRoom!.timeline.getSnapshot();
		const now = messages.findIndex((m) => m.id === this.#from);
		this.#before = Math.max(0, Math.min(now + by, messages.length - DRAWN));
		this.#from = messages[this.#before]?.id ?? null;
		this.update();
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
		const below = log.scrollHeight - log.scrollTop - log.clientHeight;
		if (this.#after === 0 && below < NEAR) this.#stuck = true;
		else if (log.scrollTop < this.#place) this.#stuck = false;
		if (log.scrollTop !== this.#place) {
			this.#place = log.scrollTop;
			this.#look();
			if (!this.#stuck && !this.#reachUp() && this.#after > 0 && below < this.#reach) this.#move(STEP);
		}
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
		const place = () => timeline.getSnapshot().messages.findIndex((m) => m.id === id);
		for (let n = 0; n < JUMP_PAGES && place() < 0 && timeline.getSnapshot().hasMore; n++) {
			await timeline.loadMore();
			if (turn !== this.#jumping || timeline.getSnapshot().error) return;
		}
		if (place() < 0) return this.say(this.t('tooFar'));
		this.#endSearch();
		this.#stuck = false;
		this.#from = timeline.getSnapshot().messages[Math.max(0, place() - DRAWN / 2)]!.id;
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
		if (this.isShut) return [h('section', { class: 'chat', part: 'chat', 'aria-label': this.#title() }, this.shut())];
		return [
			h(
				'section',
				{ class: 'chat', part: 'chat', 'aria-label': this.#title(), ...this.main.drop },
				h(
					'div',
					{ key: 'head', class: 'head row', part: 'header' },
					h('span', { class: 'grow', part: 'title' }, this.#title()),
					h('span', { key: 'here', class: 'muted small' }, !away && here !== null && this.t('here', { n: this.number(here) })),
					h('span', { key: 'away', class: 'muted small', role: 'status' }, away && this.t('reconnecting')),
					this.bell.button(),
					this.#hasMembers &&
						h(
							'button',
							{
								key: 'members',
								id: 'members',
								type: 'button',
								class: 'icon',
								part: 'button',
								'aria-label': this.t('members'),
								'aria-expanded': String(this.#members !== null),
								onclick: () => (this.#members ? this.#endMembers() : this.#beginMembers()),
							},
							icon('M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6M16 4.3a3.5 3.5 0 0 1 0 6.4M18 14.4c2.1.9 3.5 2.9 3.5 5.6'),
						),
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
				this.bell.line(),
				this.#hasMembers && this.#members && this.#panel(this.#members.list),
				this.#search ? this.#found(this.#search) : [this.#pins(), this.#stage()],
				h('div', { key: 'typing', class: 'typing', part: 'typing' }, typing.length > 0 && line),
				h('div', { key: 'foot', class: 'foot' }, this.notes(), this.form()),
			),
		];
	}

	#title(): string {
		const { info } = this.state;
		const label = this.getAttribute('label');
		if (label !== null) return label;
		if (info?.direct) return asPeople(this, info.direct.people, this.session.participant?.id)[0];
		return info?.title || this.t('chat');
	}

	// Who is in it.

	/** Of a conversation of two its title says who is in it, and one does not leave it. */
	get #hasMembers(): boolean {
		const { info } = this.state;
		return info?.access === 'members' && !(info.direct && info.direct.people.length <= 2);
	}

	#beginMembers(): void {
		const list = this.inRoom!.memberList();
		this.#members = { list, stop: list.subscribe(() => this.update()) };
		void list.load();
		this.update();
	}

	#endMembers(): void {
		this.#members?.stop();
		this.#members = this.#asked = null;
		this.update();
	}

	#panel(list: MemberList): VNode {
		const { members, status, error, hasMore, loadingMore } = list.getSnapshot();
		const { role } = this.state.info!;
		return h(
			'div',
			{ key: 'panel', class: 'members', part: 'members', role: 'group', 'aria-label': this.t('members') },
			status === 'loading' && members.length === 0 && h('p', { key: 'loading', class: 'muted', role: 'status' }, this.t('loading')),
			error && h('p', { key: 'error', role: 'alert' }, `${this.t('loadFailed')} `, this.button('tryAgain', () => void list.refresh())),
			h('ul', { key: 'list' }, members.map((m) => this.#member(m))),
			hasMore && this.button('more', () => void list.loadMore(), { disabled: loadingMore }),
			role && h('div', { key: 'leave', class: 'row' }, this.#sure('', 'leave', 'leaveSure', () => this.inRoom!.leave())),
		);
	}

	#member(m: Member): VNode {
		const { participant } = this.session;
		const me = m.id === participant?.id;
		// The server has no name of somebody who wrote nothing yet.
		const name = m.name || (me && participant.name) || this.t('someone');
		const { info } = this.state;
		return h(
			'li',
			{ key: m.id, class: 'row' },
			letter(m.id, name),
			h('span', { class: 'name', dir: 'auto' }, name),
			me && h('span', { class: 'badge', part: 'badge' }, this.t('you')),
			m.role === 'owner' && h('span', { class: 'badge', part: 'badge' }, this.t('owner')),
			h('span', { class: 'grow' }),
			!me && info?.role === 'owner' && !info.direct && this.#sure(m.id, 'removeMember', 'removeSure', () => this.inRoom!.removeMember({ id: m.id }), name),
		);
	}

	/** A button that asks once more. */
	#sure(id: string, text: 'leave' | 'removeMember', question: 'leaveSure' | 'removeSure', work: () => Promise<unknown>, name?: string): Child {
		const ask = (on: boolean) => {
			this.#asked = on ? id : null;
			this.focusOn(`${on ? 'sure' : 'ask'}-${id}`);
		};
		const whom = name === undefined ? {} : { 'aria-label': `${this.t(text)}: ${name}` };
		if (this.#asked !== id) return this.button(text, () => ask(true), { id: `ask-${id}`, ...whom });
		return [
			h('span', { key: 'sure', class: 'small' }, this.t(question)),
			this.button(text, () => {
				this.#asked = null;
				this.act(work());
			}, { key: 'yes', id: `sure-${id}`, class: 'link danger', ...whom }),
			this.button('cancel', () => ask(false)),
		];
	}

	/** Whom one could block: where people make rooms and conversations by themselves. */
	#blockable(m: Message): boolean {
		const { sender } = m;
		if (m.mine || !sender || sender.kind === 'system' || sender.kind === 'staff' || isErased(sender) || !this.session.participant) return false;
		const board = this.session.board;
		return Boolean(board?.direct || board?.memberRooms) || this.state.info?.access === 'members';
	}

	#block(m: Message): void {
		this.opened = null;
		this.act(this.flux?.blocks.block(m.sender!.id).then(() => this.say(this.t('blockedNow', { name: this.nameOf(m.sender) }))));
		this.focusOn(`m-${m.id}`);
	}

	/** @internal One's own block is taken back here. */
	protected override beside(restriction: Restriction | null): Child {
		if (restriction?.code !== 'blocked') return null;
		const me = this.session.participant?.id;
		const whom = this.state.info?.direct?.people.find((p) => p.id !== me && this.flux?.blocks.has(p.id));
		return whom && [' ', this.button('unblock', () => this.act(this.flux?.blocks.unblock(whom.id)))];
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
							h('button', { type: 'button', class: 'quote', dir: 'auto', onclick: () => void this.#jump(m.id) }, `${this.called(m.sender)}: ${this.#gist(m)}`),
							this.state.canPin && this.button('unpin', () => this.act(this.inRoom?.unpin(m))),
						),
					),
				),
			)
		);
	}

	#gist(m: { body: string | null; files: Message['files']; sender: Message['sender']; blocked?: boolean }): string {
		if (m.blocked ?? this.flux?.blocks.has(m.sender?.id)) return this.t('blockedMessage');
		return (m.body && this.plain(m.body)) || m.files.map((f) => f.name).join(', ');
	}

	#stage(): VNode {
		const { messages, status, error, hasMore, loadingMore, headSeq } = this.inRoom!.timeline.getSnapshot();
		// One that is gone was the oldest, or of another life of the room.
		let from = this.#stuck ? Math.max(0, messages.length - DRAWN) : Math.max(0, messages.findIndex((m) => m.id === this.#from));
		// Older ones came in, and are drawn at once: at the very top there would be no room to move what is there.
		if (!this.#stuck && this.#before === 0) from = Math.max(0, from - STEP);
		const part = messages.slice(from, from + DRAWN);
		this.#from = part[0]?.id ?? null;
		this.#before = from;
		this.#after = messages.length - from - part.length;
		let byId: Map<string, Message> | undefined;
		const find = (id: string) => (byId ??= new Map(messages.map((m) => [m.id, m]))).get(id) ?? null;
		const fresh = this.#line > 0 ? messages.find((m) => m.seq !== null && m.seq > this.#line && !m.mine) : undefined;
		const rows: Child[] = [];
		// What is above and not drawn counts, or the first row would be another one once it is.
		let last: Message | undefined = messages[from - 1];
		for (const m of part) {
			const newDay = !last || new Date(last.ts).toDateString() !== new Date(m.ts).toDateString();
			if (newDay || m === part[0]) rows.push(h('li', { key: `day ${m.id}`, class: 'rule' }, this.when(m.ts, { dateStyle: 'long' })));
			const isNew = m === fresh;
			if (isNew) rows.push(h('li', { key: 'new', class: 'rule new', part: 'divider' }, this.t('newMessages')));
			const block =
				!newDay && !isNew && last!.sender?.id === m.sender?.id && last!.sender?.name === m.sender?.name && !m.replyTo && Date.parse(m.ts) - Date.parse(last!.ts) < BLOCK_MS;
			rows.push(this.#row(m, block, m.replyTo ? find(m.replyTo) : undefined));
			last = m;
		}
		const drawn = new Set(part.map((m) => m.id));
		for (const id of this.#rows.keys()) if (!drawn.has(id)) this.#rows.delete(id);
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
						const o = new ResizeObserver(() => this.#log === el && el.isConnected && this.#keep());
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
				(headSeq > this.#seen || this.#after > 0) &&
				h(
					'button',
					{ key: 'jump', type: 'button', class: 'jump', part: 'jump', onclick: () => this.#toEnd() },
					`↓ ${this.t(headSeq > this.#seen ? 'newMessages' : 'toNewest')}`,
				),
		);
	}

	/** A message that did not change is the same object, and so is its row, which is not looked at again then. */
	#row(m: Message, block: boolean, answers: Message | null | undefined): VNode {
		const { canWrite, canReact, canPin, pins } = this.state;
		const me = this.session.participant;
		const special = this.opened === m.id || this.editing?.id === m.id;
		const deps = [
			m, block, answers, canWrite, canReact, canPin, pins, me, this.version, this.state.content, this.state.canVote, this.#flash === m.id, this.language,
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
		const acts = m.status === 'sent' && !m.redacted && !m.blocked && this.editing?.id !== m.id;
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
				block ? h('span', { class: 'sr' }, `${this.called(m.sender)}:`) : this.head(m, this.when(m.ts, { timeStyle: 'short' })),
				named && h('span', { key: 'named', class: 'sr' }, this.t('mentionsYou')),
				answers !== undefined && h('p', { key: 'answers', class: 'quote', dir: 'auto' }, answers ? `${this.called(answers.sender)}: ${this.#gist(answers)}` : '…'),
				this.body(m),
				block && m.edited && !m.redacted && h('span', { key: 'edited', class: 'muted small' }, `(${this.t('edited')})`),
				(chips.length > 0 || open) && h('div', { key: 'acts', id: `acts-${m.id}`, class: 'acts' }, chips, open && this.actions(m, () => this.#answer(m)), open && this.#blockable(m) && this.button('block', () => this.#block(m))),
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
						onclick: (e: MouseEvent) => {
							this.#menu(m, !open);
							// With the keyboard one goes on to what can be done.
							if (!open && e.detail === 0) this.focusOn(`acts-${m.id}`);
						},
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
				h('span', { class: 'who' }, this.called(e.sender)),
				' ',
				h('time', { datetime: e.ts }, this.when(e.ts, { dateStyle: 'medium', timeStyle: 'short' })),
				h(
					'div',
					{ class: 'body', dir: 'auto' },
					matches.length > 0 && !this.flux?.blocks.has(e.sender?.id) ? highlight(e.body, matches).map((s) => (s.match ? h('mark', null, s.text) : s.text)) : this.#gist(e),
				),
			),
		);
	}
}
