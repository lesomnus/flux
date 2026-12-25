import { Code, ConnectError } from '@connectrpc/connect';

/** What went wrong, by the code whoever refused it gave. */
export class Failure extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = 'Failure';
		this.code = code;
	}
}

/** Any error as a {@link Failure}: `not_found`, `permission_denied`, `network`, ... */
export function failure(e: unknown): Failure {
	if (e instanceof Failure) return e;
	if (e instanceof ConnectError) {
		// A call that never arrived is `unknown`, with what fetch threw as its cause.
		if (e.cause instanceof TypeError) return new Failure('network', 'The control plane did not answer.');
		return new Failure(snake(Code[e.code] ?? 'Unknown'), e.rawMessage);
	}
	return new Failure('unknown', e instanceof Error ? e.message : String(e));
}

function snake(name: string): string {
	return name.replace(/(?<=[a-z])[A-Z]/g, (c) => `_${c}`).toLowerCase();
}
