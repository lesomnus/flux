/** What the message server's administration is called with. */
export interface TokenSource {
	/** A token that is good for a while yet. */
	get(): Promise<string>;
	/** The server refused this one; do not give it again. */
	drop(token: string): void;
}

/** How long before its end a pass is not used any more. */
const margin = 45_000;

/** Passes of `StaffService/Pass`, asked for once and used until they are about to end. */
export function passes(ask: () => Promise<{ pass: string; expires: number }>, now: () => number = Date.now): TokenSource {
	let held: { pass: string; until: number } | undefined;
	let asking: Promise<string> | undefined;

	return {
		get() {
			if (held && now() < held.until) return Promise.resolve(held.pass);
			asking ??= ask()
				.then((v) => {
					held = { pass: v.pass, until: v.expires - margin };
					return v.pass;
				})
				.finally(() => {
					asking = undefined;
				});
			return asking;
		},
		drop(token) {
			if (held?.pass === token) held = undefined;
		},
	};
}

/** A token of the message server's directory file, for a server that knows no passes. */
export function fixed(token: string): TokenSource {
	return { get: () => Promise.resolve(token), drop() {} };
}
