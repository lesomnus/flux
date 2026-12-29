import type { Flux, FluxEvent, Message, MessageDraft, MessageWindow, Participant, Restriction, WindowTarget } from '@lesomnus/flux';
import { asPeople, type Child, h, icon, type VNode } from './node.ts';
import type { Finder, People } from './panels.ts';
import type { RoomElement } from './room.ts';

/** This near to the end counts as there, in px. */
const NEAR = 60;
/** What one writes in a row is one block for so long. */
const BLOCK_MS = 5 * 60_000;
/** How many messages are drawn at most, and by how many that moves on; the others stay in memory. */
const DRAWN = 300;
const STEP = 50;
/** How long who left stays on screen, in ms: whoever reloads the page is back before. */
const LEAVE_MS = 1_500;
/** So many of who is here are drawn, and the others counted. */
const FACES = 8;

/** What `<flux-chat>` shows, from when its room is there until it is another one. */
export class ChatView {
	readonly #host: RoomElement;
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
	#search: Finder | null = null;
	/** Who is in the room, while that is shown. */
	#members: People | null = null;
	/** Who is here, and who just left, with the end of that. */
	readonly #here = new Map<string, { who: Participant; leaves?: ReturnType<typeof setTimeout> | undefined }>();
	#flash: string | null = null;
	/** What is shown in place of the timeline: the messages around one that is not in it. The timeline goes on underneath. */
	#around: MessageWindow | null = null;
	#unlook: () => void = () => {};
	/** The message it is around is yet to be brought into view. */
	#center = false;
	#idled = false;

