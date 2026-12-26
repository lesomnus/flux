/** Whether a client says that its visitor is typing, and is told who else is. Both are on without it. */
export interface TypingOptions {
	/** False: nobody is told that the visitor is typing. */
	send?: boolean;
	/** False: the server sends this client nothing of who is typing, and `room.typing` stays empty. */
	receive?: boolean;
}

/**
 * What {@link TypingOptions} say, to be changed at any time, as by a switch in the visitor's settings.
 * It is of this client alone and is kept nowhere: set it again on each page and device.
 */
export class TypingSwitch {
	/** Whether others are told that the visitor is typing. What they were told already goes after 10 seconds. */
	send: boolean;
	#receive: boolean;
	readonly #changed: () => void;

	/** @internal */
	constructor({ send = true, receive = true }: TypingOptions, changed: () => void) {
		this.send = send;
		this.#receive = receive;
		this.#changed = changed;
	}

	/** Whether this client is told who is typing. */
	get receive(): boolean {
		return this.#receive;
	}
	set receive(on: boolean) {
		if (on === this.#receive) return;
		this.#receive = on;
		this.#changed();
	}
}
