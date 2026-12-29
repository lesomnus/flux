import { type Flux, isFluxError, type Message, type Restriction, type Subscription } from '@lesomnus/flux';
import { presenceOf, typingOf } from './base.ts';
import type { ChatView } from './chat-view.ts';
import { Composer } from './composer.ts';
import { isMissing } from './later.ts';
import { type Child, h } from './node.ts';
import { RoomElement } from './room.ts';

/**
 * `<flux-chat url board room>`: a live chat with typing, presence, pins, mentions and
 * files. It is as high as `--flux-height`, 30rem without it.
 */
export class FluxChat extends RoomElement {
	static override get observedAttributes(): string[] {
		return [...super.observedAttributes, 'typing', 'presence'];
	}

	#view: ChatView | null = null;
	#sub: Subscription | null = null;
	/** What it asked for. */
	#asked = '';

	/** @internal */
	override get follows(): boolean {
		return true;
	}

	/** @internal */
	override start(flux: Flux): void {
		super.start(flux);
		this.#follow();
		this.#sub!.ready.catch((error) => isFluxError(error, 'closed') || this.failed(error));
		this.onStop(() => {
			this.#sub!.close();
			this.#sub = this.#view = null;
		});
		this.#begin();
	}

	/** Whether typing is told of that way. What is neither of the words is neither of them. */
	#typing(way: 'send' | 'receive'): boolean {
		return ['', 'on', way].includes(this.getAttribute('typing') ?? typingOf());
	}

	/** Follows the room, or goes on to when who is typing and who is here are wanted there, or not any more. */
	#follow(): void {
		const said = this.getAttribute('presence');
		const wanted = { typing: this.#typing('receive'), presence: { show: presenceOf(said, 'show'), receive: presenceOf(said, 'receive') } };
		const asked = JSON.stringify(wanted);
		if (this.#sub && asked === this.#asked) return;
		this.#asked = asked;
		const before = this.#sub;
		this.#sub = this.inRoom!.subscribe(wanted);
		before?.close();
	}

	#begin(): ChatView | null {
		const part = this.#view || !this.flux ? null : this.use('chat');
		return part ? (this.#view = new part.ChatView(this, this.flux!)) : this.#view;
	}

	/** @internal It is only there once the chat is. */
	makeMain(): Composer {
		return new Composer(this, {
			id: 'write',
			label: () => this.t('writeMessage'),
			button: () => this.t('send'),
			compact: true,
			enter: true,
			people: () => this.people(),
			polls: true,
			typing: () => this.#typing('send') && this.inRoom?.setTyping(true),
			above: () => this.#view?.above(),
			submit: (draft) => this.#view!.submit(draft),
		});
	}

	/** @internal */
	shown(): Iterable<Message> {
		return [...(this.#view?.found ?? []), ...(this.inRoom?.timeline.getSnapshot().messages ?? [])];
	}

	/** @internal */
	override beforeDraw(): void {
		super.beforeDraw();
		this.#follow();
		this.#begin()?.beforeDraw();
	}

	/** @internal */
	override drawn(): void {
		super.drawn();
		this.#view?.drawn();
	}

	/** @internal */
	override resting(): HTMLElement | null {
		return this.#view?.resting() ?? null;
	}

	/** @internal */
	override beside(restriction: Restriction | null): Child {
		return this.#view?.beside(restriction);
	}

	/** @internal */
	view(): Child[] {
		if (this.#view) return this.#view.view();
		const missing = isMissing('chat');
		return [
			h(
				'section',
				{ class: 'chat', part: 'chat', 'aria-label': this.t('chat'), 'aria-busy': String(!missing) },
				missing &&
					h('p', { class: 'row', role: 'alert' }, this.t('errOther'), this.button('tryAgain', () => void this.need('chat').then(() => this.redraw(), () => this.redraw()))),
			),
		];
	}
}
