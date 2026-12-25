import type { Flux, Message, Restriction } from '@lesomnus/flux';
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
	#view: ChatView | null = null;

	/** @internal */
	override get follows(): boolean {
		return true;
	}

	/** @internal */
	override start(flux: Flux): void {
		super.start(flux);
		const sub = this.inRoom!.subscribe();
		sub.ready.catch((error) => this.failed(error));
		this.onStop(() => sub.close());
		this.onStop(() => (this.#view = null));
		this.#begin();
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
			typing: (on) => this.inRoom?.setTyping(on),
			above: () => this.#view?.above(),
			submit: (draft) => this.#view!.submit(draft),
		});
	}

	/** @internal */
	shown(): Iterable<Message> {
		return this.inRoom?.timeline.getSnapshot().messages ?? [];
	}

	/** @internal */
	override beforeDraw(): void {
		super.beforeDraw();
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
