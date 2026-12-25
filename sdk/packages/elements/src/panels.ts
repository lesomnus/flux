import { type FluxEvent, highlight, type Member, type MemberList, type SearchList, type SearchResult } from '@lesomnus/flux';
import { type Child, h, letter, type VNode } from './node.ts';
import type { RoomElement } from './room.ts';

/** Who is in a room. */
export class People {
	readonly #host: RoomElement;
	readonly #list: MemberList;
	readonly stop: () => void;
	/** What is asked about before it is done: to leave, or whom to remove. */
	#asked: string | null = null;

	constructor(host: RoomElement) {
		this.#host = host;
		this.#list = host.inRoom!.memberList();
		this.stop = this.#list.subscribe(() => host.update());
		void this.#list.load();
	}

	view(): VNode {
		const list = this.#list;
		const { members, status, error, hasMore, loadingMore } = list.getSnapshot();
		const { role } = this.#host.state.info!;
		return h(
			'div',
			{ key: 'panel', class: 'members', part: 'members', role: 'group', 'aria-label': this.#host.t('members') },
			status === 'loading' && members.length === 0 && h('p', { key: 'loading', class: 'muted', role: 'status' }, this.#host.t('loading')),
			error && h('p', { key: 'error', role: 'alert' }, `${this.#host.t('loadFailed')} `, this.#host.button('tryAgain', () => void list.refresh())),
			h('ul', { key: 'list' }, members.map((m) => this.#member(m))),
			hasMore && this.#host.button('more', () => void list.loadMore(), { disabled: loadingMore }),
			role && h('div', { key: 'leave', class: 'row' }, this.#sure('', 'leave', 'leaveSure', () => this.#host.inRoom!.leave())),
		);
	}

	#member(m: Member): VNode {
		const { participant } = this.#host.session;
		const me = m.id === participant?.id;
		// The server has no name of somebody who wrote nothing yet.
		const name = m.name || (me && participant.name) || this.#host.t('someone');
		const { info } = this.#host.state;
		return h(
			'li',
			{ key: m.id, class: 'row' },
			letter(m.id, name),
			h('span', { class: 'name', dir: 'auto' }, name),
			me && h('span', { class: 'badge', part: 'badge' }, this.#host.t('you')),
			m.role === 'owner' && h('span', { class: 'badge', part: 'badge' }, this.#host.t('owner')),
			h('span', { class: 'grow' }),
			!me && info?.role === 'owner' && !info.direct && this.#sure(m.id, 'removeMember', 'removeSure', () => this.#host.inRoom!.removeMember({ id: m.id }), name),
		);
	}

	/** A button that asks once more. */
	#sure(id: string, text: 'leave' | 'removeMember', question: 'leaveSure' | 'removeSure', work: () => Promise<unknown>, name?: string): Child {
		const ask = (on: boolean) => {
			this.#asked = on ? id : null;
			this.#host.focusOn(`${on ? 'sure' : 'ask'}-${id}`);
		};
		const whom = name === undefined ? {} : { 'aria-label': `${this.#host.t(text)}: ${name}` };
		if (this.#asked !== id) return this.#host.button(text, () => ask(true), { id: `ask-${id}`, ...whom });
		return [
			h('span', { key: 'sure', class: 'small' }, this.#host.t(question)),
			this.#host.button(text, () => {
				this.#asked = null;
				this.#host.act(work());
			}, { key: 'yes', id: `sure-${id}`, class: 'link danger', ...whom }),
			this.#host.button('cancel', () => ask(false)),
		];
	}
}

/** What a search needs of the chat that it is in. */
export interface Around {
	jump(id: string): void;
	gist(e: FluxEvent): string;
	close(): void;
}

/** The search of a room. */
export class Finder {
	readonly #host: RoomElement;
	readonly #chat: Around;
	readonly #list: SearchList;
	readonly stop: () => void;
	#text = '';

	constructor(host: RoomElement, chat: Around) {
		this.#host = host;
		this.#chat = chat;
		const list = (this.#list = host.flux!.searchList({ room: host.inRoom!.name }));
		const stop = list.subscribe(() => host.update());
		this.stop = () => {
			stop();
			list.clear();
		};
	}

	view(): Child {
		const list = this.#list;
		const { results, status, error, hasMore, loadingMore, complete, query } = list.getSnapshot();
		// Nothing to look for yet, such as a quote that was just opened.
		const wrong = status === 'error' && error?.code === 'invalid' ? null : error;
		return [
			h(
				'div',
				{ key: 'query', class: 'search', role: 'search' },
				h('input', {
					id: 'query',
					type: 'search',
					part: 'input',
					'aria-label': this.#host.t('search'),
					placeholder: this.#host.t('search'),
					value: this.#text,
					oninput: (e: Event) => {
						this.#text = (e.target as HTMLInputElement).value;
						list.search(this.#text);
					},
					onkeydown: (e: KeyboardEvent) => {
						if (e.key === 'Escape' && !e.isComposing) this.#chat.close();
					},
				}),
			),
			h(
				'div',
				{ key: 'found', class: 'found', part: 'found', 'aria-busy': String(status === 'loading') },
				wrong && h('p', { key: 'error', class: 'error center', role: 'alert' }, this.#host.explain(wrong)),
				h('ul', { key: 'list', 'aria-label': this.#host.t('found') }, results.map((r) => this.#result(r))),
				status === 'ready' && results.length === 0 && h('p', { key: 'none', class: 'muted center', role: 'status' }, this.#host.t(hasMore ? 'nothingYet' : 'nothingFound')),
				hasMore && h('p', { key: 'more', class: 'center' }, this.#host.button('searchOn', () => void list.loadMore(), { disabled: loadingMore })),
				query && status === 'ready' && !complete && h('p', { key: 'partly', class: 'muted small center' }, this.#host.t('searchPartly')),
			),
		];
	}

	#result({ event: e, matches }: SearchResult): VNode {
		return h(
			'li',
			{ key: e.id },
			h(
				'button',
				{ type: 'button', onclick: () => this.#chat.jump(e.id) },
				h('span', { class: 'who' }, this.#host.called(e.sender)),
				' ',
				h('time', { datetime: e.ts }, this.#host.when(e.ts, { dateStyle: 'medium', timeStyle: 'short' })),
				h(
					'div',
					{ class: 'body', dir: 'auto' },
					matches.length > 0 && !this.#host.flux?.blocks.has(e.sender?.id) ? highlight(e.body, matches).map((s) => (s.match ? h('mark', null, s.text) : s.text)) : this.#chat.gist(e),
				),
			),
		);
	}
}
