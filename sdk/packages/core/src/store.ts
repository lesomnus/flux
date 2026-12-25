/**
 * Something with a current value and a way to hear that it changed. It is the
 * shape React's `useSyncExternalStore` takes: the snapshot is the same object
 * for as long as nothing changed, and both functions may be passed unbound.
 */
export interface Store<T> {
	readonly getSnapshot: () => T;
	/** Calls `listener` after every change. Returns the function that stops it. */
	readonly subscribe: (listener: () => void) => () => void;
}

/** Whether anybody is there to see what the client shows, and whether it can reach anything. */
export interface Activity {
	/** False while the app is in the background. */
	readonly visible: boolean;
	/** False while the device has no network. */
	readonly online: boolean;
}

/** @internal */
export const isActive = (a: Store<Activity> | undefined): boolean => {
	const now = a?.getSnapshot();
	return !now || (now.visible && now.online);
};

/** @internal A store that holds one value. */
export class Value<T> implements Store<T> {
	#value: T;
	readonly #listeners = new Set<() => void>();

	constructor(value: T) {
		this.#value = value;
	}

	readonly getSnapshot = (): T => this.#value;

	readonly subscribe = (listener: () => void): (() => void) => {
		// Wrapped, so that one function subscribed twice is two subscriptions.
		const entry = () => listener();
		this.#listeners.add(entry);
		return () => void this.#listeners.delete(entry);
	};

	set(value: T): void {
		if (Object.is(value, this.#value)) return;
		this.#value = value;
		for (const listener of [...this.#listeners]) listener();
	}
}

/**
 * @internal A store whose snapshot is computed when it is asked for. Changes made
 * in one go tell the listeners once; with `interval`, a burst of them tells the
 * listeners at its start and then no more often than that, in ms.
 */
export class Derived<T> implements Store<T> {
	#snapshot: T | undefined;
	#dirty = true;
	#scheduled = false;
	#last = 0;
	readonly #compute: () => T;
	readonly #listeners = new Set<() => void>();

	readonly #interval: number;

	constructor(compute: () => T, interval = 0) {
		this.#compute = compute;
		this.#interval = interval;
	}

	readonly getSnapshot = (): T => {
		if (this.#dirty) {
			this.#dirty = false;
			this.#snapshot = this.#compute();
		}
		return this.#snapshot as T;
	};

	readonly subscribe = (listener: () => void): (() => void) => {
		const entry = () => listener();
		this.#listeners.add(entry);
		return () => void this.#listeners.delete(entry);
	};

	invalidate(): void {
		this.#dirty = true;
		if (this.#scheduled || this.#listeners.size === 0) return;
		this.#scheduled = true;
		const since = Date.now() - this.#last;
		if (since >= this.#interval || since < 0) queueMicrotask(this.#notify);
		else setTimeout(this.#notify, this.#interval - since);
	}

	readonly #notify = (): void => {
		this.#scheduled = false;
		this.#last = Date.now();
		for (const listener of [...this.#listeners]) listener();
	};
}
