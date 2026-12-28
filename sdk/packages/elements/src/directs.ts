import { type Flux, isFluxError, type PersonRef } from '@lesomnus/flux';
import { FluxElement } from './base.ts';
import type { DirectsView } from './directs-view.ts';
import type { Child } from './node.ts';

/**
 * `<flux-directs url board for>`: the conversations of the visitor, the last active first, with
 * what is new in them. One that is chosen shows in the `<flux-chat>` whose id `for` has, or
 * without it in here in place of the list.
 */
export class FluxDirects extends FluxElement {
	/** @internal */
	static override readonly sources: readonly string[] = ['url', 'board', 'user-token', 'name'];

	static override get observedAttributes(): string[] {
		return [...super.observedAttributes, 'typing', 'presence'];
	}

	#view: DirectsView | null = null;

	/** Shows the conversation with somebody, which begins when there was none. It rejects, as when one blocks the other. */
	async openWith(...people: PersonRef[]): Promise<void> {
		if (this.#view) this.#view.problem = null;
		try {
			const { flux } = this;
			if (!flux) throw new Error('<flux-directs> is not in a page, or not set up');
			const [{ room }] = await Promise.all([flux.openDirect(people), this.need('directs')]);
			if (flux === this.flux) this.#begin(flux)?.open(room.name);
		} catch (error) {
			if (this.#view && isFluxError(error)) this.#view.problem = error;
			this.tell('flux-error', { error });
			throw error;
		} finally {
			this.update();
		}
	}

	/** Goes back to the list. */
	close(): void {
		this.#view?.close();
	}

	/** @internal */
	override get needsRoom(): boolean {
		return false;
	}
	/** @internal */
	override get follows(): boolean {
		return true;
	}

	/** @internal */
	override start(flux: Flux): void {
		this.onStop(() => (this.#view = null));
		this.#begin(flux);
	}

	#begin(flux: Flux): DirectsView | null {
		const part = this.#view ? null : this.use('directs');
		return part ? (this.#view = new part.DirectsView(this, flux)) : this.#view;
	}

	/** @internal */
	view(): Child[] {
		return this.#begin(this.flux!)?.view() ?? [];
	}
}
