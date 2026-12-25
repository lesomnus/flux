/** How long before its end a pass is not used any more. */
const margin = 45_000;

/**
 * Passes of `StaffService/Pass`, asked for once and used until they are about to end:
 * the `token` of `createFluxAdmin`, which names the one that the server refused.
 */
export function passes(ask: () => Promise<{ pass: string; expires: number }>, now: () => number = Date.now): (refused?: string) => Promise<string> {
	let held: { pass: string; until: number } | undefined;
	let asking: Promise<string> | undefined;

	return (refused) => {
		if (refused !== undefined && held?.pass === refused) held = undefined;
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
	};
}
