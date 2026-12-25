import type { CountList, Flux } from '@lesomnus/flux';
import { FluxElement, isOn } from './base.ts';
import { type Child, h } from './dom.ts';

/**
 * `<flux-count url board room>`: how many messages a room has, for a listing of
 * posts. All that are on a page ask with one request for up to 100 rooms. With
 * `plain` it is the number alone. What is inside the tag shows until it is known.
 */
export class FluxCount extends FluxElement {
	/** @internal */
	static override readonly settable: readonly string[] = [...FluxElement.settable, 'plain'];

	#counts: CountList | null = null;
	#told: number | null = null;

	/** The number alone. It is the attribute. */
	get plain(): boolean {
		return this.hasAttribute('plain');
	}
	set plain(v: boolean) {
		this.toggleAttribute('plain', isOn(v));
	}

	/** Counts again. */
	async refresh(): Promise<void> {
		await this.#counts?.refresh();
	}

	/** @internal */
	protected override get shares(): boolean {
		return true;
	}
	/** @internal Lets the other elements of the page make their client first, to share it. */
	protected override wait(fn: () => void): void {
		setTimeout(fn, 0);
	}

	/** @internal */
	protected start(flux: Flux): void {
		this.#told = null;
		const counts = (this.#counts = this.watch(flux.countList([this.getAttribute('room')!])));
		void counts.refresh().then(() => {
			const { error } = counts.getSnapshot();
			if (error && counts === this.#counts) this.tell('flux-error', { error });
		});
	}

	/** @internal */
	protected view(): Child[] {
		const n = this.#counts?.getSnapshot().counts[0]?.messages;
		if (n === undefined) return [h('slot')];
		if (n !== this.#told) this.tell('flux-count', { count: (this.#told = n) });
		return [h('span', { part: 'count' }, this.plain ? this.number(n) : this.many('commentsOne', 'comments', n))];
	}
}
