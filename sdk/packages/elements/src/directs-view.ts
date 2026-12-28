import type { Flux, FluxError, RoomList, RoomListing } from '@lesomnus/flux';
import type { FluxElement } from './base.ts';
import { asPeople, type Child, h, icon, type VNode } from './node.ts';

/** What is not read is counted with reactions and the like, so past this it is only "more". */
const MANY = 9;

/** What `<flux-directs>` shows. */
export class DirectsView {
	readonly #host: FluxElement;
	readonly #list: RoomList;
	/** The one that is shown in here. */
	#shown: string | null = null;
	problem: FluxError | null = null;

	/** Goes back to the list. */
	close(): void {
		const was = this.#shown;
		if (was === null) return;
		this.#shown = null;
		void this.#list?.refresh();
		this.#host.focusOn(`d-${was}`);
	}

	constructor(host: FluxElement, flux: Flux) {
		this.#host = host;
		const list = (this.#list = this.#host.watch(flux.roomList({ mine: true, direct: true })));
		this.#host.watch(flux.session);
		// So that a conversation that somebody begins shows at once.
		this.#host.onStop(flux.connect());
		// One that began before the socket was there was not told of.
		const heard = flux.connection.subscribe(() => {
			if (flux.connection.getSnapshot().status !== 'open') return;
			heard();
			void list.refresh();
		});
		this.#host.onStop(heard);
		void list.load().then(() => {
			const { error } = list.getSnapshot();
			if (error && list === this.#list) this.#host.tell('flux-error', { error });
		});
	}

	open(room: string): void {
		const event = new CustomEvent('flux-open', { detail: { room }, bubbles: true, composed: true, cancelable: true });
		if (!this.#host.dispatchEvent(event)) return;
		const id = this.#host.getAttribute('for');
		if (id === null) {
			this.#shown = room;
			this.#host.focusOn('back');
			return;
		}
		const chat = (this.#host.getRootNode() as Document | ShadowRoot).getElementById(id);
		if (chat) chat.setAttribute('room', room);
		else console.warn(`<flux-directs for="${id}">: there is no such element`);
		this.#host.update();
	}

	view(): Child[] {
		const name = this.#host.getAttribute('label') ?? this.#host.t('directs');
		return [
			h(
				'section',
				{ class: 'directs', part: 'directs', 'aria-label': name },
				this.#shown === null ? this.#listing(name) : this.#chat(this.#shown),
			),
		];
	}

	#chat(room: string): Child {
		const given = Object.fromEntries(['url', 'board', 'name', 'theme', 'reactions', 'typing', 'presence'].map((a) => [a, this.#host.getAttribute(a)]));
		return [
			h(
				'div',
				{ key: 'back', class: 'head row', part: 'header' },
				h('button', { id: 'back', type: 'button', class: 'back', part: 'button', onclick: () => this.close() }, icon('M14.5 5l-7 7 7 7'), this.#host.t('back')),
			),
			h('flux-chat', {
				key: room,
				...given,
				// It would not look for it out here.
				lang: this.#host.language,
				room,
				exportparts: 'chat, header, title, log, message, author, avatar, body, composer, input, button, notice, present, person',
				ref: (el: FluxElement) => {
					el.userToken = this.#host.userToken;
					el.strings = this.#host.strings;
					el.avatarFor = this.#host.avatarFor;
				},
			}),
		];
	}

	#listing(name: string): Child {
		const { rooms, status, error, hasMore, loadingMore } = this.#list!.getSnapshot();
		const session = this.#host.flux!.session.getSnapshot();
		const reader = error !== null && session.status === 'open' && session.participant === null;
		return [
			h('div', { key: 'head', class: 'head row', part: 'header' }, h('span', { class: 'grow', part: 'title' }, name)),
			this.problem && h('p', { key: 'problem', class: 'error small', part: 'error', role: 'alert' }, this.#host.t(this.problem.code === 'network' ? 'errNetwork' : 'errDirect')),
			reader && h('div', { key: 'reader', class: 'notice', part: 'notice' }, h('slot', { name: 'sign-in' }, this.#host.t('signIn'))),
			error && !reader && h('p', { key: 'error', class: 'notice', part: 'notice', role: 'alert' }, `${this.#host.t('loadFailed')} `, this.#button('tryAgain', () => void this.#list!.refresh())),
			status === 'loading' && h('p', { key: 'loading', class: 'muted center', role: 'status' }, this.#host.t('loading')),
			status === 'ready' && rooms.length === 0 && h('p', { key: 'none', class: 'muted center' }, this.#host.t('noDirects')),
			h('ul', { key: 'list', part: 'list' }, rooms.map((r) => this.#row(r))),
			hasMore && h('p', { key: 'more', class: 'center' }, this.#button('more', () => void this.#list!.loadMore(), { disabled: loadingMore })),
		];
	}

	#button(text: 'tryAgain' | 'more', onclick: () => void, more: Record<string, unknown> = {}): VNode {
		return h('button', { type: 'button', class: 'link', part: 'button', onclick, ...more }, this.#host.t(text));
	}

	#row(r: RoomListing): VNode {
		const me = this.#host.flux?.session.getSnapshot().participant?.id;
		const [who, first] = asPeople(this.#host, r.direct?.people ?? [], me);
		const unread = r.unread ?? 0;
		const target = this.#host.getAttribute('for');
		const current = target !== null && (this.#host.getRootNode() as Document | ShadowRoot).getElementById(target)?.getAttribute('room') === r.room;
		return h(
			'li',
			{ key: r.room },
			h(
				'button',
				{ id: `d-${r.room}`, type: 'button', class: 'direct', part: 'direct', 'aria-current': current ? 'true' : null, onclick: () => this.open(r.room) },
				first,
				h('span', { class: unread > 0 ? 'grow name who' : 'grow name', dir: 'auto' }, who),
				r.lastActivity && h('time', { datetime: r.lastActivity }, this.#host.ago(r.lastActivity)),
				unread > 0 &&
					h(
						'span',
						{ class: 'count', part: 'unread' },
						h('span', { 'aria-hidden': 'true' }, unread > MANY ? `${this.#host.number(MANY)}+` : this.#host.number(unread)),
						h('span', { class: 'sr' }, this.#host.t('unread')),
					),
			),
		);
	}
}
