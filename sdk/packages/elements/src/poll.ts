import type { Message, Poll, PollDraft, Vote } from '@lesomnus/flux';
import { type Child, h, type VNode } from './node.ts';
import type { RoomElement } from './room.ts';

const MAX = 20;
const HOUR = 3_600;
const TIMES = [0, HOUR, 24 * HOUR, 7 * 24 * HOUR];

/** The polls of a room: their options, how many chose each, and what the visitor is about to choose. */
export class PollCards {
	readonly #host: RoomElement;
	/** Where several may be chosen: which are, until they are sent. */
	readonly #picks = new Map<string, readonly number[]>();
	readonly #votes = new Map<string, readonly Vote[]>();

	constructor(host: RoomElement) {
		this.#host = host;
	}

	clear(): void {
		this.#picks.clear();
		this.#votes.clear();
	}

	#press(m: Message, option: number): void {
		const room = this.#host.inRoom!;
		const mine = m.myVote?.options ?? [];
		if (!m.poll!.multiple) return this.#host.act(mine.includes(option) ? room.unvote(m) : room.vote(m, option));
		const now = this.#picks.get(m.id) ?? mine;
		this.#picks.set(m.id, now.includes(option) ? now.filter((o) => o !== option) : [...now, option].sort((a, b) => a - b));
		this.#host.redraw();
	}

	#cast(m: Message): void {
		const room = this.#host.inRoom!;
		const picks = this.#picks.get(m.id) ?? [];
		const over = () => {
			this.#picks.delete(m.id);
			this.#host.redraw();
		};
		this.#host.act((picks.length > 0 ? room.vote(m, picks) : room.unvote(m)).then(over));
	}

	#who(m: Message): void {
		if (this.#votes.delete(m.id)) return this.#host.redraw();
		this.#host.act(
			this.#host.inRoom!.votes(m).then(({ votes }) => {
				this.#votes.set(m.id, votes);
				this.#host.redraw();
			}),
		);
	}

	view(m: Message, poll: Poll): VNode {
		const host = this.#host;
		const { votes, voters, closed, multiple, options } = poll;
		const mine = m.myVote?.options ?? [];
		const open = host.votes && !closed && m.status === 'sent';
		const picks = open ? (this.#picks.get(m.id) ?? mine) : mine;
		const changed = multiple && open && picks.join() !== mine.join();
		const who = this.#votes.get(m.id);
		const facts = [
			host.many('votersOne', 'voters', voters),
			closed ? host.t('pollClosed') : poll.closesAt && host.t('pollCloses', { time: host.when(poll.closesAt, { dateStyle: 'medium', timeStyle: 'short' }) }),
			!closed && poll.results === 'closed' && host.t('pollHidden'),
			!closed && poll.results === 'voted' && !votes && host.t('pollVoteFirst'),
			poll.named && host.t('pollNamed'),
		];
		return h(
			'div',
			{ key: 'poll', class: 'poll', part: 'poll', role: 'group', 'aria-label': `${host.t('poll')}: ${host.plain(m.body)}` },
			options.map((text, i) => {
				const n = votes?.[i];
				const share = n === undefined || voters === 0 ? 0 : Math.round((100 * n) / voters);
				return h(
					'button',
					{
						key: String(i),
						type: 'button',
						class: `option${multiple ? ' many' : ''}`,
						part: 'option',
						'aria-pressed': String(picks.includes(i)),
						disabled: !open,
						style: { '--share': `${share}%` },
						onclick: () => this.#press(m, i),
					},
					h('span', { class: 'mark', 'aria-hidden': 'true' }, picks.includes(i) && '✓'),
					h('span', { class: 'grow', dir: 'auto' }, text),
					n !== undefined && h('span', { class: 'n' }, `${host.number(n)} · ${host.number(share / 100, { style: 'percent' })}`),
				);
			}),
			h(
				'div',
				{ key: 'facts', class: 'row muted small' },
				h('span', null, facts.filter(Boolean).join(' · ')),
				changed && h('button', { key: 'cast', type: 'button', class: 'primary', part: 'button submit', onclick: () => this.#cast(m) }, host.t('vote')),
				poll.named && votes && voters > 0 && host.button('pollWho', () => this.#who(m), { 'aria-expanded': String(who !== undefined) }),
				open && (m.mine || host.moderates) && host.button('pollClose', () => host.act(host.inRoom!.closePoll(m))),
			),
			who &&
				h(
					'ul',
					{ key: 'who', class: 'small' },
					who.map((v) => h('li', { key: v.participant.id, dir: 'auto' }, `${host.called(v.participant)}: ${v.options.map((o) => options[o]).join(', ')}`)),
				),
		);
	}
}

/** The fields for a new poll; the text of the message is its question. */
export class PollForm {
	readonly #host: RoomElement;
	readonly #id: string;
	#options = ['', ''];
	#multiple = false;
	#named = false;
	#results: Poll['results'] = 'always';
	#closesIn = 0;

	constructor(host: RoomElement, id: string) {
		this.#host = host;
		this.#id = id;
	}

	/** Null while there is too little to choose from. */
	get draft(): PollDraft | null {
		const options = [...new Set(this.#options.map((o) => o.trim()).filter(Boolean))];
		if (options.length < 2) return null;
		return { options, multiple: this.#multiple, named: this.#named, results: this.#results, ...(this.#closesIn ? { closesIn: this.#closesIn } : {}) };
	}

	view(): VNode {
		const host = this.#host;
		const set = (change: () => void) => {
			change();
			host.update();
		};
		const check = (text: 'pollMultiple' | 'pollNamed', on: boolean, change: (on: boolean) => void) =>
			h('label', { key: text }, h('input', { type: 'checkbox', checked: on, onchange: (e: Event) => set(() => change((e.target as HTMLInputElement).checked)) }), host.t(text));
		const select = (key: string, label: string, value: string, options: [string, string][], change: (v: string) => void): Child =>
			h(
				'select',
				{ key, 'aria-label': label, value, onchange: (e: Event) => set(() => change((e.target as HTMLSelectElement).value)) },
				options.map(([v, text]) => h('option', { key: v, value: v }, text)),
			);
		const times = [host.t('pollNever'), host.t('pollHour'), host.t('pollDay'), host.t('pollWeek')];
		return h(
			'div',
			{ class: 'new-poll', part: 'new-poll', role: 'group', 'aria-label': host.t('poll') },
			this.#options.map((text, i) =>
				h('input', {
					key: `option ${i}`,
					id: `${this.#id}-option-${i}`,
					type: 'text',
					part: 'input',
					maxlength: 200,
					dir: 'auto',
					'aria-label': host.t('pollOption', { n: i + 1 }),
					placeholder: host.t('pollOption', { n: i + 1 }),
					value: text,
					oninput: (e: Event) =>
						set(() => {
							this.#options[i] = (e.target as HTMLInputElement).value;
							// There is always one more to fill in.
							if (this.#options.at(-1) && this.#options.length < MAX) this.#options.push('');
						}),
					onkeydown: (e: KeyboardEvent) => {
						if (e.key !== 'Enter' || e.isComposing) return;
						e.preventDefault(); // it would send the message
						host.focusOn(`${this.#id}-option-${Math.min(i + 1, this.#options.length - 1)}`);
					},
				}),
			),
			h(
				'div',
				{ key: 'rules', class: 'row small' },
				check('pollMultiple', this.#multiple, (v) => (this.#multiple = v)),
				check('pollNamed', this.#named, (v) => (this.#named = v)),
				select('results', host.t('pollResults'), this.#results, [['always', host.t('pollAlways')], ['voted', host.t('pollVoted')], ['closed', host.t('pollAtEnd')]], (v) => (this.#results = v as Poll['results'])),
				select('closes', host.t('pollEnds'), String(this.#closesIn), TIMES.map((t, i) => [String(t), times[i]!]), (v) => (this.#closesIn = Number(v))),
			),
		);
	}
}
