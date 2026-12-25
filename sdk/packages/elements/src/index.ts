import type { FluxError, FluxEvent } from '@lesomnus/flux';
import { FluxChat } from './chat.ts';
import { FluxComments } from './comments.ts';
import { FluxCount } from './count.ts';
import { FluxDirects } from './directs.ts';

export { type Author, type Avatar, type AvatarFor, configure, type Defaults, FluxElement } from './base.ts';
export type { PushLike } from './bell.ts';
export { en, ko, type Strings } from './strings.ts';
export { FluxChat, FluxComments, FluxCount, FluxDirects };

/** What the elements dispatch. They bubble, out of shadow trees too. */
export interface FluxElementEvents {
	/** A message was sent from here or, in a chat and in live comments, came in. */
	'flux-message': CustomEvent<{ event: FluxEvent; mine: boolean }>;
	/** Something failed. The element shows it, too. */
	'flux-error': CustomEvent<{ error: FluxError }>;
	/** The number of comments is known, or is another one. */
	'flux-count': CustomEvent<{ count: number }>;
	/** A conversation was chosen in `<flux-directs>`. With `preventDefault()` it is up to the page to show it. */
	'flux-open': CustomEvent<{ room: string }>;
}

declare global {
	interface HTMLElementTagNameMap {
		'flux-comments': FluxComments;
		'flux-chat': FluxChat;
		'flux-count': FluxCount;
		'flux-directs': FluxDirects;
	}
	interface HTMLElementEventMap extends FluxElementEvents {}
}

const registry = globalThis.customElements;
for (const [name, element] of [
	['flux-comments', FluxComments],
	['flux-chat', FluxChat],
	['flux-count', FluxCount],
	['flux-directs', FluxDirects],
] as const) {
	if (registry && !registry.get(name)) registry.define(name, element);
}
