import { type Flux, type FluxError, isFluxError, type PersonRef, type RoomList, type RoomListing } from '@lesomnus/flux';
import { FluxElement } from './base.ts';
import { icon } from './composer.ts';
import { type Child, h, type VNode } from './dom.ts';
import { asPeople } from './people.ts';

/** What is not read is counted with reactions and the like, so past this it is only "more". */
const MANY = 9;

/**
 * `<flux-directs url board for>`: the conversations of the visitor, the last active first, with
 * what is new in them. One that is chosen shows in the `<flux-chat>` whose id `for` has, or
 * without it in here in place of the list.
 */
export class FluxDirects extends FluxElement {
	/** @internal */
	static override readonly sources: readonly string[] = ['url', 'board', 'user-token', 'name'];

	#list: RoomList | null = null;
	/** The one that is shown in here. */
	#shown: string | null = null;
	#problem: FluxError | null = null;

	/** Shows the conversation with somebody, which begins when there was none. It rejects, as when one blocks the other. */
	async openWith(...people: PersonRef[]): Promise<void> {
		this.#problem = null;
		try {
			if (!this.flux) throw new Error('<flux-directs> is not in a page, or not set up');
			const { room } = await this.flux.openDirect(people);
			this.#open(room.name);
		} catch (error) {
			if (isFluxError(error)) this.#problem = error;
			this.tell('flux-error', { error });
			throw error;
		} finally {
			this.update();
		}
	}

	/** Goes back to the list. */
	close(): void {
		const was = this.#shown;
		if (was === null) return;
		this.#shown = null;
		void this.#list?.refresh();
		this.focusOn(`d-${was}`);
	}

	/** @internal */
	protected override get needsRoom(): boolean {
		return false;
	}
	/** @internal */
	protected override get follows(): boolean {
		return true;
	}

	/** @internal */
	protected override start(flux: Flux): void {
		this.#shown = this.#problem = null;
		const list = (this.#list = this.watch(flux.roomList({ mine: true, direct: true })));
		this.watch(flux.session);
		// So that a conversation that somebody begins shows at once.
		this.onStop(flux.connect());
		// One that began before the socket was there was not told of.
		const heard = flux.connection.subscribe(() => {
			if (flux.connection.getSnapshot().status !== 'open') return;
			heard();
			void list.refresh();
		});
		this.onStop(heard);
		void list.load().then(() => {
			const { error } = list.getSnapshot();
			if (error && list === this.#list) this.tell('flux-error', { error });
		});
	}

	#open(room: string): void {
		const event = new CustomEvent('flux-open', { detail: { room }, bubbles: true, composed: true, cancelable: true });
		if (!this.dispatchEvent(event)) return;
		const id = this.getAttribute('for');
		if (id === null) {
			this.#shown = room;
			this.focusOn('back');
			return;
		}
		const chat = (this.getRootNode() as Document | ShadowRoot).getElementById(id);
		if (chat) chat.setAttribute('room', room);
		else console.warn(`<flux-directs for="${id}">: there is no such element`);
		this.update();
	}

	/** @internal */
	protected view(): Child[] {
		const name = this.getAttribute('label') ?? this.t('directs');
		return [
			h(
				'section',
				{ class: 'directs', part: 'directs', 'aria-label': name },
				this.#shown === null ? this.#listing(name) : this.#chat(this.#shown),
			),
		];
	}

	#chat(room: string): Child {
		const given = Object.fromEntries(['url', 'board', 'name', 'theme', 'reactions'].map((a) => [a, this.getAttribute(a)]));
		return [
			h(
				'div',
				{ key: 'back', class: 'head row', part: 'header' },
				h('button', { id: 'back', type: 'button', class: 'back', part: 'button', onclick: () => this.close() }, icon('M14.5 5l-7 7 7 7'), this.t('back')),
			),
			h('flux-chat', {
				key: room,
				...given,
				// It would not look for it out here.
				lang: this.language,
				room,
				exportparts: 'chat, header, title, log, message, author, body, composer, input, button, notice',
				ref: (el: FluxElement) => {
					el.userToken = this.userToken;
					el.strings = this.strings;
				},
			}),
		];
	}

	#listing(name: string): Child {
		const { rooms, status, error, hasMore, loadingMore } = this.#list!.getSnapshot();
		const session = this.flux!.session.getSnapshot();
		const reader = error !== null && session.status === 'open' && session.participant === null;
		return [
			h('div', { key: 'head', class: 'head row', part: 'header' }, h('span', { class: 'grow', part: 'title' }, name)),
			this.#problem && h('p', { key: 'problem', class: 'error small', part: 'error', role: 'alert' }, this.t(this.#problem.code === 'network' ? 'errNetwork' : 'errDirect')),
			reader && h('div', { key: 'reader', class: 'notice', part: 'notice' }, h('slot', { name: 'sign-in' }, this.t('signIn'))),
			error && !reader && h('p', { key: 'error', class: 'notice', part: 'notice', role: 'alert' }, `${this.t('loadFailed')} `, this.#button('tryAgain', () => void this.#list!.refresh())),
			status === 'loading' && h('p', { key: 'loading', class: 'muted center', role: 'status' }, this.t('loading')),
			status === 'ready' && rooms.length === 0 && h('p', { key: 'none', class: 'muted center' }, this.t('noDirects')),
			h('ul', { key: 'list', part: 'list' }, rooms.map((r) => this.#row(r))),
			hasMore && h('p', { key: 'more', class: 'center' }, this.#button('more', () => void this.#list!.loadMore(), { disabled: loadingMore })),
		];
	}

	#button(text: 'tryAgain' | 'more', onclick: () => void, more: Record<string, unknown> = {}): VNode {
		return h('button', { type: 'button', class: 'link', part: 'button', onclick, ...more }, this.t(text));
	}

	#row(r: RoomListing): VNode {
		const me = this.flux?.session.getSnapshot().participant?.id;
		const [who, first] = asPeople(this, r.direct?.people ?? [], me);
		const unread = r.unread ?? 0;
		const target = this.getAttribute('for');
		const current = target !== null && (this.getRootNode() as Document | ShadowRoot).getElementById(target)?.getAttribute('room') === r.room;
		return h(
			'li',
			{ key: r.room },
			h(
				'button',
				{ id: `d-${r.room}`, type: 'button', class: 'direct', part: 'direct', 'aria-current': current ? 'true' : null, onclick: () => this.#open(r.room) },
				first,
				h('span', { class: unread > 0 ? 'grow name who' : 'grow name', dir: 'auto' }, who),
				r.lastActivity && h('time', { datetime: r.lastActivity }, this.ago(r.lastActivity)),
				unread > 0 &&
					h(
						'span',
						{ class: 'count', part: 'unread' },
						h('span', { 'aria-hidden': 'true' }, unread > MANY ? `${this.number(MANY)}+` : this.number(unread)),
						h('span', { class: 'sr' }, this.t('unread')),
					),
			),
		);
	}
}