	constructor(host: RoomElement, flux: Flux) {
		this.#host = host;
		const room = host.inRoom!;
		for (const store of [room.timeline, room.typing, room.presence, room.present, flux.connection]) host.watch(store);
		host.onStop(() => this.#nobody());
		this.#host.onStop(flux.blocks.subscribe(() => this.#host.redraw()));
		this.#host.onStop(() => this.#endMembers());
		this.#host.onStop(() => this.#endSearch());
		this.#host.onStop(() => this.#leave());
		this.#host.onStop(room.onEvent((e) => this.#heard(e)));

		const look = () => this.#host.update();
		document.addEventListener('visibilitychange', look);
		this.#host.onStop(() => document.removeEventListener('visibilitychange', look));
		if (typeof IntersectionObserver !== 'undefined') {
			const o = new IntersectionObserver(([e]) => {
				this.#visible = e!.isIntersecting;
				look();
			});
			o.observe(host);
			this.#host.onStop(() => o.disconnect());
		}
		void room.info().then(
			({ readSeq }) => {
				// The first page may have been drawn, and read, before this came.
				if (this.#host.inRoom === room && this.#line === 0) this.#line = readSeq;
				look();
			},
			() => {},
		);
	}

	#heard(event: FluxEvent): void {
		if (event.type !== 'm.message') return;
		const mine = event.sender?.id === this.#host.session.participant?.id;
		this.#host.tell('flux-message', { event, mine });
		if (mine) {
			if (!this.#around) this.#stuck = true;
			this.#line = 0;
			this.#host.bell?.wrote();
		} else if (event.body && !this.#host.flux?.blocks.has(event.sender?.id)) {
			this.#host.arrived(`${this.#host.called(event.sender)}: ${this.#host.plain(event.body)}`, 'arrived');
		}
	}

	/** What the form says above the text: whom one answers. */
	above(): Child {
		return (
			this.#replyTo &&
			h(
				'div',
				{ class: 'answer' },
				h('span', { class: 'quote', dir: 'auto' }, `${this.#host.t('replyingTo', { name: this.#host.called(this.#replyTo.sender) })}: ${this.#gist(this.#replyTo)}`),
				h('button', { type: 'button', 'aria-label': this.#host.t('cancel'), onclick: () => this.#answer(null) }, '✕'),
			)
		);
	}

	submit(draft: MessageDraft): Promise<unknown> {
		const to = this.#replyTo;
		this.#replyTo = null;
		this.#leave();
		this.#stuck = true;
		return this.#host.inRoom!.send({ ...draft, ...(to ? { replyTo: to.id, ...(to.thread ? { thread: to.thread } : {}) } : {}) });
	}

	#answer(m: Message | null): void {
		this.#replyTo = m;
		this.#host.opened = null;
		this.#host.focusOn('write');
	}

	// Where the visitor is.

	beforeDraw(): void {
		// The visitor may have scrolled just now, and the event of it is yet to come.
		if (this.#log?.isConnected && this.#log.scrollTop !== this.#place) this.#scrolled();
	}

	drawn(): void {
		const log = this.#log;
		if (log?.isConnected) {
			this.#keep();
			if (this.#around) this.#edges(this.#around);
			else if (!this.#stuck) this.#reachUp();
		}
		this.#read();
		if (!this.#idled && (this.#finds || this.#hasMembers)) {
			this.#idled = true;
			const ahead = () => this.#host.isConnected && this.#host.ahead('panels');
			// Safari has no such callback.
			if ('requestIdleCallback' in globalThis) requestIdleCallback(ahead);
			else setTimeout(ahead, 500);
		}
	}

	get #finds(): boolean {
		return this.#host.session.board?.features.search ?? false;
	}

	/** The keys that scroll go to what has the focus. */
	resting(): HTMLElement | null {
		return this.#log?.isConnected ? this.#log : this.#host.byId('shut');
	}

	/** Keeps the end in view, or else what is being read where it is. */
	#keep(): void {
		const log = this.#log!;
		if (this.#center && this.#around) {
			const el = this.#host.byId(`m-${this.#around.target}`);
			if (el) log.scrollTop += el.getBoundingClientRect().top - log.getBoundingClientRect().top - (log.clientHeight - el.offsetHeight) / 2;
			this.#center = this.#around.getSnapshot().status === 'loading';
		} else if (this.#stuck) {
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
		const { hasMore, loadingMore, error } = this.#host.inRoom!.timeline.getSnapshot();
		if (this.#before > 0) this.#move(-STEP);
		else if (hasMore && !loadingMore && !error) void this.#host.inRoom!.timeline.loadMore();
		return true;
	}

	/** Has more on both sides of a message that was looked up. */
	#edges(around: MessageWindow): void {
		const log = this.#log!;
		const { status, error, atStart, atEnd, loadingOlder, loadingNewer } = around.getSnapshot();
		// In a page that does not show it every edge is near.
		if (status !== 'ready' || error || log.clientHeight === 0) return;
		if (!atStart && !loadingOlder && log.scrollTop < this.#reach) void around.loadOlder();
		if (!atEnd && !loadingNewer && log.scrollHeight - log.scrollTop - log.clientHeight < this.#reach) void around.loadNewer();
	}

	/** Draws other messages. */
	#move(by: number): void {
		const { messages } = this.#host.inRoom!.timeline.getSnapshot();
		const now = messages.findIndex((m) => m.id === this.#from);
		this.#before = Math.max(0, Math.min(now + by, messages.length - DRAWN));
		this.#from = messages[this.#before]?.id ?? null;
		this.#host.update();
	}

	#read(): void {
		const { status, headSeq } = this.#host.inRoom!.timeline.getSnapshot();
		if (status !== 'live' || !this.#host.state.info || headSeq <= this.#seen) return;
		const looks = this.#stuck && this.#visible && !this.#search && !this.#around && document.visibilityState !== 'hidden';
		if (!looks) {
			// The line goes to where the visitor stopped to look, once.
			if (this.#line < this.#seen) {
				this.#line = this.#seen;
				this.#host.update();
			}
			return;
		}
		this.#seen = headSeq;
		if (this.#host.session.participant) this.#host.inRoom!.markRead(headSeq).catch(() => {});
	}

	readonly #scrolled = (): void => {
		const log = this.#log!;
		if (this.#around) {
			if (log.scrollTop === this.#place) return;
			this.#place = log.scrollTop;
			this.#look();
			return this.#edges(this.#around);
		}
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
		if (was !== this.#stuck) this.#host.update();
	};

	#toEnd(): void {
		this.#stuck = true;
		this.#host.update();
	}

	/** Shows a message: in the timeline if it is there, or else with what is around it. */
	#jump(to: WindowTarget): void {
		const { id } = to;
		const room = this.#host.inRoom!;
		const { messages } = room.timeline.getSnapshot();
		const at = messages.findIndex((m) => m.id === id);
		this.#leave();
		this.#endSearch();
		this.#stuck = false;
		if (at < 0) {
			this.#around = room.around(to);
			this.#unlook = this.#around.subscribe(() => this.#host.update());
			return this.#seek(this.#around);
		}
		this.#from = messages[Math.max(0, at - DRAWN / 2)]!.id;
		this.#flash = id;
		this.#host.focusOn(`m-${id}`);
		setTimeout(() => {
			if (this.#flash !== id) return;
			this.#flash = null;
			this.#host.update();
		}, 2_000);
	}

	#seek(around: MessageWindow): void {
		this.#center = true;
		void around.refresh().then(() => {
			// Where there is no such message, all one can do is to go back.
			if (this.#around === around) this.#host.focusOn(around.getSnapshot().status === 'ready' ? `m-${around.target}` : 'latest');
		});
		this.#host.update();
	}

	/** Goes back to the timeline, at its end. */
	#leave(): void {
		if (!this.#around) return;
		this.#unlook();
		this.#around = null;
		this.#toEnd();
	}

	/** What is shown and may not be in the timeline. */
	get found(): readonly Message[] {
		return this.#around?.getSnapshot().messages ?? [];
	}

	// Drawing.

	view(): Child[] {
		const room = this.#host.inRoom!;
		const people = this.#people();
		const counted = room.presence.getSnapshot();
		const here = counted === null ? null : counted + [...this.#here.values()].filter((p) => p.leaves).length;
		const away = room.timeline.getSnapshot().status === 'reconnecting';
		const typing = room.typing.getSnapshot();
		const line = typing.length === 1 ? this.#host.t('typingOne', { name: this.#host.nameOf(typing[0]!) }) : this.#host.t('typingMany', { n: this.#host.number(typing.length) });
		if (this.#host.isShut) return [h('section', { class: 'chat', part: 'chat', 'aria-label': this.#title() }, this.#host.shut())];
		return [
			h(
				'section',
				{ class: 'chat', part: 'chat', 'aria-label': this.#title(), ...this.#host.main.drop },
				h(
					'div',
					{ key: 'head', class: 'head row', part: 'header' },
					h('span', { class: 'grow', part: 'title' }, this.#title()),
					h('span', { key: 'here', class: 'muted small' }, !away && here !== null && this.#host.t('here', { n: this.#host.number(here) })),
					h('span', { key: 'away', class: 'muted small', role: 'status' }, away && this.#host.t('reconnecting')),
					this.#host.bell?.button(),
					this.#hasMembers &&
						h(
							'button',
							{
								key: 'members',
								id: 'members',
								type: 'button',
								class: 'icon',
								part: 'button',
								'aria-label': this.#host.t('members'),
								'aria-expanded': String(this.#members !== null),
								...this.#host.soon('panels'),
								onclick: () => (this.#members ? this.#endMembers() : this.#beginMembers()),
							},
							icon('M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6M16 4.3a3.5 3.5 0 0 1 0 6.4M18 14.4c2.1.9 3.5 2.9 3.5 5.6'),
						),
					this.#finds &&
						h(
							'button',
							{
								key: 'search',
								id: 'find',
								type: 'button',
								class: 'icon',
								part: 'button',
								'aria-label': this.#host.t(this.#search ? 'closeSearch' : 'search'),
								'aria-expanded': String(this.#search !== null),
								...this.#host.soon('panels'),
								onclick: () => (this.#search ? this.#endSearch() : this.#beginSearch()),
							},
							icon(this.#search ? 'M6 6l12 12M18 6 6 18' : 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M16.2 16.2 20.5 20.5'),
						),
				),
				this.#host.bell?.line(),
				people,
				this.#hasMembers && this.#members?.view(),
				this.#search ? this.#search.view() : [this.#pins(), this.#bar(), this.#stage()],
				h('div', { key: 'typing', class: 'typing', part: 'typing' }, typing.length > 0 && line),
				h('div', { key: 'foot', class: 'foot' }, this.#host.notes(), this.#host.form()),
			),
		];
	}

	#title(): string {
		const { info } = this.#host.state;
		const label = this.#host.getAttribute('label');
		if (label !== null) return label;
		if (info?.direct) return asPeople(this.#host, info.direct.people, this.#host.session.participant?.id)[0];
		return info?.title || this.#host.t('chat');
	}

	// Who is here.

	#people(): Child {
		const now = this.#host.inRoom!.present.getSnapshot();
		if (!now || now.truncated) {
			this.#nobody();
			return null;
		}
		const there = new Set(now.participants.map((p) => p.id));
		for (const who of now.participants) {
			clearTimeout(this.#here.get(who.id)?.leaves);
			this.#here.set(who.id, { who });
		}
		for (const [id, p] of this.#here) {
			if (there.has(id) || p.leaves) continue;
			// Whom one blocks goes at once.
			if (this.#host.flux?.blocks.has(id)) this.#here.delete(id);
			else
				p.leaves = setTimeout(() => {
					this.#here.delete(id);
					this.#host.update();
				}, LEAVE_MS);
		}
		if (this.#here.size === 0) return null;
		const all = [...this.#here.values()].map(({ who }) => ({ who, name: this.#host.nameOf(who) }));
		all.sort((a, b) => a.name.localeCompare(b.name, this.#host.language) || (a.who.id < b.who.id ? -1 : 1));
		const more = all.length - FACES;
		return h(
			'ul',
			{ key: 'present', class: 'present', part: 'present', 'aria-label': this.#host.t('whoIsHere') },
			all.slice(0, FACES).map(({ who, name }) => h('li', { key: who.id, class: 'person', part: 'person' }, this.#host.picture(who, name), h('span', { dir: 'auto' }, name))),
			more > 0 && h('li', { key: 'more', class: 'muted', part: 'present-more' }, this.#host.t('andMore', { n: this.#host.number(more) })),
		);
	}

	#nobody(): void {
		for (const p of this.#here.values()) clearTimeout(p.leaves);
		this.#here.clear();
	}

	// Who is in it.

	/** Of a conversation of two its title says who is in it, and one does not leave it. */
	get #hasMembers(): boolean {
		const { info } = this.#host.state;
		return info?.access === 'members' && !(info.direct && info.direct.people.length <= 2);
	}

	#beginMembers(): void {
		const begin = this.#host.need('panels').then(({ People }) => {
			this.#members ??= new People(this.#host);
			this.#host.update();
		});
		this.#host.act(begin);
	}

	#endMembers(): void {
		this.#members?.stop();
		this.#members = null;
		this.#host.update();
	}

	/** Whom one could block: where people make rooms and conversations by themselves. */
	#blockable(m: Message): boolean {
		const { sender } = m;
		if (m.mine || !sender || sender.kind === 'system' || sender.kind === 'staff' || this.#host.erased(sender) || !this.#host.session.participant) return false;
		const board = this.#host.session.board;
		return Boolean(board?.direct || board?.memberRooms) || this.#host.state.info?.access === 'members';
	}

	#block(m: Message): void {
		this.#host.opened = null;
		this.#host.act(this.#host.flux?.blocks.block(m.sender!.id).then(() => this.#host.say(this.#host.t('blockedNow', { name: this.#host.nameOf(m.sender) }))));
		this.#host.focusOn(`m-${m.id}`);
	}

	/** One's own block is taken back here. */
	beside(restriction: Restriction | null): Child {
		if (restriction?.code !== 'blocked') return null;
		const me = this.#host.session.participant?.id;
		const whom = this.#host.state.info?.direct?.people.find((p) => p.id !== me && this.#host.flux?.blocks.has(p.id));
		return whom && [' ', this.#host.button('unblock', () => this.#host.act(this.#host.flux?.blocks.unblock(whom.id)))];
	}

	#pins(): Child {
		const { pins } = this.#host.state;
		return (
			pins.length > 0 &&
			h(
				'details',
				{ key: 'pins', class: 'pins', part: 'pins' },
				h('summary', null, `📌 ${this.#host.t('pinned')} (${this.#host.number(pins.length)})`),
				h(
					'ul',
					null,
					pins.map((m) =>
						h(
							'li',
							{ key: m.id },
							h('button', { type: 'button', class: 'quote', dir: 'auto', onclick: () => this.#jump(m) }, `${this.#host.called(m.sender)}: ${this.#gist(m)}`),
							this.#host.state.canPin && this.#host.button('unpin', () => this.#host.act(this.#host.inRoom?.unpin(m))),
						),
					),
				),
			)
		);
	}

	#gist(m: { body: string | null; files: Message['files']; sender: Message['sender']; blocked?: boolean }): string {
		if (m.blocked ?? this.#host.flux?.blocks.has(m.sender?.id)) return this.#host.t('blockedMessage');
		return (m.body && this.#host.plain(m.body)) || m.files.map((f) => f.name).join(', ');
	}

	/** Says that this is not the end of the chat, and leads back there. */
	#bar(): Child {
		const { headSeq } = this.#host.inRoom!.timeline.getSnapshot();
		return (
			this.#around &&
			h(
				'div',
				{ key: 'around', class: 'around row', part: 'around' },
				h('span', { class: 'grow' }, this.#host.t('around')),
				headSeq > this.#seen && h('span', { key: 'new', class: 'muted' }, this.#host.t('newMessages')),
				this.#host.button('toLatest', () => this.#leave(), { id: 'latest', 'aria-keyshortcuts': 'Escape' }),
			)
		);
	}

	#stage(): VNode {
		const { timeline } = this.#host.inRoom!;
		const live = timeline.getSnapshot();
		const around = this.#around;
		const found = around?.getSnapshot();
		const { messages, status, error } = found ?? live;
		const hasMore = found ? found.status === 'ready' && !found.atStart : live.hasMore;
		// One that is gone was the oldest, or of another life of the room.
		let from = this.#stuck ? Math.max(0, messages.length - DRAWN) : Math.max(0, messages.findIndex((m) => m.id === this.#from));
		// Older ones came in, and are drawn at once: at the very top there would be no room to move what is there.
		if (!this.#stuck && this.#before === 0) from = Math.max(0, from - STEP);
		if (around) from = 0;
		const part = messages.slice(from, from + DRAWN);
		this.#from = part[0]?.id ?? null;
		this.#before = from;
		this.#after = messages.length - from - part.length;
		let byId: Map<string, Message> | undefined;
		const find = (id: string) => (byId ??= new Map(messages.map((m) => [m.id, m]))).get(id) ?? null;
		const fresh = this.#line > 0 && !around ? messages.find((m) => m.seq !== null && m.seq > this.#line && !m.mine) : undefined;
		const rows: Child[] = [];
		// What is above and not drawn counts, or the first row would be another one once it is.
		let last: Message | undefined = messages[from - 1];
		for (const m of part) {
			const newDay = !last || new Date(last.ts).toDateString() !== new Date(m.ts).toDateString();
			if (newDay || m === part[0]) rows.push(h('li', { key: `day ${m.id}`, class: 'rule' }, this.#host.when(m.ts, { dateStyle: 'long' })));
			const isNew = m === fresh;
			if (isNew) rows.push(h('li', { key: 'new', class: 'rule new', part: 'divider' }, this.#host.t('newMessages')));
			const block =
				!newDay && !isNew && last!.sender?.id === m.sender?.id && last!.sender?.name === m.sender?.name && !m.replyTo && Date.parse(m.ts) - Date.parse(last!.ts) < BLOCK_MS;
			rows.push(this.#row(m, block, m.replyTo ? find(m.replyTo) : undefined));
			last = m;
		}
		const drawn = new Set(part.map((m) => m.id));
		for (const id of this.#rows.keys()) if (!drawn.has(id)) this.#rows.delete(id);
		return h(
			'div',
			{ key: `stage ${around?.target ?? ''}`, class: 'stage' },
			h(
				'div',
				{
					class: 'log',
					part: 'log',
					role: around ? 'region' : 'log',
					// It would read out older messages too. What is new is said by notes().
					'aria-live': 'off',
					'aria-label': around ? this.#host.t('around') : this.#title(),
					'aria-busy': String(status === 'loading'),
					tabindex: 0,
					onscroll: this.#scrolled,
					// The button that leads back may be hundreds of others away.
					onkeydown: around && ((e: KeyboardEvent) => void (e.key === 'Escape' && (e.target as Element).matches('.log, .message') && this.#leave())),
					ref: (el: HTMLElement) => {
						this.#log = el;
						if (typeof ResizeObserver === 'undefined') return;
						const o = new ResizeObserver(() => this.#log === el && el.isConnected && this.#keep());
						o.observe(el);
						o.observe(el.querySelector('ol')!);
					},
				},
				hasMore && h('p', { key: 'older', class: 'center' }, this.#host.button('older', () => void (around ? around.loadOlder() : timeline.loadMore()), { disabled: found?.loadingOlder ?? live.loadingMore })),
				error && h('p', { key: 'error', class: 'notice', role: 'alert' }, error.code === 'banned' ? this.#host.explain(error) : this.#host.t('loadFailed'), around && status === 'error' && [' ', this.#host.button('tryAgain', () => this.#seek(around))]),
				status === 'gone' && h('p', { key: 'gone', class: 'notice', role: 'alert' }, this.#host.t('notThere')),
				messages.length === 0 && status === 'loading' && h('p', { key: 'loading', class: 'muted center' }, this.#host.t('loading')),
				messages.length === 0 && status === 'live' && h('p', { key: 'none', class: 'muted center' }, this.#host.t('noMessages')),
				h('ol', { key: 'list', part: 'list' }, rows),
				found?.status === 'ready' && !found.atEnd && h('p', { key: 'newer', class: 'center' }, this.#host.button('newer', () => void around!.loadNewer(), { disabled: found.loadingNewer })),
			),
			!this.#stuck &&
				!around &&
				(live.headSeq > this.#seen || this.#after > 0) &&
				h(
					'button',
					{ key: 'jump', type: 'button', class: 'jump', part: 'jump', onclick: () => this.#toEnd() },
					`↓ ${this.#host.t(live.headSeq > this.#seen ? 'newMessages' : 'toNewest')}`,
				),
		);
	}

	/** A message that did not change is the same object, and so is its row, which is not looked at again then. */
	#row(m: Message, block: boolean, answers: Message | null | undefined): VNode {
		const { canWrite, canReact, canPin, pins } = this.#host.state;
		const me = this.#host.session.participant;
		const special = this.#host.opened === m.id || this.#host.editing?.id === m.id;
		const deps = [
			m, block, answers, canWrite, canReact, canPin, pins, me, this.#host.version, this.#host.state.render, this.#host.state.canVote, this.#lit(m), this.#host.language,
			this.#host.strings, this.#host.getAttribute('reactions'),
		];
		const kept = this.#rows.get(m.id);
		if (!special && kept && kept.deps.every((d, i) => d === deps[i])) return kept.node;
		const node = this.#message(m, block, answers, me !== null && m.mentions.includes(me.id));
		if (special) this.#rows.delete(m.id);
		else this.#rows.set(m.id, { deps, node });
		return node;
	}

	#lit(m: Message): boolean {
		return this.#flash === m.id || this.#around?.target === m.id;
	}

	#message(m: Message, block: boolean, answers: Message | null | undefined, named: boolean): VNode {
		const open = this.#host.opened === m.id;
		const acts = m.status === 'sent' && !m.redacted && !m.blocked && this.#host.editing?.id !== m.id;
		const chips = this.#host.chips(m, open && this.#host.state.canReact);
		const cls = ['message', block && 'more', named && 'named', m.status === 'pending' && 'pending', this.#lit(m) && 'flash'];
		return h(
			'li',
			{
				key: m.id,
				id: `m-${m.id}`,
				tabindex: -1,
				class: cls.filter(Boolean).join(' '),
				'aria-current': this.#around?.target === m.id ? 'true' : undefined,
				part: `message${m.mine ? ' mine' : ''}${named ? ' mentioned' : ''}`,
				onkeydown: (e: KeyboardEvent) => {
					if (e.key === 'Escape' && open) this.#menu(m, false);
				},
			},
			block ? h('span', { class: 'gutter' }) : this.#host.avatar(m),
			h(
				'div',
				{ class: 'text' },
				block ? h('span', { class: 'sr' }, `${this.#host.called(m.sender)}:`) : this.#host.head(m, this.#host.when(m.ts, { timeStyle: 'short' })),
				named && h('span', { key: 'named', class: 'sr' }, this.#host.t('mentionsYou')),
				answers !== undefined && h('p', { key: 'answers', class: 'quote', dir: 'auto' }, answers ? `${this.#host.called(answers.sender)}: ${this.#gist(answers)}` : '…'),
				this.#host.body(m),
				block && m.edited && !m.redacted && h('span', { key: 'edited', class: 'muted small' }, `(${this.#host.t('edited')})`),
				(chips.length > 0 || open) && h('div', { key: 'acts', id: `acts-${m.id}`, class: 'acts' }, chips, open && this.#host.actions(m, () => this.#answer(m)), open && this.#blockable(m) && this.#host.button('block', () => this.#block(m))),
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
						'aria-label': this.#host.t('actions'),
						'aria-expanded': String(open),
						onclick: (e: MouseEvent) => {
							this.#menu(m, !open);
							// With the keyboard one goes on to what can be done.
							if (!open && e.detail === 0) this.#host.focusOn(`acts-${m.id}`);
						},
					},
					'⋯',
				),
		);
	}

	#menu(m: Message, open: boolean): void {
		this.#host.opened = open ? m.id : null;
		if (open && this.#host.shadowRoot!.activeElement?.id === `dots-${m.id}`) this.#host.update();
		else this.#host.focusOn(`dots-${m.id}`);
	}

	// Search.

	#beginSearch(): void {
		const begin = this.#host.need('panels').then(({ Finder }) => {
			this.#search ??= new Finder(this.#host, { jump: (e) => this.#jump(e), gist: (e) => this.#gist(e), close: () => this.#endSearch() });
			this.#host.focusOn('query');
		});
		this.#host.act(begin);
	}

	#endSearch(): void {
		if (!this.#search) return;
		this.#search.stop();
		this.#search = null;
		// What was looked up is drawn anew, and is not at its end.
		this.#center = this.#around !== null;
		this.#stuck = !this.#around;
		this.#host.focusOn('find');
	}
}
